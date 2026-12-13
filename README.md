# web-sync-lite

给静态网页加云同步，只加一行 `<script>`。

```html
<script src="/sync.js" data-app="my_app"></script>
```

加完之后，页面里的 `localStorage` 会自动跨设备同步——用户换浏览器、换手机、清缓存，数据都还在。

## 为什么做这个

我做了一堆网页版的学习工具（题库、知识点检索、学习规划）。每个都是纯前端，数据存在 `localStorage` 里。问题是：

- 换手机，数据没了
- 清一次浏览器缓存，错题本归零
- 电脑上刷的题，手机上接着刷不了

正经做法是改造成前后端分离 + 用户系统。但那意味着每个小工具都要重写一遍，成本远超工具本身的价值。

所以我反过来做：**不动原来的页面**，用一段脚本劫持 `localStorage`，把它变成一个会自动上报的存储层。

## 它是怎么工作的

1. **劫持**：`sync-client.js` 包装 `localStorage.setItem` / `getItem`，写入后 800ms 防抖上报。
2. **身份**：首次访问生成一个同步码，三重持久化——`localStorage` → cookie（400 天）→ URL 参数 `?sync=xxx`。三者任意一个还在，数据就找得回来。
3. **合并**：服务端按 `app + sync_key` 存整份快照，带 `version` 做乐观锁。默认后写覆盖，可用 `base_version` 检测冲突。
4. **隔离**：不同应用的命名空间完全分开（`pharm` / `neijing` / `immuno` / `diag-check`），一个应用的数据不会被另一个读到。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sync?app=X&key=Y` | 拉取快照，返回 `{ok, data, version}` |
| POST | `/api/sync` | 上报快照，body 含 `app` / `key` / `data` / 可选 `base_version` |
| GET | `/api/sync/all?app=X` | 列出该应用下所有 key（调试用） |
| GET | `/sync.js` | 客户端脚本 |

## 部署

```bash
npm install
export DATABASE_URL="postgresql://..."
node server.js
```

需要一张表：

```sql
CREATE TABLE IF NOT EXISTS sync_store (
  app        TEXT NOT NULL,
  sync_key   TEXT NOT NULL,
  data       JSONB,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (app, sync_key)
);
```

> `public/sync-client.js` 中的 `API` 常量默认是占位地址 `https://your-sync-host.example.com`，部署时请改成你自己的域名。

## 已知边界

- 没做用户认证——同步码就是凭证，泄漏等于数据泄漏。适合个人工具，不适合多租户。
- 整份快照覆盖，不做增量。数据量到 MB 级就该换方案了。
- 单人单应用的数据量在 100KB 以内时体验最好。

## 实测规模

目前跑着 5 个应用、约 3000 条结构化内容（题库 + 知识点），单应用快照最大约 80KB。

## License

MIT
