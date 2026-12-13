'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT || 5000);

/* ---------------- 数据库 ---------------- */
let pool = null;

function readConfigUrl() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    return cfg.database_url || '';
  } catch (e) {
    return '';
  }
}

function buildPool() {
  const cs =
    process.env.DATABASE_URL ||
    process.env.COZE_DATABASE_URL ||
    process.env.POSTGRES_URL ||
    readConfigUrl();
  if (cs) {
    const local = /localhost|127\.0\.0\.1/.test(cs);
    return new Pool({
      connectionString: cs,
      max: 5,
      ssl: local ? undefined : { rejectUnauthorized: false },
    });
  }
  const host = process.env.PGHOST;
  const user = process.env.PGUSER;
  const database = process.env.PGDATABASE;
  if (host && user && database) {
    return new Pool({
      host,
      user,
      password: process.env.PGPASSWORD,
      database,
      port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
      max: 5,
      ssl: host === 'localhost' || host === '127.0.0.1' ? undefined : { rejectUnauthorized: false },
    });
  }
  return null;
}

function getPool() {
  if (!pool) pool = buildPool();
  if (!pool) throw new Error('DATABASE_URL not configured');
  return pool;
}

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  const p = getPool();
  await p.query(`
    CREATE TABLE IF NOT EXISTS sync_store (
      user_key   TEXT        NOT NULL,
      app        TEXT        NOT NULL,
      payload    JSONB       NOT NULL,
      version    BIGINT      NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_key, app)
    )
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS assets (
      id         TEXT        PRIMARY KEY,
      user_key   TEXT        NOT NULL,
      mime       TEXT        NOT NULL DEFAULT 'image/jpeg',
      size       INTEGER     NOT NULL DEFAULT 0,
      data       BYTEA       NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS assets_key_idx ON assets (user_key, created_at DESC)`);
  await p.query(`
    CREATE TABLE IF NOT EXISTS sync_snapshot (
      id         BIGSERIAL   PRIMARY KEY,
      user_key   TEXT        NOT NULL,
      app        TEXT        NOT NULL,
      payload    JSONB       NOT NULL,
      version    BIGINT      NOT NULL DEFAULT 1,
      snap_date  DATE        NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_key, app, snap_date)
    )
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS snap_date_idx ON sync_snapshot (snap_date)`);
  await p.query(`
    CREATE TABLE IF NOT EXISTS sync_history (
      id         BIGSERIAL   PRIMARY KEY,
      user_key   TEXT        NOT NULL,
      app        TEXT        NOT NULL,
      version    BIGINT      NOT NULL DEFAULT 1,
      payload    JSONB       NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS hist_key_idx ON sync_history (user_key, app, id DESC)`);
  ensured = true;
}

/* ---------------- 图库 ---------------- */
const ASSET_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function newAssetId() {
  const b = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) out += ASSET_CHARS[b[i] % ASSET_CHARS.length];
  return out;
}

async function handleAssetPost(req, res) {
  const raw = await readBody(req, 12 * 1024 * 1024);
  let body;
  try { body = JSON.parse(raw); } catch (e) { return send(res, 400, { ok: false, error: 'bad json' }); }

  const key = body.key || '';
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });

  const mime = (body.mime || 'image/jpeg').toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(mime)) return send(res, 400, { ok: false, error: 'unsupported mime' });

  const b64 = (body.data || '').replace(/^data:[^,]*,/, '');
  if (!b64) return send(res, 400, { ok: false, error: 'empty data' });

  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (e) { return send(res, 400, { ok: false, error: 'bad base64' }); }
  if (!buf.length) return send(res, 400, { ok: false, error: 'empty image' });
  if (buf.length > 6 * 1024 * 1024) return send(res, 413, { ok: false, error: 'image too large (max 6MB)' });

  await ensureTable();
  const p = getPool();

  // 传入 id 表示幂等重试：已存在直接返回
  const givenId = (body.id || '').trim();
  if (givenId && /^[A-Za-z0-9]{8,32}$/.test(givenId)) {
    const ex = await p.query('select id from assets where id = $1', [givenId]);
    if (ex.rows.length) return send(res, 200, { ok: true, id: givenId, size: buf.length, existed: true });
  }

  const id = (givenId && /^[A-Za-z0-9]{8,32}$/.test(givenId)) ? givenId : newAssetId();
  await p.query(
    'insert into assets (id, user_key, mime, size, data) values ($1,$2,$3,$4,$5) on conflict (id) do nothing',
    [id, key, mime === 'image/jpg' ? 'image/jpeg' : mime, buf.length, buf]
  );
  return send(res, 200, { ok: true, id, size: buf.length, url: '/api/asset?id=' + id });
}

