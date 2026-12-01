# Magpie Mistral Pool v0.2.0

本版是结构重构 + 图片预算 + 三处边界修复，**不含行为回归**：所有 v0.1.2–v0.1.12 的修复
（缓存前缀稳定、温热重放、单回合 usage 增量、compact 车道隔离、`getBridge` 动态取桥、
caller abort 原样重抛、`CLI_NOT_FOUND`/500、状态码优先的错误分类）全部保留并通过回归测试。
全部单元测试为本地 mock，零网络零配额。

## 12-01 账期归因实测（`1201-billing.json`）

同 key、同模型（`deepseek-v4-1-flash-1017`）、同 prompt，每个臂跑 3 次，前后各读一次
`/billing/subscription` 与 `/billing/budget`：

| 臂 | Vibe（$300）Δ（含宿主并发基线） | API（$30）Δ | 结果 |
| --- | --- | --- | --- |
| `direct` + Vibe UA | +$0.01444（同期后台会话约 ~$0.013/min） | **+$0.0000441** | 3/3 成功 |
| `direct` 无 UA | +$0.01287（同期后台会话约 ~$0.013/min） | **+$0.0000441** | 3/3 成功 |
| `acp`（`vibe-acp` 3.1.5） | +$0.03243（后台 + 本臂 3×6659 tokens） | **$0** | 3/3 成功 |

> 注：实验窗口（`10:54:47`–`10:58:31`）内宿主 `group/group-deepseek` 有并发后台流量每分钟消耗约 `~$0.013` 的 `$300` 池（实验开始前 `10:53:35 → 10:54:47` 空档期即上涨 `+$0.031`）；3 次 `41 tokens` 小请求在 API 单价下约为 `$0.0000441`，并不会扣 `$0.014` 到 Vibe 池。

结论：**`direct`（无论是否带 Vibe UA）只扣 `$30` 平台额度，`vibe-acp` 只扣 `$300` Vibe 额度且完全不碰 `$30` 池**。因此 `auto` 引擎把 ACP 当主路、直连只作兜底的设计成立；
`mistral-vibe-api`（`engine: "direct"`）自此可以按需恢复进路由组（仅消耗 `$30` 池，建议作为降级通道）。

## 重构：入口与运行时拆模块（纯搬移，零行为变更）

- `index.mjs` 1,330 行 → 拆出 `src/signin.mjs`（登录 / poll / exchange / 控制面 UA）、
  `src/auto.mjs`（auto 引擎的冷却、探测、透传码表）、`src/acp/pool.mjs`（按 key 的桥池、
  LRU、空闲回收、`probeCliInstalled`）。依赖严格单向：`index.mjs` → `src/auto.mjs` /
  `src/signin.mjs` / `src/acp/pool.mjs`。
- `src/acp/runtime.mjs` 1,308 行 → 拆出 `src/acp/turn.mjs`（Queue / Turn / Conversation 状态机
  与 `mapError`）、`src/acp/cleanup.mjs`（`live` 集合、退出钩子、孤立 runnerDir 回收）。
  `AcpError` / `AcpBridge` / `createAcpBridge` 仍从 `src/acp/runtime.mjs` 透传，
  外部与测试契约不变。
- `export default` 与 `_internal`（12 个键）保持不变，宿主与既有单测无需改动。

## 新增：内联图片预算（严格 413，绝不静默丢图）

- `maxImages`（默认 20）与 `maxImageBytes`（默认 8 MiB）：热会话 `toPromptBlocks()` 与
  冷重放 `promptImages()` 统一硬检查，超限抛 `IMAGE_BUDGET_EXCEEDED`（HTTP 413）。
- 该码在 `mapError` 显式保留 413，并在 `#isFatal` 返回 `false`——**不重建子进程、不清前缀缓存**，
  客户端剥图或精简后可在同一温热会话上重试。
- `auto` 的 `ACP_PASSTHROUGH_CODES` 收录该码：413 原样透传，不冷却、不回落，绝不消耗 $30 池。
- 文本 4 MiB 与图片 8 MiB / 20 张的合计上限保持在 `src/acp/jsonrpc.mjs` 的 16 MiB 帧上限以下。
- `http(s)` 图片 URL 本来不随 ACP 发送，天然不受图片预算约束。
- 单轮已无历史图可剥时直接透传 413，由客户端决定压缩策略。

## 三处边界修复

1. **代理只解析一次**：`buildChildEnv()` 新增可选 `resolved` 参数，桥把插件级
   `resolvedProxy` 直接传下去，不再为每个 ACP 子进程重复 `reg.exe` 读系统代理；
   插件直连与子进程的代理/例外规则严格同源。
2. **Windows `.cmd`/`.bat` 统一启动**：新增 `isCmdShim()` / `quoteCommandLine()` /
   `cmdShimArgv()`，一律经 `ComSpec /d /s /c "<bin>" <args>` 启动并带
   `windowsVerbatimArguments`；`src/acp/runtime.mjs` 与 `probeCliInstalled` 共用同一实现，
   彻底移除 `shell: true`，同时解决含空格路径被截断与 Node 24 `DEP0190` 警告。
3. **计费单边失败不再误判过期**：`usageFromBilling()` 在只有一端失败时保留已拿到的窗口，
   并按失败侧写明 `subscription` / `budget` 的 401 / 402 / 0 / ≥400 诊断；
   `/budget` 的 403 属"无权限"文档语义，不写错误。
   **只有两端都无数据且命中 401 才标 `signIn: 'expired'`**——避免一次抖动就清掉密钥缓存并
   驱逐温热桥、打断正在运行的任务。

## 测试

`npm test` 全绿：**170 / 170**（v0.1.12 为 158）。新增覆盖：

- 图片预算：增量与软重放（`softRebuild`）路径张数/累计 base64 字节超限 413 且子进程不重启、
  `maxTotalBytes` 组合上限、默认 20 张上限、纯文本不撞图片预算、非视觉模型豁免、
  `positiveBudget` 对 `''`/`0`/`Infinity` 的边界。
- `auto` 遇 413 `IMAGE_BUDGET_EXCEEDED` 不冷却、直连 0 次调用；`classifyAcpError` 判 `other`。
- `buildChildEnv` 复用已解析代理（`probed === 0`）。
- `cmdShimArgv` 四种形态：POSIX 直通、含空格 `.cmd`、`.bat`、`.exe`。
- `usageFromBilling` 单边 401 / 402 / 403 / 不可达 / 502 各一条，并补插件级集成断言：单边 401 时
  `signIn` 不被误标且不驱逐温热 ACP 桥、不清除 `whoami` 缓存。

## 升级注意

- 升级后请重载插件宿主（或重启 Magpie）让新代码生效。
- `mistral-vibe-api`（`engine: "direct"`）现在可以按需恢复进路由组（仅消耗 `$30` 平台额度），
  仍建议主要作为 ACP 不可用或 `$300` 池耗尽时的降级通道。
- 长任务仍可能撞客户端自己的超时（如 60 s 无首字节即取消，日志表现为 `499`）；
  这不是插件报错，调低 `effort`、减少单轮携带的图片（本版会明确 413 而不是静默裁剪）
  或放宽客户端超时都能缓解。
- 本版通过 GitHub 分发，不发布 npm 包。
