# Magpie Mistral Pool v0.1.6

本版聚焦三件事：修复会让客户端进入 60 秒压缩死循环的计费/会话 Bug、补齐 ACP 子进程与磁盘资源的完整生命周期、把插件接上 Magpie 宿主原生能力。全部单元测试本地 mock、零网络零配额。

## 重点修复：上下文 ~90% 反复压缩的死循环

两个耦合 Bug 联手导致 Codex 等客户端在上下文约 90% 附近每分钟压缩一次：

- **`usage` 累计虚报**：`vibe-acp` 的 `_meta.promptTokens` / `PromptResponse.usage` 是子进程整个生命周期的**累计**消耗，插件此前把它当成单次请求的 `prompt_tokens` 透传。同一条会话每多走一次工具调用（park），就会把前面所有轮次再加一遍（实测 `37k → 115k → 157k → 200k → 245k → 292k`，而真实请求体只有 141KB→178KB），第 6 步就撞破客户端的 `auto_compact_token_limit`（如 `group/mistral-vibe` 的 272000）。
  - 修复：`Turn` 记录 `used` / `steps` / `_meta` 累计快照，新增 `#takeTurnUsage()` 在流式/非流式的 `park` 与 `done` 四个出口统一换算为**单回合增量**（扣除 `Conversation.reportedUsage` 基线、`#reset` 清零），对非累计/恒定 mock 保持兼容、不退化为 0。修正后每一跳输出为真实增量，不再假爆阈值，Magpie `usage.jsonl` 也不再平方级重复记账。
- **压缩请求与主会话共享槽位**：Codex 的 `kind=compact` 请求带同一个 `x-session-id` 但 `tools: []`、system 不同，`#conversationKey` 此前只看 `x-session-id`，导致压缩请求因 fingerprint 变化冷重置并杀掉温热的主 `vibe-acp` 子进程，压缩后恢复编码再次冷启，v0.1.4 的温热重放被绕过。
  - 修复：`#conversationKey` 增加 `tools` / `plain` 车道后缀（`s:<id>:tools` 与 `s:<id>:plain`）。压缩请求落在独立 `plain` 车道完成，主 `tools` 子进程保活，压缩后回到主车道即可命中 v0.1.4 的温热重放。

## 生命周期与健壮性

- 修复多轮工具续跑（非流式）缺失 `await` 导致的锁泄漏：取消/超时后 `activeRequests` 正确归零，同一会话可继续取锁。
- 非流式 `park` 响应补齐 `usage`。
- `Queue` 增加 `close()` 唤醒所有等待者，客户端 `reader.cancel()` 后不再悬挂到首字 720s / 空闲 300s 超时；`#nextEvent` 区分"被放弃（499 ABORTED）"与"真超时（504）"。
- `#open()` 失败清理空会话壳；Windows `.cmd`/`.bat` 包装脚本用 `shell: true` 启动；`ENOENT`/`EACCES` 精准映射为 HTTP `500 + CLI_NOT_FOUND`（附可执行路径与 `uv tool install --python 3.14 mistral-vibe` / `options.vibeAcpPath` 指引），不再被 `jsonrpc` 关闭链路吞掉 `error.code`。
- 子进程临时目录（`VIBE_HOME` / runner）在退出、异常重置与下次启动时清理，并清扫超过 24h 的孤立目录。
- 持久会话存储根新增自动轮换：`sessionRetentionDays`（默认 30 天）、`maxSavedSessions`（默认 200 条），绝不删除根目录，单条遇 Windows `EBUSY`/`EPERM` 静默跳过并继续清理其余条目。
- `buildChildEnv` 的 `noProxy` 语义对齐：显式 `noProxy` 覆盖宿主 `NO_PROXY`/`no_proxy`，不再把旧环境变量拼回子进程。
- `AcpBridge.isBusy()` 收敛忙碌判定；`index.mjs` 新增 `bridgeTtlMs`（默认 30 分钟）空闲桥回收与 401 失效即时销毁（关闭其 `McpBridge` 回环监听）。

## 控制面与宿主信号

- `whoami` 仅在 2xx 时使用 10 分钟长缓存；`5xx`/`429` 走短重试 TTL；`401` 立即清 `keyTypes` 并销毁对应桥，等待重登后马上重验。
- 宿主 `AbortSignal` 全链路透传：`identifyKey` / `loadModels` / `fetchBilling` 在调用方中止时**抛回中止异常**（不吞成 `unknown` / 静态回退 / `status: 0`），`auth.usage` 与 `provider.models` 全程接入。
- `createAcpFetch` 仅在调用方 `activeSignal?.aborted` 时透传拒绝（与 direct 引擎一致），其余协议/服务端错误仍返回 JSON 错误 `Response`。

## Magpie 原生集成

- 新增 `auth.options`：`include_api_surface`（`filtersModels: true`，全引擎可见）与仅 ACP 的 `acp_debug`，支持 `input.magpie.option` 实时读取，面板切换即时生效；无宿主时退回静态 `options`。
- 新增 `auth.cli`（仅 ACP）：`installed()` 探测 `vibe-acp --version`，`install({ signal })` 用插件已解析的代理跑 `uv tool install --python 3.14 mistral-vibe`，失败时回退 `manual` 指引。
- 静态模型回退打上 `Symbol.for('magpie.fellBack')`（不可枚举）标记；`auth.methods` 补充中文 `labels`。
- ACP 请求携带 `temperature` / `max_tokens` 时，在调试日志打一条一次性提示（官方 `vibe-acp` 不支持这两个字段）。

## 测试

`npm test` 全绿：**117 / 117**（v0.1.5 基线 92 项，新增 A0 增量核算、compact 车道保活、生命周期、代理、signal、auth.options/cli 等回归）。全部本地 mock。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: direct`，$30 池已满会 402）不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池重置，再决定是否作为降级通道。
- 建议 ACP 路由组开启 `stays=session`，让同一会话稳定复用同一 `vibe-acp` 子进程以命中前缀缓存。