async function handleAssetGet(req, res, url) {
  const id = url.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9]{8,32}$/.test(id)) return send(res, 400, { ok: false, error: 'invalid id' });
  await ensureTable();
  const p = getPool();
  const r = await p.query('select mime, data from assets where id = $1', [id]);
  if (!r.rows.length) return send(res, 404, { ok: false, error: 'not found' });
  const row = r.rows[0];
  res.writeHead(200, Object.assign({}, CORS, {
    'Content-Type': row.mime,
    'Content-Length': row.data.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
  }));
  return res.end(row.data);
}

async function handleAssetList(req, res, url) {
  const key = url.searchParams.get('key') || '';
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });
  await ensureTable();
  const p = getPool();
  const r = await p.query(
    'select id, mime, size, created_at from assets where user_key = $1 order by created_at desc limit 500',
    [key]
  );
  const total = r.rows.reduce((a, b) => a + Number(b.size || 0), 0);
  return send(res, 200, { ok: true, count: r.rows.length, total, items: r.rows });
}

async function handleAssetDelete(req, res, url) {
  const id = url.searchParams.get('id') || '';
  const key = url.searchParams.get('key') || '';
  if (!/^[A-Za-z0-9]{8,32}$/.test(id)) return send(res, 400, { ok: false, error: 'invalid id' });
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });
  await ensureTable();
  const p = getPool();
  const r = await p.query('delete from assets where id = $1 and user_key = $2', [id, key]);
  return send(res, 200, { ok: true, deleted: r.rowCount });
}

/* ---------------- HTTP 工具 ---------------- */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function send(res, status, body, extraHeaders) {
  const isObj = typeof body === 'object' && body !== null && !Buffer.isBuffer(body);
  const payload = isObj ? JSON.stringify(body) : body;
  res.writeHead(status, Object.assign(
    { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' },
    CORS,
    extraHeaders || {}
  ));
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const APP_RE = /^[A-Za-z0-9_-]{2,32}$/;

/* ---------------- 业务 ---------------- */
async function handleSyncGet(req, res, url) {
  const key = url.searchParams.get('key') || '';
  const app = url.searchParams.get('app') || '';
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });
  if (!APP_RE.test(app)) return send(res, 400, { ok: false, error: 'invalid app' });

  await ensureTable();
  const r = await getPool().query(
    'select payload, version, updated_at from sync_store where user_key = $1 and app = $2',
    [key, app]
  );
  if (!r.rows.length) return send(res, 200, { ok: true, data: null });
  const row = r.rows[0];
  return send(res, 200, {
    ok: true,
    data: { payload: row.payload, version: Number(row.version), updated_at: row.updated_at },
  });
}

async function handleSyncAll(req, res, url) {
  const key = url.searchParams.get('key') || '';
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });
  await ensureTable();
  const r = await getPool().query(
    'select app, payload, version, updated_at from sync_store where user_key = $1 order by app',
    [key]
  );
  return send(res, 200, {
    ok: true,
    count: r.rows.length,
    apps: r.rows.map((row) => ({
      app: row.app,
      payload: row.payload,
      version: Number(row.version),
      updated_at: row.updated_at,
    })),
  });
}

