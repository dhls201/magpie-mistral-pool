# Magpie Mistral Pool v0.2.5

本版聚焦「**让 ACP 中途断连可归因**」「**不再把被掐断的 200 流当成功**」「**回收被客户端遗弃的工具会话**」，并收口了路由日志的多账号去重与 README 判据。不改协议、不自动重试、不动计费池判定。

## A. 回收被遗弃的 client-tool 会话（PR #3）

- 客户端断开但取消未传到桥时，未结算的 `tool_calls` 会永久占住一个 `maxSessions` 槽位：实测 `maxSessions: 1` 下 park 一个会话后，后续新会话全部 `503 MAX_SESSIONS`；默认 8 槽攒满后同样会堵死，直到重启宿主。
- 修复：`Turn` 记录 `lastProgressAt`（`onUpdate` / `issue` / `done` / `fail` / `abandon` 与流每次 pull/enqueue 刷新），孤儿判定改为按「最近进度」而非 `startedAt`；`#sweep()` 超 `orphanTurnMs` 回收，`#evictIdle()` 满员时优先淘汰过 `parkedEvictAfterMs` 宽限的最久 parked 会话。
- 尚未产出首 token 的 turn 阈值提升为 `max(orphanTurnMs, firstOutputMs + 60s)`，避免抢在首字超时前误杀正常等待。
- 顺带修正：Windows 测试改用 `kill(pid, 0)` 轮询判断子进程退出（`exitCode` 在 `taskkill`/`SIGTERM` 下不可靠）；测试夹具触发词 `TRIGGER_LATE` 与既有 `TRIGGER_LATE_RESULT` 前缀冲突已改名 `TRIGGER_DELAYED`。

## B. ACP 流中途失败归因

- 流中途断连（如上游 `Server disconnected`、子进程退出、空闲超时）以前只表现为客户端侧的错误字符串。现在 `#stream` 以 pass-through 计数 `bytes` / `chunks`，在失败出口打**一条** `warn`：

  ```text
  acp stream failed route=acp phase=streaming elapsed=1753ms bytes=736 chunks=3 firstChunkMs=1727 code=ACP_CLOSED kind=child-closed fatal=true compactionNearby=false
  ```

- `kind` 只作诊断：`upstream-disconnect` / `timeout` / `context-window` / `child-closed` / 错误码名；`compactionNearby` 来自 stderr 的 compaction 行，只提示相邻、不作因果证明。
- 调用方主动取消不记这条 warn；每条失败流最多一条，不改变控制流、不触发重试。

## C. 路由只在流成功读完后才算「served」，并按 key 去重

- `auto` 的 ACP 成功（`onSuccess` / `served by vibe-acp` / `onRoute('acp')`）改为在 SSE 流**干净关闭后**上报；中途断连不再被记成「served」（详细原因由 ACP 层那条 warn 给出）。非 SSE（已完整）仍即时上报，`x-magpie-engine` 头照旧设置。
- `serving via …` 日志改为按 API key 去重：多账号交替请求不再让日志来回抖动；单个 key 的线路切换仍各记一条。

## D. README 判据精简

- 中英双语把「谁付钱」的判据改成三条要点，并补上 `acp stream failed …` 的读法：`served by vibe-acp` 仅在 `acp_debug` 打开且 ACP 流成功读完时出现。

## E. vibe-acp 3.1.5 / 3.2.0 与代理 A/B 实测

- 3.1.5 与 3.2.0 的普通流式、工具续跑、prefix cache 与 usage 均正常；`prompt_tokens` 维持约 4.8k，无累计膨胀。3.2.0 的单回合用量语义由 `mergeUsage()` 字段级取大兼容，无需改配置。
- 绕过代理直连（`NO_PROXY=api.mistral.ai`）在本机两版都在 ~148s 无首字超时，说明本机应走代理；代理 A 的 3.1.5 / 3.2.0 共 6 次短请求全部成功。
- 12/02 的 `Server disconnected` 断连发生在代理 A 的 ACP 路径且紧邻一次压缩完成；本版先补齐归因观测（B 项），以便日后复现时可直接读通道/阶段/字节/原因。

## 验证

- `npm test`：**220 / 220** 通过（0.2.4 基线 207 + 孤儿回收、归因、路由去重、SSE 成功判定等回归），进程自行退出，零网络零配额。
- `npm pack --dry-run`：21 文件 / 约 91 kB（解包约 289 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/` 与实验 JSON。
- 真实 `vibe-acp 3.2.0`：活跃长流 `chunks=25 / elapsedMs=13496` 正常读完无 `ABORTED`；主动制造中途断流得到上文那条真实 `acp stream failed` 日志。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24，共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
