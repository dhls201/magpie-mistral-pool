# Magpie Mistral Pool v0.1.8

本版修复 ACP 桥生命周期中的两个审查缺口：缓存的 loader 持有已销毁桥，以及并发首开时的 `maxSessions` 竞态。全部单元测试为本地 mock、零网络零配额。

## 桥回收后的自动重开

- `createAcpFetch` 新增 `getBridge` 解析器；`auth.loader()` 不再在加载时捕获固定 `AcpBridge`，而是每次 chat 请求调用 `acpFor(key)` 取得当前桥。
- 空闲 TTL、`maxBridges` LRU 淘汰或计费 401 触发 `evictBridge()` 后，宿主缓存的同一个 loader 仍可继续使用：下一次请求会按需新建桥，不再返回 `MCP bridge was closed` / HTTP 500。
- 新增端到端回归：同一 loader 在桥被 401 回收后再次请求仍返回 200，并验证新桥使用干净会话。

## 并发首开与取消

- `Conversation.opening` 在 `#open()` 等待 `initialize` / `session/new` 期间预占并发槽，`#liveCount()` 同时统计 `alive || opening`，避免多个新会话同时看到旧计数而越过 `maxSessions`。
- `#open()` 在入口、建临时目录前与 `spawn` 前检查 abort 信号；已取消的请求不会先创建 `vibe-acp` 子进程再强杀。
- `auth.cli.install()` 同样在 `spawn("uv", ...)` 前检查取消信号。
- 新增回归：`maxSessions: 1` 时并发打开两个新会话，一个成功、一个返回 `503 MAX_SESSIONS`。

## 边界收口

- `sessionRetentionDays` / `maxSavedSessions` 的空字符串不再被 `Number("") === 0` 误判为“关闭清理”，回落到默认值。
- `ReadableStream.cancel()` 中的 `iterator.return()` 增加 Promise 拒绝兜底，避免未来生成器 `finally` 异常产生未处理拒绝。

## 测试

`npm test` 全绿：**122 / 122**。新增覆盖：

- 缓存 loader 在桥被回收后自动重开。
- `maxSessions` 在会话打开期间预占槽位。
- 临时目录清理测试改为读取该桥自己的 `Conversation.runnerDir`，插件端到端用例自行清理临时目录，不再与并行测试争用全局 `tmpdir()`。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已重置，再决定是否作为降级通道。
- 建议 ACP 路由组保持 `stays=session`，让同一会话稳定复用同一 `vibe-acp` 子进程以命中前缀缓存。
- 本版通过 GitHub 分发，不发布 npm 包。