async function handleSyncPost(req, res, url) {
  let body;
  try {
    const raw = await readBody(req, 4 * 1024 * 1024);
    body = JSON.parse(raw);
  } catch (e) {
    return send(res, 400, { ok: false, error: 'invalid json or too large' });
  }

  const key = body.key || '';
  const app = body.app || '';
  if (!KEY_RE.test(key)) return send(res, 400, { ok: false, error: 'invalid key' });
  if (!APP_RE.test(app)) return send(res, 400, { ok: false, error: 'invalid app' });
  if (body.payload === undefined || body.payload === null) {
    return send(res, 400, { ok: false, error: 'payload required' });
  }

  const payloadText = JSON.stringify(body.payload);
  // beacon=1：关页面兜底发送，无法处理 409 响应，直接强制覆盖
  const isBeacon = !!(url && url.searchParams.get('beacon') === '1');
  const baseVersion =
    !isBeacon && typeof body.base_version === 'number' ? body.base_version : null;

  await ensureTable();
  const p = getPool();

  if (baseVersion !== null) {
    const cur = await p.query(
      'select version from sync_store where user_key = $1 and app = $2',
      [key, app]
    );
    if (cur.rows.length && Number(cur.rows[0].version) > baseVersion) {
      const latest = await p.query(
        'select payload, version, updated_at from sync_store where user_key = $1 and app = $2',
        [key, app]
      );
      const row = latest.rows[0];
      return send(res, 409, {
        ok: false,
        error: 'version_conflict',
        data: { payload: row.payload, version: Number(row.version), updated_at: row.updated_at },
      });
    }
  }

  // 每日快照：当天首次写入前，把上一版数据留一份，保留 7 天
  try {
    await p.query(
      `insert into sync_snapshot (user_key, app, payload, version, snap_date)
       select user_key, app, payload, version, current_date
       from sync_store where user_key = $1 and app = $2
       on conflict (user_key, app, snap_date) do nothing`,
      [key, app]
    );
    await p.query(`delete from sync_snapshot where snap_date < current_date - 7`);
  } catch (e) {
    console.error('[snapshot]', e.message);
  }

  // 滚动版本历史：每次覆盖前把旧版本留一份，每 key/app 保留最近 30 版
  try {
    await p.query(
      `insert into sync_history (user_key, app, version, payload)
       select user_key, app, version, payload from sync_store
       where user_key = $1 and app = $2`,
      [key, app]
    );
    await p.query(
      `delete from sync_history where id in (
         select id from sync_history where user_key = $1 and app = $2
         order by id desc offset 30
       )`,
      [key, app]
    );
  } catch (e) {
    console.error('[history]', e.message);
  }

  const r = await p.query(
    `insert into sync_store (user_key, app, payload, version, updated_at)
     values ($1, $2, $3::jsonb, 1, now())
     on conflict (user_key, app) do update
       set payload = excluded.payload,
           version = sync_store.version + 1,
           updated_at = now()
     returning version, updated_at`,
    [key, app, payloadText]
  );
  return send(res, 200, {
    ok: true,
    data: { version: Number(r.rows[0].version), updated_at: r.rows[0].updated_at },
  });
}

async function handleHealth(res) {
  try {
    await ensureTable();
    const r = await getPool().query('select count(*)::int as n from sync_store');
    return send(res, 200, { ok: true, db: 'up', rows: r.rows[0].n });
  } catch (e) {
    const keys = Object.keys(process.env).filter((k) => /DB|PG|COZE|SUPA|DATABASE/i.test(k));
    return send(res, 500, { ok: false, db: 'down', error: e.message, envKeys: keys });
  }
}

/* ---------------- 服务 ---------------- */
const CLIENT_JS = path.join(__dirname, 'public', 'sync-client.js');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  try {
    if (url.pathname === '/api/health' || url.pathname === '/health') {
      return await handleHealth(res);
    }
    if (url.pathname === '/api/sync' && req.method === 'GET') {
      return await handleSyncGet(req, res, url);
    }
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      return await handleSyncPost(req, res, url);
    }
    if (url.pathname === '/api/sync/all' && req.method === 'GET') {
      return await handleSyncAll(req, res, url);
    }
    if (url.pathname === '/api/asset' && req.method === 'POST') {
      return await handleAssetPost(req, res);
    }
    if (url.pathname === '/api/asset' && req.method === 'GET') {
      return await handleAssetGet(req, res, url);
    }
    if (url.pathname === '/api/asset' && req.method === 'DELETE') {
      return await handleAssetDelete(req, res, url);
    }
    if (url.pathname === '/api/asset/list' && req.method === 'GET') {
      return await handleAssetList(req, res, url);
    }
    if (url.pathname === '/sync.js') {
      const js = fs.readFileSync(CLIENT_JS, 'utf8');
      return send(res, 200, js, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, must-revalidate',
      });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, {
        ok: true,
        service: 'study-sync',
        endpoints: ['GET /api/health', 'GET /api/sync?key=&app=', 'POST /api/sync', 'GET /api/sync/all?key='],
      });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error('[error]', req.method, url.pathname, e);
    return send(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, () => {
  console.log('[study-sync] listening on ' + PORT);
});
