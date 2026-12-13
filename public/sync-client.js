/* 云同步客户端 v3 —— 注入方式：
 *   <script src="https://your-sync-host.example.com/sync.js" data-app="pharm"></script>
 * 设计要点（v3 新增防丢）：
 *  1. 同步码三重持久化：localStorage → cookie(400天) → URL ?sync=xxx
 *     清缓存/清站点数据后码不丢，云端数据自动接回
 *  2. 首次自动生成码时，面板强提示"复制码记下来"
 * 设计要点（v2）：
 *  1. 零操作：首次打开自动用设备指纹生成同步码，默认开始同步
 *  2. 关页面不丢：pagehide / visibilitychange 用 sendBeacon 立即补传
 *  3. 冲突不放弃：409 时拉云端版本号，用新版本重推本地
 *  4. 空数据保护：云端有数据而本地为空时不上传，避免把云端刷成空
 *  5. 面板显示云端真实状态：版本号 / 最后同步时间 / 条目数
 */
(function () {
  'use strict';

  var API = 'https://your-sync-host.example.com';
  var APP = 'default';

  try {
    var cs = document.currentScript;
    if (cs && cs.getAttribute('data-app')) APP = cs.getAttribute('data-app');
    else {
      var s0 = document.querySelector('script[data-app][src*="/sync.js"]');
      if (s0) APP = s0.getAttribute('data-app');
    }
  } catch (e) {}

  var K_KEY = '__sync_key';
  var K_VER = '__sync_version';
  var K_OFF = '__sync_off';
  var K_TIME = '__sync_time';

  var LS;
  try {
    LS = window.localStorage;
    LS.setItem('__sync_probe', '1');
    LS.removeItem('__sync_probe');
  } catch (e) {
    return;
  }

  var rawSet = LS.setItem.bind(LS);
  var rawGet = LS.getItem.bind(LS);
  var rawRemove = LS.removeItem.bind(LS);

  function isMeta(k) {
    return k.indexOf('__sync') === 0;
  }
  /* 第三方 SDK / 平台注入的噪音键，不同步也不计数 */
  function isNoise(k) {
    return k.indexOf('APMPLUS') === 0 ||
           k.indexOf('__coze') === 0 ||
           k.indexOf('_AMap') === 0 ||
           k.indexOf('sensorsdata') === 0;
  }

  /* ---------- 同步码：自动指纹 ---------- */
  function fingerprint() {
    var parts = [
      navigator.userAgent || '',
      (screen.width || 0) + 'x' + (screen.height || 0) + 'x' + (screen.colorDepth || 0),
      navigator.language || '',
      navigator.hardwareConcurrency || 0
    ];
    try {
      parts.push(Intl.DateTimeFormat().resolvedOptions().timeZone || '');
    } catch (e) {}
    var s = parts.join('|');
    var h1 = 0x811c9dc5;
    var h2 = 0x01000193;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 ^= c;
      h1 = (h1 * 0x01000193) >>> 0;
      h2 ^= c ^ 0x5a;
      h2 = (h2 * 0x85ebca6b) >>> 0;
    }
    var a = ('00000000' + h1.toString(16)).slice(-8);
    var b = ('00000000' + h2.toString(16)).slice(-8);
    return 'd' + a + b;
  }

  /* ---------- 同步码持久化：localStorage + cookie + URL 三重兜底 ---------- */
  var COOKIE_NAME = 'sync_key';
  var KEY_RE = /^[A-Za-z0-9_-]{6,64}$/;
  var autoGen = false;

  function cookieGet(n) {
    try {
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + n + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function cookieSet(n, v) {
    try {
      var d = new Date();
      d.setTime(d.getTime() + 400 * 864e5);
      document.cookie = n + '=' + encodeURIComponent(v) +
        ';expires=' + d.toUTCString() + ';path=/;SameSite=Lax';
    } catch (e) {}
  }
  /* ?sync=xxxx 直接绑定（收藏带码链接，换任何浏览器都能接回数据） */
  function urlKey() {
    try {
      var m = location.search.match(/[?&]sync=([A-Za-z0-9_-]{6,64})(?:&|$)/);
      if (!m) return '';
      try {
        var u = location.href
          .replace(/([?&])sync=[A-Za-z0-9_-]{6,64}&/g, '$1')
          .replace(/[?&]sync=[A-Za-z0-9_-]{6,64}$/g, '')
          .replace(/[?&]$/, '');
        history.replaceState(null, '', u);
      } catch (e2) {}
      return m[1];
    } catch (e) { return ''; }
  }

  function rememberKey(k) {
    rawSet(K_KEY, k);
    cookieSet(COOKIE_NAME, k);
  }

  function getKey() {
    /* 1. URL 参数 ?sync= 最高优先（显式意图，用来换码/救数据） */
    var k = urlKey();
    if (k && KEY_RE.test(k)) {
      var prev = rawGet(K_KEY);
      rememberKey(k);
      if (prev !== k) {          /* 确实换了码 → 清版本号，让云端数据能覆盖过来 */
        rawRemove(K_VER);
        cloudKnown = 0;
        cloudMeta = null;
        try { sessionStorage.removeItem('__sync_done_' + APP); } catch (e) {}
      }
      return k;
    }
    /* 2. 本地存储 */
    k = rawGet(K_KEY);
    if (k && KEY_RE.test(k)) {
      cookieSet(COOKIE_NAME, k);   /* 顺手续期 cookie */
      return k;
    }
    /* 3. cookie（本地存储被清时的主要救命通道） */
    k = cookieGet(COOKIE_NAME);
    if (k && KEY_RE.test(k)) { rawSet(K_KEY, k); return k; }
    /* 4. 全都没有 → 按指纹新建，并标记这是新生成的码 */
    k = fingerprint();
    autoGen = true;
    rememberKey(k);
    return k;
  }

  var SKIP_BIG = 256 * 1024;
  var skipped = 0;

  function snapshot() {
    var o = {};
    skipped = 0;
    try {
      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i);
        if (!k || isMeta(k) || isNoise(k)) continue;
        var v = LS.getItem(k);
        // 超大单键（如内嵌 base64 图片）不上传，避免撑爆请求体，本地照常保留
        if (v && v.length > SKIP_BIG) {
          skipped++;
          continue;
        }
        o[k] = v;
      }
    } catch (e) {}
    return o;
  }

  function keyCount(o) {
    var n = 0;
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) n++;
    return n;
  }

  /* ---------- 状态与 UI ---------- */
  var dot, label, panel, built = false;
  var cloudKnown = 0;      // 云端已知条目数，用于空数据保护
  var cloudMeta = null;    // {version, updated_at, keys}

  function setStatus(s, text) {
    if (!dot) return;
    dot.className = 'ss-dot ss-' + s;
    if (label) label.textContent = text || '';
  }

  function fmtTime(t) {
    if (!t) return '—';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '—';
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function updateKv() {
    if (!panel) return;
    var kv = panel.querySelector('[data-cur]');
    if (!kv) return;
    var txt = '同步码 ' + getKey();
    if (cloudMeta) {
      txt += '\n云端 v' + cloudMeta.version + ' · ' + fmtTime(cloudMeta.updated_at) + ' · ' + cloudMeta.keys + ' 项';
    } else if (cloudKnown === 0) {
      txt += '\n云端暂无数据';
    }
    var local = keyCount(snapshot());
    txt += '\n本地 ' + local + ' 项' + (rawGet(K_TIME) ? ' · 上传 ' + fmtTime(rawGet(K_TIME)) : '');
    if (skipped > 0) txt += '\n已跳过 ' + skipped + ' 项超大本地数据（超过 256KB 不同步）';
    kv.textContent = txt;

    var hint = panel.querySelector('[data-hint]');
    if (hint) {
      if (autoGen) {
        hint.innerHTML = '<b>⚠️ 本机首次使用，已自动生成同步码</b><br>请点「复制码」把这个码记到手机备忘录里。<br>换浏览器、清缓存、换设备后，填回这个码就能找回全部记录。';
        hint.style.color = '#e8730c';
      } else {
        hint.textContent = '换设备时把这台的同步码复制过去，或在这里填入旧码。也可以在网址后加 ?sync=你的码 直接绑定。';
        hint.style.color = '';
      }
    }
  }

  /* ---------- 推送 ---------- */
  var pushTimer = null;
  var pushing = false;
  var dirty = false;

  function push(delay) {
    if (rawGet(K_OFF) === '1') return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(doPush, delay == null ? 1200 : delay);
  }

  function doPush() {
    if (pushing) {
      dirty = true;
      return;
    }
    var payload = snapshot();
    var n = keyCount(payload);
    // 空数据保护：云端有内容、本地却是空的，说明拉取失败或换了环境，别覆盖云端
    if (n === 0 && cloudKnown > 0) {
      setStatus('warn', '本地为空，未上传');
      return;
    }
    pushing = true;
    pushTimer = null;
    setStatus('sync', '同步中');

    send(payload, false)
      .then(function () {
        pushing = false;
        if (dirty) {
          dirty = false;
          push(600);
        }
      })
      .catch(function () {
        pushing = false;
        if (dirty) {
          dirty = false;
          push(4000);
        }
      });
  }

  function send(payload, retried) {
    var key = getKey();
    var ver = Number(rawGet(K_VER) || 0);
    return fetch(API + '/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: key, app: APP, payload: payload, base_version: ver })
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { status: r.status, body: j };
        });
      })
      .then(function (x) {
        if (x.status === 409) {
          if (retried) {
            setStatus('warn', '版本冲突');
            throw new Error('conflict');
          }
          setStatus('sync', '解决冲突');
          return fetch(API + '/api/sync?key=' + encodeURIComponent(key) + '&app=' + APP)
            .then(function (r) {
              return r.json();
            })
            .then(function (j) {
              var rv = j && j.ok && j.data ? Number(j.data.version) : 0;
              rawSet(K_VER, String(rv));
              if (j && j.ok && j.data && j.data.payload) {
                cloudKnown = keyCount(j.data.payload);
              }
              return send(payload, true);
            });
        }
        if (x.body && x.body.ok && x.body.data) {
          rawSet(K_VER, String(x.body.data.version));
          rawSet(K_TIME, new Date().toISOString());
          cloudMeta = {
            version: Number(x.body.data.version),
            updated_at: new Date().toISOString(),
            keys: keyCount(x.body.data.payload || payload)
          };
          cloudKnown = cloudMeta.keys;
          setStatus('ok', '已同步');
          updateKv();
          return true;
        }
        setStatus('err', '同步失败');
        throw new Error('push failed: ' + (x.body && x.body.error ? x.body.error : x.status));
      });
  }

  /* ---------- 关页面兜底 ---------- */
  function flushNow() {
    if (rawGet(K_OFF) === '1') return;
    var payload = snapshot();
    var n = keyCount(payload);
    if (n === 0 && cloudKnown > 0) return;
    var key = getKey();
    var ver = Number(rawGet(K_VER) || 0);
    var body = JSON.stringify({ key: key, app: APP, payload: payload, base_version: ver });
    var ok = false;
    try {
      if (navigator.sendBeacon) {
        ok = navigator.sendBeacon(
          API + '/api/sync?beacon=1',
          new Blob([body], { type: 'application/json' })
        );
      }
    } catch (e) {}
    if (!ok) {
      try {
        fetch(API + '/api/sync?beacon=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body,
          keepalive: true
        });
      } catch (e) {}
    }
    rawSet(K_TIME, new Date().toISOString());
  }

  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushNow();
  });

  /* ---------- 拉取 ---------- */
  function pull(cb) {
    var key = getKey();
    if (rawGet(K_OFF) === '1') {
      if (cb) cb();
      return;
    }
    setStatus('sync', '检查云端');
    fetch(API + '/api/sync?key=' + encodeURIComponent(key) + '&app=' + APP)
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (!j || !j.ok || !j.data) {
          cloudKnown = 0;
          cloudMeta = null;
          setStatus('ok', '首次上传');
          push(200);
          updateKv();
          if (cb) cb();
          return;
        }
        var remoteVer = Number(j.data.version);
        var localVer = Number(rawGet(K_VER) || 0);
        var remotePayload = j.data.payload || {};
        cloudKnown = keyCount(remotePayload);
        cloudMeta = {
          version: remoteVer,
          updated_at: j.data.updated_at,
          keys: cloudKnown
        };
        rawSet(K_VER, String(remoteVer));
        if (remoteVer > localVer) {
          for (var k in remotePayload) {
            if (!Object.prototype.hasOwnProperty.call(remotePayload, k)) continue;
            if (isMeta(k)) continue;
            rawSet(k, remotePayload[k]);
          }
          if (!sessionStorage.getItem('__sync_done_' + APP)) {
            sessionStorage.setItem('__sync_done_' + APP, '1');
            location.reload();
            return;
          }
        }
        setStatus('ok', '已同步');
        updateKv();
        if (cb) cb();
      })
      .catch(function () {
        setStatus('err', '离线');
        if (cb) cb();
      });
  }

  /* ---------- 劫持 localStorage ---------- */
  try {
    LS.setItem = function (k, v) {
      rawSet(k, v);
      if (!isMeta(k)) push();
    };
    LS.removeItem = function (k) {
      rawRemove(k);
      if (!isMeta(k)) push();
    };
  } catch (e) {}

  var lastHash = '';
  function hash(obj) {
    var ks = Object.keys(obj).sort();
    var s = '';
    for (var i = 0; i < ks.length; i++) s += ks[i] + '=' + obj[ks[i]].length + ';';
    return s;
  }
  setInterval(function () {
    if (rawGet(K_OFF) === '1') return;
    var h = hash(snapshot());
    if (h !== lastHash) {
      lastHash = h;
      push(1500);
    }
  }, 20000);

  /* ---------- 面板 ---------- */
  var CSS =
    '.ss-wrap{position:fixed;right:12px;bottom:18px;z-index:2147483000;font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}' +
    '.ss-btn{width:48px;height:48px;border-radius:50%;background:rgba(20,22,28,.78);color:#fff;border:1px solid rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;cursor:pointer;backdrop-filter:blur(8px);font-size:22px;box-shadow:0 4px 14px rgba(0,0,0,.45)}' +
    '.ss-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:0 0 8px}' +
    '.ss-ok{background:#3ddc84}.ss-sync{background:#f5c542}.ss-err{background:#ff5f56}.ss-warn{background:#ff9f0a}.ss-off{background:#8a8f98}' +
    '.ss-panel{position:absolute;right:0;bottom:58px;width:280px;background:#16181f;color:#e8eaed;border:1px solid #2c3038;border-radius:12px;padding:12px;box-shadow:0 10px 30px rgba(0,0,0,.45);display:none}' +
    '.ss-panel.open{display:block}' +
    '.ss-row{display:flex;align-items:center;gap:6px;margin-bottom:8px}' +
    '.ss-title{font-weight:600;font-size:13px;margin-bottom:8px;display:flex;align-items:center;gap:6px}' +
    '.ss-in{flex:1;min-width:0;background:#0f1116;border:1px solid #2c3038;color:#e8eaed;border-radius:8px;padding:6px 8px;font-size:12px;font-family:ui-monospace,Menlo,monospace}' +
    '.ss-b{background:#2b6cf6;color:#fff;border:0;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer;white-space:nowrap}' +
    '.ss-b.ghost{background:#23262e;color:#c9ced6}' +
    '.ss-b:active{opacity:.7}' +
    '.ss-kv{font-size:11px;color:#9499a3;margin-top:2px;word-break:break-all;white-space:pre-line;line-height:1.7;font-family:ui-monospace,Menlo,monospace}' +
    '.ss-hint{font-size:11px;color:#7c828d;margin-top:8px;line-height:1.6}' +
    '.ss-banner{position:fixed;left:10px;right:10px;top:10px;z-index:2147483001;background:linear-gradient(135deg,#1f6feb,#0b4fbf);color:#fff;padding:10px 12px;border-radius:10px;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35);display:flex;align-items:center;gap:8px}' +
    '.ss-banner b{font-weight:600}' +
    '.ss-banner span.ss-x{margin-left:auto;opacity:.8;padding:0 4px;cursor:pointer;font-size:16px}';

  function newKey() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    var buf = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    var out = '';
    for (var i = 0; i < 16; i++) out += chars[buf[i] % chars.length];
    return out;
  }

  function bindKey(k) {
    k = (k || '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(k)) {
      setStatus('warn', '码格式不对');
      return;
    }
    rawSet(K_KEY, k);
    cookieSet(COOKIE_NAME, k);
    rawRemove(K_VER);
    cloudKnown = 0;
    cloudMeta = null;
    sessionStorage.removeItem('__sync_done_' + APP);
    pull(function () {
      updateKv();
    });
  }

  function build() {
    if (built) return;
    built = true;

    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.className = 'ss-wrap';

    var btn = document.createElement('div');
    btn.className = 'ss-btn';
    btn.title = '云同步';
    btn.textContent = '☁';

    panel = document.createElement('div');
    panel.className = 'ss-panel';
    panel.innerHTML =
      '<div class="ss-title"><span class="ss-dot ss-off" data-dot></span><span data-label>云同步</span></div>' +
      '<div class="ss-kv" data-cur></div>' +
      '<div class="ss-row" style="margin-top:8px"><button class="ss-b ghost" data-copy>复制码</button><button class="ss-b ghost" data-pullnow>立即同步</button><button class="ss-b ghost" data-off>暂停</button></div>' +
      '<div class="ss-row" style="margin-top:2px"><input class="ss-in" data-in placeholder="其他设备的同步码" maxlength="64" autocapitalize="off" autocomplete="off" spellcheck="false"><button class="ss-b" data-bind>换码</button></div>' +
      '<div class="ss-hint" data-hint>换设备时把这台的同步码复制过去，或在这里填入旧码。</div>';

    wrap.appendChild(panel);
    wrap.appendChild(btn);
    document.body.appendChild(wrap);

    dot = panel.querySelector('[data-dot]');
    label = panel.querySelector('[data-label]');

    btn.addEventListener('click', function () {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) {
        updateKv();
        pull(function () {});
      }
    });

    panel.querySelector('[data-copy]').addEventListener('click', function () {
      var k = getKey();
      var done = function () {
        setStatus('ok', '已复制');
        setTimeout(function () { setStatus('ok', '已同步'); }, 1500);
      };
      try {
        if (navigator.clipboard) navigator.clipboard.writeText(k).then(done, done);
        else throw new Error('no clipboard');
      } catch (e) {
        var ta = document.createElement('textarea');
        ta.value = k;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch (e2) {}
        document.body.removeChild(ta);
        done();
      }
    });

    panel.querySelector('[data-pullnow]').addEventListener('click', function () {
      pull(function () {
        updateKv();
        push(100);
      });
    });

    panel.querySelector('[data-off]').addEventListener('click', function () {
      if (rawGet(K_OFF) === '1') {
        rawRemove(K_OFF);
        setStatus('ok', '已恢复');
        push(100);
      } else {
        rawSet(K_OFF, '1');
        setStatus('off', '已暂停');
      }
      updateKv();
    });

    panel.querySelector('[data-bind]').addEventListener('click', function () {
      var inp = panel.querySelector('[data-in]');
      bindKey(inp.value);
      inp.value = '';
    });

    updateKv();
  }

  function boot() {
    try {
      build();
    } catch (e) {}
    getKey();
    pull(function () {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
