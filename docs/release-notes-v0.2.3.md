# Magpie Mistral Pool v0.2.3

本版汇总 7 项已确认的小修与文档一致性修复：两处 `auto` 日志/响应健壮性、Windows `.cmd`
参数转义补全、回收被遗弃的「客户端工具」会话（来自社区 PR #2），以及引擎判定口径与归档
文档同步。**不改请求/响应语义、不改流式协议、不动计费判定。**

## A. 修复

### 1. `auto` 成功日志默认安静、并支持布尔开关（N1）

`createAutoFetch` 的 `logDebug` 过去在未传 `isDebug` 时默认 `true`——线上因 `index.mjs`
恒传 `acp_debug` 而无影响，但作为公共导出（`_internal.createAutoFetch`），漏传就会无条件
打 debug 日志。现在默认 `false`，并支持布尔与函数两种形态（与 `AcpBridge.#debugEnabled()`
对齐），顺带修掉「显式传布尔 `isDebug: false` 仍打日志」的潜在 bug。

### 2. 非成功响应不再被当成 ACP 命中（N5）

`auto` 路径只有真正 2xx/3xx 的 `Response` 才清冷却、记 `engine auto: served by vibe-acp`；
4xx/5xx（如 mock 的 500）原样返回、不误记成功。`402 Response` 分支保留并标注为
`defensive / mocks`（真实 `AcpBridge.fetch` 只抛 `AcpError`）。已知限制：200 但 SSE 流内
报错仍会按成功记录（header 阶段无法判定），留待后续在流结束回调里处理。

### 3. Windows `.cmd`/`.bat` 参数补全 `;` `,` `=` 转义（N6）

`quoteCommandLine` 过去只对空格、引号与重定向/管道符加引号；实测 `cmd.exe /d /s /c` 会把
`;` `,` `=` 也当参数分隔符（`--flag=val` 被劈成两个参数、`a;b` / `a,b` 同样断）。现把转义
集扩为 `[\s"&|<>^();,=]`，空参数也整段加引号，避免 `vibeAcpArgs` 传给 `.cmd` 包装器时失效。

### 4. 回收被遗弃的「客户端工具」会话（N7，来自 PR #2 / @xiao398008）

ACP 调用工具后以 `finish_reason: tool_calls` 交给客户端，等其在下一次请求用 `role: tool`
回传结果。客户端取消/崩溃/换会话后 `pendingCalls` 永不清空，而旧代码里 `#sweep()` 与
`#evictIdle()` 都会无条件跳过这类会话——它们永久占用 `maxSessions` 槽位（并让 `isBusy()`
恒真、连带堵住空闲桥的 TTL/LRU 回收），攒满后新会话全部 `503 MAX_SESSIONS`，直到重启宿主。

修复：

- `turn.issue(call)` 打点 `parkedAt`（流式/非流式两处交出工具调用时都刷新）；
- `#sweep()` 超过 `parkedTtlMs`（默认 30 min）回收遗弃 park 并释放子进程；
- `#evictIdle()` 空闲会话优先淘汰，满员且无空闲时才淘汰「超过 `parkedEvictAfterMs`
  （默认 5 min）宽限、parked 最久」的会话；新鲜 park 与进行中的轮次受保护；
- 新增 `parkedTtlMs` / `parkedEvictAfterMs` / `sweepIntervalMs` 选项，`stats` 增加 `parked` 计数。

来源：`bca8d2b`（以 `git cherry-pick -x` 合入，保留作者 @xiao398008 署名）；另补一条回归
用例锁定「新鲜 park 在满员时不得被淘汰、仍抛 `503 MAX_SESSIONS`」。

## B. 文档

### 5. 引擎判定口径收窄（N2 + N3）

README（中英）中「看 `app.log` 判断哪本账」的结论明确限定为「**对使用 `auto` 引擎的
`/chat/completions` 对话请求**」；模型列表 / 探测等非对话请求不计费、不参与该判断；显式
`engine: "direct"`/`"acp"` 也不会打 `engine auto:` 日志；并注明该判据依赖 `app.log` 保留
`debug` 级。

### 6. 归档历史计划（N4）

`docs/plan-v0.1.10.md` / `docs/plan-v0.2.0.md` 顶部补「历史文档（已归档）」横幅，指向对应
release notes 与根目录 README。

## 验证

- `npm test`：**181 / 181** 通过（基线 172 + PR #2 自带 5 + 本次新增 4：N1 两条、N5 一条、
  N7 补「新鲜 park 不淘汰」一条），进程自行退出，零网络零配额。
- `npm pack --dry-run`：21 个文件 / 83.5 kB（解包 263.6 kB），不含 `docs/`、`test/`、
  `fixtures/`、`scripts/` 与实验 JSON。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24 共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm
publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
