# Magpie Mistral Pool v0.1.11

本版收口 v0.1.10 审方提出的 4 项问题：真实 401 被误判成额度耗尽、`disable_acp_fallback`
逃生阀存在两条能穿到 `$30` 池的缝、用量卡在“禁用回落 + Vibe 已满”时仍会翻到 API 池，
以及多窗口并发时 4 个 `maxSessions` 不够用。全部单元测试为本地 mock、零网络零配额。

## 真实 401 不再被当成额度耗尽

- `vibe-acp` 的 JSON-RPC `-32000` 在 `src/acp/runtime.mjs` 里统一映射为
  `AUTH_OR_QUOTA` / **status 402**，而 `classifyAcpError()` 原来先判 `status === 402`，
  于是 “401 Unauthorized / Invalid API key” 也被当成额度用尽：白白给 ACP 写了 5 分钟冷却，
  再拿一把死 key 去直连打一次。
- 现在 `AUTH_OR_QUOTA` 先看措辞：命中 401 / invalid-key 且没有 quota 字样即判 `auth`，
  走 `onAuthInvalid`（清 `whoami` 缓存 + 淘汰旧桥），不再冷却；真有 `quota` 字样仍判 `quota`。

## 禁止回落现在真的禁止回落

- 面板或 `options.disableAcpFallback` 打开时，`createAutoFetch` 只在
  `canFallback()` 为真时才允许任何一条直连分支。
- 请求体超过 32 MiB（含声明了 `content-length` 与无长度流两种情况）不再“只能走直连”，
  而是把这条流原样交给 ACP 读一次；ACP 起不来就报错，不碰 `$30`。
- ACP 报 402、缺 CLI / `ACP_UNAVAILABLE` 也不再回落，改为把类型化错误原样返回
  （402 仍旧写冷却与后台计费核对，只是不拿去花 API 额度）。
- 非 chat 路径（模型列表、探针）照旧走直连：它们不消耗任何池。

## 用量卡口径与逃生阀对齐

- `auth.usage` 的计数池改为 `engine === 'auto' && !disableAcpFallback()`
  才走 `selectAutoCountingPool()`，否则一律 `poolForKeyType()`。
- 效果：禁用回落时，即便 Vibe 池已 100%、API 池还有余额，卡片也继续以 Monthly Vibe 置顶，
  不再暗示“接下来会扣 $30”——与本版实际的请求路径一致。

## `maxSessions` 默认从 4 提到 8

- 实测 4 个窗口并发 + 一次上下文压缩就会占满第 5 槽并拿到 `503 MAX_SESSIONS`；
  默认值提高到 8，四个窗口加压缩仍有富余。
- 仍可用 `maxSessions` 调小/调大；空闲会话继续由 `sessionTtlMs` 与 `#evictIdle()` 回收。

## 文档

- `index.mjs` 文件头注释、README 中英双语选项表同步为 `auto` 默认引擎，并写明
  `disableAcpFallback` 覆盖 402 / 缺 CLI / 超过 32 MiB 不可回放三种情况。

## 测试

`npm test` 全绿：**155 / 155**（v0.1.10 为 152）。新增覆盖：

- `classifyAcpError`：`AUTH_OR_QUOTA` + 402 状态下的 `401 Unauthorized` /
  `Invalid API key provided` 判 `auth`，带 `402 payment required` 仍判 `quota`。
- `createAutoFetch`：`canFallback: () => false` 时超 32 MiB 请求体仍进 ACP；
  402 与 `CLI_NOT_FOUND` 均直接返回错误、直连一次都不调用。
- `auth.usage`：禁用回落 + Vibe 100% + API 有余额时，卡片仍以 Monthly Vibe 置顶。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）
  不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已
  重置，再决定是否作为降级通道。
- 升级后请重载插件宿主（或重启 Magpie）让新代码生效。
- 本版通过 GitHub 分发，不发布 npm 包。

