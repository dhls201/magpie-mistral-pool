# v0.2.0 架构重构与特性方案（修订定稿）

> **历史文档（已归档）**：本计划已全部落地，实现见 `v0.2.0` 发布说明（`docs/release-notes-v0.2.0.md`）。当前行为以根目录 [README.md](../README.md) 为准。  
> 原状态：方案已自查并与代码核验对齐（现已实现）。
> 基线：`v0.1.12` / `125f0e8` / 工作区干净（`npm test` 158 / 158 全绿，`npm pack --dry-run` 16 文件 / 74.5 kB）。
> 本文档已吸收逐行代码审查发现的 **3 项阻断性漏洞**、**4 项重构欠定义** 与 **Phase 3 参数口径细化**（见文末 §6 对照表）。

---

## 0. 核心前提与结论先行

1. **12-01 账期计费归因已实测定性**（数据落地于未追踪的 `1201-billing.json`）：
   - `direct`（显式 `User-Agent: mistral-client-python/Mistral-Vibe/3.1.5`）与 `direct-noua`（无 Vibe UA）**同等扣减 `api_budget`（$30 池）**；
   - `acp`（经 `vibe-acp`）**仅扣减 `vibe_budget`（$300 池）**，`api_budget` 零变化（`+$0.000000`）。
   - 结论：**直连无法借 UA 消耗 `$300` 池**。`v0.1.10`–`v0.1.12` 确立的 `engine: "auto"` 双池分工（主走 `vibe-acp` → 402/不可用回落直连 `$30`）完全符合服务端真实计费边界，是 `v0.2.0` 架构重构的核心主干。
   - **路由策略更新**：`$30` `api_budget` 已随 12-01 账期清零（实测起点 `$0.000000 / $30.00`），**允许按需将 `mistral-vibe-api` 恢复加入路由组**。
2. **图片预算采用「严格 `413` 拒收」，并同步补齐 `runtime.mjs` 的 `mapError` + `#isFatal` 闭环**（见 §3）：
   - 已在宿主 `D:\Program Files\magpie\data\logs\app.log` 验证（`2026/11/30` 共 125 条命中）：Magpie 网关本身已在拦截上游 `413` 后自动剥离 N 张最旧历史图片并重试；当前轮单图超限时也会诚实透传 `it has no earlier image to leave out`。
   - 关键闭环：`runtime.mjs` 内 `#chat` 的异常落入 `catch`（`:527`）后先过 `#isFatal`（`:795`）再抛 `mapError(error)`（`:323`），因此 Phase 3 **必须跨 `openai.mjs` + `runtime.mjs` + `auto.mjs` 协同落地**，绝不能只改 `openai.mjs`。
3. **两个千行模块按「单一职责 + 严格单向依赖 + 零契约破坏」拆解，再补 3 项已定位的边界加固**（见 §2、§4）：
   - `index.mjs`（`1,329` 行）→ 拆出 `src/signin.mjs`、`src/auto.mjs`、`src/acp/pool.mjs`；
   - `src/acp/runtime.mjs`（`1,307` 行）→ 拆出 `src/acp/turn.mjs`、`src/acp/cleanup.mjs`；
   - 必须完整保留 `export default`、具名导出 `export async function server(...)`、`index.mjs:1316-1329` 的 `_internal` 全部 12 个键，以及 `src/acp/runtime.mjs` 具名导出 `{ AcpBridge, createAcpBridge, AcpError }`。

---

## 1. Phase 0（已完成）：12-01 实测证据与基线现状

### 1.1 `billing-probe.mjs` 实测数据

执行命令：`node scripts/billing-probe.mjs run --arms direct,direct-noua,acp --model deepseek-v4-1-flash-1017 --repeats 3 --settle-ms 60000 --out 1201-billing.json`（走本地代理 + 宿主当前 Vibe Key，未改动任何源码）：

| Arm | 请求结果 | Vibe ($300) Δ | API ($30) Δ | 单次 token 样本 |
| :--- | :---: | :--- | :--- | :--- |
| `direct`（带 Vibe UA） | `3/3` (`200`) | `+$0.014436` (`+0.004812%`) | **`+$0.0000441` (`+0.000147%`)** | `prompt=41, completion=2` |
| `direct-noua`（无 Vibe UA） | `3/3` (`200`) | `+$0.012874` (`+0.004291%`) | **`+$0.0000441` (`+0.000147%`)** | `prompt=41, completion=2` |
| `acp`（经 `vibe-acp`） | `3/3` (`acp`) | `+$0.032429` (`+0.010810%`) | **`+$0.000000` (`0%`)** | `prompt≈6659, cached=384, completion=2` |

> 注：实验期间（`10:54:47`–`10:58:31`）宿主路由日志 `routing/2026-12-01.jsonl` 显示 `group/group-deepseek` 有并发后台流量每分钟约消耗 `~$0.013` 的 `$300` 池额度；`API ($30)` 无任何并发噪声，精确验证了 `direct` / `direct-noua` 同等计入 `$30` 池、`acp` 对 `$30` 池零消耗。

### 1.2 代码规模与实际行数基线

| 文件 | 实际行数 | v0.2.0 处置 |
| :--- | :---: | :--- |
| `index.mjs` | `1,329` | 拆分为入口装配 + 3 个内聚模块 |
| `src/acp/runtime.mjs` | `1,307` | 拆分为 `AcpBridge` 核心 + 2 个支撑模块 |
| `src/acp/config.mjs` | `465` | 接收 `resolvedProxy`、新增共享 `.cmd`/`.bat` 启动辅助 |
| `src/acp/openai.mjs` | `329` | 增加严格 `413` 图片预算校验 |
| `src/billing.mjs` | `200` | 加固单边 `401`/`402` 异常呈现（不误置 `signIn = 'expired'`） |
| `src/core.mjs` / `src/proxy.mjs` / `src/transport.mjs` / `src/thinking.mjs` / `src/acp/mcp.mjs` / `src/acp/jsonrpc.mjs` | `85–448` | 基本不动 |

> `package.json` 的 `files` 已包含 `"src/"`，所有新增在 `src/` 与 `src/acp/` 下的 `.mjs` 会自动进入发布包，无需改 `files` 白名单。

---

## 2. 模块拆分设计（Phase 1 & Phase 2）

### 2.1 Phase 1：拆分 `index.mjs`（零行为改变）

当前 `index.mjs` 同时承载 PKCE 登录机、auto/acp 错误分类与回落状态机、ACP 桥 LRU/TTL 池、`pluginFetch`、`server()` 宿主钩子五大职责。拆为以下边界清晰的纯单向依赖模块：

1. **`src/signin.mjs`**（从 `index.mjs:57-61, 63, 79, 87-278, 1009-1164` 迁出；**注意 `:62` 的 `KEY_TYPE_TTL_MS` 仅由 `keyInfoOf` 在 `:734` 使用，必须留在 `index.mjs`，严禁一并迁走**）
   - 模块内部常量与私有工具：`RATE_LIMIT_MAX_WAIT_MS`、`POLL_429_MAX_ATTEMPTS`、`EXCHANGE_MAX_ATTEMPTS`、`SIGN_IN_TTL_MS`、`WORKSPACE_NOT_ELIGIBLE_CODE`；`sleep(ms, signal)`（`:87-99`，实测仅在 `:227, 259, 1078, 1095, 1153` 的登录流中使用，**钉死为 `src/signin.mjs` 模块私有**，不放入 `src/core.mjs`）。
   - **明确导出常量**：`DEFAULT_SIGN_IN_UA`（`:79`）、`POLL_EVERY_MS`（`:57`）——均同时被留在 `index.mjs` 中的 `server()`（`:699` `signInAgent`、`:708` `signInCtx`）使用；`DEFAULT_CONSOLE_BASE` 继续从 `src/core.mjs:31` 导入给 `index.mjs:638` 使用，不迁入也不重复定义。
   - 导出函数：`rateLimitWaitMs`、`readErrorInfo`、`signInHeaders`、`startSignIn`、`pollSignIn`、`exchangeSignIn`、`whoamiOf`，以及封装 OAuth 轮询 + 429 退避 + callback abort 隔离的 `authorizeWithOAuth({ ctx, log, signal })`。
2. **`src/auto.mjs`**（从 `index.mjs:67-76, 83, 315-635` 迁出）
   - **明确导出常量**：`ACP_FALLBACK_COOLDOWN_MS`、`ACP_MAX_COOLDOWN_MS`、`ACP_POOL_STATE_TTL_MS`、`ACP_PROBE_TTL_MS`、`ACP_QUOTA_PROBE_GAP_MS`、`MAX_MATERIALIZE_BYTES`、`CHAT_PATH`、`ACP_UNAVAILABLE_CODES`、`ACP_PASSTHROUGH_CODES`、`QUOTA_HINTS`、`AUTH_HINTS`（其中 `ACP_POOL_STATE_TTL_MS` 与 `ACP_QUOTA_PROBE_GAP_MS` 供留在 `index.mjs` 的 `poolStates` / `quotaProbes` / `probeQuotaInBackground` 导入，避免 Step 1 归属漂移）。
   - 导出函数：`resolveEngine`、`modelFromBody`、`jsonErrorResponse`、`tagEngine`、`classifyAcpError`、`sendViaAcp`、`createAcpFetch`、`createAutoFetch`。
3. **`src/acp/pool.mjs`**（从 `index.mjs:808-908, 1295-1300` 迁出）
   - 导出 `createBridgePool({ maxBridges, bridgeTtlMs, idleCheckMs, resolveBridgeOptions, onEvict, log })`：集中管理 `acpBridges` `Map`、LRU 淘汰、`opening`/`busy` 保护、空闲 TTL 巡检定时器（`ensureBridgeTimer` / `stopBridgeTimer`）、`evictBridge(key)`、`acpFor(key)`、`closeAll()`。
   - 放置 `probeCliInstalled({ vibeAcpPath, vibeAcpArgs })`（调用 Phase 4 的 `src/acp/config.mjs` 统一 spawn 辅助，消除重复 `.cmd`/`.bat` 逻辑）。
4. **`index.mjs`**（精简后的插件装配合约）
   - 保留 `KEY_TYPE_TTL_MS`（`:62`）、`keyOf(auth)`（`:85`，供本文件多处使用并通过 `_internal.keyOf` 暴露）、`createPluginFetch`、`keyInfoOf`、`quotaProbes` / `poolStates` 状态管理。
   - **必须保留 `export async function server(input = {}, options = {})`** 具名导出（`test/plugin.test.mjs:8` 直接 `import plugin, { server, _internal } from '../index.mjs'`），`export default { id: PROVIDER, server }`。
   - **必须保留 `_internal` 全部 12 个键**（`index.mjs:1316-1329`）：
     `startSignIn`、`pollSignIn`、`exchangeSignIn`、`rateLimitWaitMs`、`keyOf`、`createAcpFetch`、`createAutoFetch`、`classifyAcpError`、`resolveEngine`、`modelFromBody`、`jsonErrorResponse`、`STATIC_VIBE_MODELS`。

**依赖方向（严格单向，无环）**：
- `index.mjs` → `{ src/signin.mjs, src/auto.mjs, src/acp/pool.mjs, src/acp/config.mjs, src/billing.mjs, src/core.mjs, src/proxy.mjs, src/transport.mjs }`
- `src/acp/pool.mjs` → `{ src/acp/runtime.mjs, src/acp/config.mjs }`
- `src/auto.mjs` 不导入 `index.mjs`、`src/acp/pool.mjs` 或 `src/acp/runtime.mjs`（仅通过 `getBridge` 回调调用）。

### 2.2 Phase 2：拆分 `src/acp/runtime.mjs`（零行为改变）

当前 `src/acp/runtime.mjs` 有 `1,307` 行，需特别理清 `live` `Set`（`:259`）与 `killTree`（来自 `src/acp/config.mjs:429`）的真实引用关系，避免拆出 `runtime ↔ cleanup` 循环依赖：

1. **`src/acp/cleanup.mjs`**（从 `src/acp/runtime.mjs:259-321` 迁出）
   - **导入来源**：`killTree` 从 `./config.mjs`（`:429`）直接导入，**绝不导入 `./runtime.mjs`**。
   - **持有状态**：将模块级 `const live = new Set()`（`:259`）、`let exitHook = false`（`:260`）、`let orphanCleanupScheduled = false`（`:276`）一并迁入 `cleanup.mjs`。
   - **导出 API**：
     - `registerLive(bridge)`：`live.add(bridge); installExitHook()`（供 `AcpBridge` 构造器 `:376` 调用）；
     - `unregisterLive(bridge)`：`live.delete(bridge)`（供 `AcpBridge.dispose()` `:412` 调用）；
     - `removeRunnerDir(dir)`；
     - `liveRunnerDirs()`（遍历 `live` 与 `bridge.conversations.values()` 收集存活目录）；
     - `installExitHook()`（遍历 `live` 与 `bridge.conversations.values()` 调 `killTree` + `removeRunnerDir`）；
     - `scheduleOrphanRunnerCleanup()`（严格维持现有调用点：**在 `AcpBridge` 的 `#open()`（`:764`，`conv.alive = true` 之后）调用**，而非移到构造器或模块加载期，确保 Step 2 严格零行为变更）。
   - 说明：`cleanup.mjs` 仅读取 `bridge.conversations` duck-type 字段，无需反向依赖 `AcpBridge` 类定义，依赖保持严格单向：`runtime.mjs → cleanup.mjs → config.mjs`。
2. **`src/acp/turn.mjs`**（从 `src/acp/runtime.mjs:41-45, 51-258, 323-347, 1282-1302` 迁出）
   - 导出：`AcpError`、`Queue`、`Turn`、`Conversation`、`deferred`、`delay`、`throwIfAborted`、`waitFor`、`mapError`、`jsonResponse`、`clampToolText`（以及 `DEFAULT_FIRST_OUTPUT_MS` / `DEFAULT_RELAY_MS` / `DEFAULT_CANCEL_SETTLE_MS` 等流控常量）。
3. **`src/acp/runtime.mjs`**（精简后的 `AcpBridge` 核心）
   - 聚焦会话规划 `#planPrompt`、进程建连 `#open`、权限与 MCP 工具循环、`#prompt` / `#response` 调度、`#isFatal` / `#abandonTurn`。
   - **保留导出**：`export { AcpError, AcpBridge, createAcpBridge }`（`test/acp.test.mjs:8` 直接 `import { AcpBridge } from '../src/acp/runtime.mjs'`）。

---

## 3. Phase 3：严格 HTTP `413` 图片预算控制

### 3.1 现状问题与精确边界分析

- 当前 [src/acp/openai.mjs](file:///D:/workspaceAI/magpie-mistral-pool/src/acp/openai.mjs#L217-L268) 的 `DEFAULT_MAX_REPLAY_BYTES = 4 * 1024 * 1024` 只统计**文本** UTF-8 字节：
  - 热会话增量分支（`runtime.mjs:518`）：`toPromptBlocks(plan.input, { supportsImages, maxBytes })` 无限制把 `imageParts(message.content)` 追加进 `blocks`；
  - 冷重放分支（`runtime.mjs:508-517`）：在 `buildReplayText(...)` 之后无限制拼接 `promptImages(plan.input)`。
- 注意两项源码事实：
  1. `src/acp/jsonrpc.mjs` 中的 `MAX_LINE_BYTES = 16 MiB` 仅在 `#onData`（`:150`、`:159`）校验**入站**帧；出站 `#write`（`:135`）没有字节上限拦截。因此设定略小于 `16 MiB` 的发送上限（即 `maxBytes + maxImageBytes + 64 KiB` = `12 MiB + 64 KiB` 总 prompt 天花板）的目标是**保护子进程 stdin 读取/内存解析峰值、为 JSON 转义留足余量、并在请求进入 upstream 前明确对齐载荷上界**，触发 Magpie 网关的 `413` 剥图重试而不是把超大请求推到上游或卡死子进程。
  2. `imageParts()`（`src/acp/openai.mjs:83-93`）**只提取 `data:...;base64,...` 内联图**；`http(s)` 图片 URL 本身不会转成 ACP `image` 块发送，因此预算仅针对真正随 JSON-RPC 发出的内联 base64 图片统计。

### 3.2 跨 3 文件协同设计与防回归闭环

Phase 3 **同时改动 `src/acp/openai.mjs`、`src/acp/runtime.mjs`、`src/auto.mjs`**：

1. **`src/acp/openai.mjs`（预算判定与 413 错误生成）**
   - **默认上限**：
     - `DEFAULT_MAX_IMAGES = 20`（可通过 `options.maxImages` 覆盖；选用 `20` 而非 `10`，避免合法的「单轮多截图」因为没有更早历史图可剥而被过早拦截）；
     - `DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024`（可通过 `options.maxImageBytes` 覆盖，按每个 `image.data` base64 字符串的 `Buffer.byteLength(data, 'utf8')` 累计，直接对应 JSON-RPC 载荷体积，无解码拷贝开销）；
     - 组合上限：`maxTotalBytes` 默认取 **`maxBytes + maxImageBytes + 64 * 1024`**（即 `12 MiB + 64 KiB`，与 `buildReplayText` 在 `openai.mjs:245` 允许文本到 `maxBytes + 64 * 1024` 保持一致，避免冷重放无图/小图请求在 `12 MiB` 边界被误拒；且当 `images.length === 0` 时直接跳过图片预算检查）。
   - **统一数字参数解析 helper `positiveBudget(value, fallback)`**：
     - 与 `maxReplayBytes` 语义一致且显式规避 `Number('') === 0` / `null` / `false` / `NaN` 陷阱：仅当原始值是有限正数（或可解析为有限正数的非空字符串）时采用；若需支持 `Infinity` 表示「不限制」，则显式放行 `value === Infinity || value === 'Infinity'`，绝不靠隐式类型转换。`runtime.mjs` 中 `maxReplayBytes`、`maxImages`、`maxImageBytes` 共用该规范。
   - **共享校验 `checkImageBudget(images, { maxImages, maxImageBytes, textBytes, maxTotalBytes })`**：
     - 当 `supportsImages === false` 时直接跳过图片抽取，不误拒绝非视觉模型携带的历史图片；
     - 当 `supportsImages === true` 时：只要图片数 `> maxImages`、累计图片 base64 字节 `> maxImageBytes`、或 `textBytes + imageBytes > maxTotalBytes`，立即抛出错误：
       - `error.code = 'IMAGE_BUDGET_EXCEEDED'`
       - `error.status = 413`
       - `error.message` 写明实测图片数/字节与预算上限，以及拒绝静默丢图。
     - 若单轮消息本身就超过 `maxImages`（例如单轮 > 20 张）或单图超限，由于网关只能剥离历史轮旧图、无更早图片可降载，将直接向上透传清晰的 `413`，并在 `release-notes-v0.2.0.md` 中明写该预期行为。
2. **`src/acp/runtime.mjs`（以及拆分后 `turn.mjs` 中的 `mapError`）——阻断性闭环**
   - 构造器解析 `this.maxImages` 与 `this.maxImageBytes`。
   - 冷重放分支（`:508-517`）先算 `replayText` 与 `Buffer.byteLength(replayText, 'utf8')`，再以同一 `checkImageBudget` 校验 `promptImages(plan.input)`；热增量分支（`:518`）在 `toPromptBlocks()` 内统一执行。
   - **`mapError(error)` 显式分支（`:325` 旁）**：
     ```js
     if (error?.code === 'IMAGE_BUDGET_EXCEEDED') return new AcpError(error.message, 'IMAGE_BUDGET_EXCEEDED', 413)
     ```
     缺少这一行会退化成 `PROVIDER_ERROR / 500`。
   - **`#isFatal(error)` 豁免名单（`:809` 旁）**：
     ```js
     case 'IMAGE_BUDGET_EXCEEDED':
       return false
     ```
     缺少这一行会在 `:530` 触发 `this.#reset(conv)`，**当场杀死温热 `vibe-acp` 子进程并丢失全部前缀缓存**；加上后子进程与会话完整保留，Magpie 网关剥图后紧接着发来的重试请求可直接在同一个温热会话续跑。
3. **`src/auto.mjs`（分类显式对齐）**
   - 虽然后端 `classifyAcpError()`（原 `index.mjs:426`）对任意 `400 <= status < 500` 已返回 `'other'`，仍把 `'IMAGE_BUDGET_EXCEEDED'` 明确加入 `ACP_PASSTHROUGH_CODES` 作为显式契约白名单与冗余双保险，确保绝不触发 `acpQuotaBlockedUntil` 冷却或回落 `$30` 池。

---

## 4. Phase 4：边界缺陷修复与文档对齐

### 4.1 3 项已定位问题修复

1. **`resolvedProxy` 一次解析并透传给 `buildChildEnv`**（`index.mjs`、`src/acp/pool.mjs`、`src/acp/runtime.mjs`、`src/acp/config.mjs`）：
   - 现状：`index.mjs:668` 已通过 `resolveProxy()` 得到 `resolvedProxy`，但 `acpFor`（`:853` 定义、`:872` 传参）拆回字符串 `proxyUrl` / `noProxy` 传给 `createAcpBridge`，而 `runtime.mjs:699` 调 `buildChildEnv` 时又重走了一遍 `resolveProxy(...)`。
   - 修复：允许 `createAcpBridge` 与 `buildChildEnv` 直接接收已解析的 `resolvedProxy` 对象，避免重复探测并保证宿主 HTTP transport 与子进程环境变量代理策略严格同源。
2. **Windows `.cmd`/`.bat` shim 统一安全启动**（`src/acp/config.mjs`、`src/acp/runtime.mjs`、`src/acp/pool.mjs`）：
   - 现状：`src/acp/runtime.mjs:707-715` 与 `index.mjs:888-889` 各自重复 `isCmdShim` + `spawn(binary, args, { shell: true })`；在 Node 24 下会触发 `DEP0190`，且路径/参数含空格时存在拆分错位风险。
   - 修复：在 `src/acp/config.mjs` 提取单一共享启动 helper：Windows 遇到 `.cmd`/`.bat` 时显式构造 `process.env.ComSpec || 'cmd.exe'` 与 `['/d', '/s', '/c', quoteCmdLine([binary, ...args])]`（不传 `shell: true`），彻底消除重复、含空格路径断链与 Node 24 `DEP0190` 警告。
3. **`usageFromBilling` 单边 `401`/`402` 异常呈现加固**（[src/billing.mjs](file:///D:/workspaceAI/magpie-mistral-pool/src/billing.mjs#L182-L198)）：
   - 现状：`if (!billing?.subscription && !billing?.budget)` 仅在两接口同时无返回对象时处理 `401`/`402`；若 `/subscription` 成功而 `/budget` 返回 `401`/`402`（或反之），不仅可能丢掉错误提示，**更需警惕误置 `out.signIn = 'expired'`**——因为 `index.mjs:1192-1196` 只要见到 `usage.signIn === 'expired'` 就会执行 `keyTypes.delete(key)` + `evictBridge(key)`，单边抖动 `401` 会误杀健康的长任务温热桥！
   - 修复钉死约束：
     - **仅当双侧均失败且存在 401（即维持 `!billing?.subscription && !billing?.budget` 大前提，或 `whoami` 也失效时）才设置 `out.signIn = 'expired'`**；
     - 若仅为单边 `401` 或单边 `402`（即另一侧 `200` 成功拿到有效数据），**绝不设置 `out.signIn = 'expired'`**，只保留已取得的 `plan`/`windows`/`payg` 并附加诊断性 `out.error`（如标明受影响接口的 401/402 状态），避免清缓存与误杀健康桥。

### 4.2 文档与发版对齐

- 更新 `docs/publish.md`：同步测试基线数、打包文件清单数与 12-01 账期核验结论；
- 编写 `docs/release-notes-v0.2.0.md`：汇总架构拆分、12-01 计费实测、`413` 图片预算（含默认 20 张 / 单轮超限直接透传说明）与 `mistral-vibe-api` 允许按需恢复路由组；
- 按需更新 `README.md` / `README.en.md` 中的配置项（`maxImages`、`maxImageBytes`）与 12-01 实测行为说明。

---

## 5. 实施步骤、涉及文件与验收矩阵（5 个 Commit）

| 步骤 | 改动范围 | 核心验收门禁（新增/必过用例） |
| :--- | :--- | :--- |
| **Step 1** | `index.mjs` + 新增 `src/signin.mjs`、`src/auto.mjs`、`src/acp/pool.mjs` | 1. 原有 `158 / 158` 全绿；<br>2. 断言 `_internal` 全部 12 个键存在且可用；<br>3. 断言 `import plugin, { server, _internal } from './index.mjs'` 契约不变。 |
| **Step 2** | `src/acp/runtime.mjs` + 新增 `src/acp/turn.mjs`、`src/acp/cleanup.mjs` | 1. 原有测试全绿 + 进程自然退出（无 `--test-force-exit`）；<br>2. 断言 `import { AcpBridge, createAcpBridge, AcpError } from './src/acp/runtime.mjs'` 契约不变，且无循环依赖。 |
| **Step 3** | **`src/acp/openai.mjs` + `src/acp/runtime.mjs`（含 `turn.mjs` 里的 `mapError`）+ `src/auto.mjs`** | 1. 图片字节超限 / 张数超限（默认 > 20 张）/ 含图请求超 `maxBytes + maxImageBytes + 64 KiB`（`12 MiB + 64 KiB`）均返回 **HTTP `413`**（而非 `500`）；冷重放无图文本（<= `maxBytes + 64 KiB`）不被误拒；<br>2. `#isFatal` 对 `IMAGE_BUDGET_EXCEEDED` 返回 `false`：**同一温热子进程不重启，下一轮复用原会话**；<br>3. `auto` 遇 `IMAGE_BUDGET_EXCEEDED` **0 次直连调用、不写入 ACP 冷却**；<br>4. 非视觉模型（`supportsImages: false`）与 `http(s)` 图片 URL 豁免；<br>5. 单轮 21 图（超过默认 20）严格报 `413`、`positiveBudget('')` 回落默认值而不返回 `0`。 |
| **Step 4** | `src/acp/config.mjs`、`src/acp/runtime.mjs`、`src/acp/pool.mjs`、`src/billing.mjs`、`index.mjs` | 1. `resolvedProxy` 直传 `buildChildEnv`（验证不重复触发 Windows 注册表探测）；<br>2. 含空格路径的 `.cmd`/`.bat` shim 启动用例通过，且不产生 `DEP0190`；<br>3. `usageFromBilling` 单边 `401`（如 `/subscription` 200 + `/budget` 401）只写 `out.error`，**`out.signIn` 为 `undefined`，且插件集成测断言 `evictBridge` 未被调用**；双侧失效 `401` 仍正常触发 `expired` + `evictBridge`。 |
| **Step 5** | `package.json`（`0.2.0`）、`README.md`、`README.en.md`、`docs/publish.md`、`docs/release-notes-v0.2.0.md` | 1. `npm test` 连续跑两次全绿且自行退出；<br>2. `npm pack --dry-run` 核验所有新增 `src/**/*.mjs` 已打入，且无 `docs/`、`test/`、`scripts/`、`1201-billing.json`。 |

---

## 6. 审查修正对照表（逐条落点）

| 来源审查意见 | 核验结果 | 在本计划中的具体落点 |
| :--- | :--- | :--- |
| 1. `IMAGE_BUDGET_EXCEEDED` 缺 `mapError` 与 `#isFatal` 会变 `500` 并杀温热子进程 | **实证属实**（`runtime.mjs:323, 527, 795`） | §0.2、§3.2.2 钉死 `mapError` 显式映射 `413` 与 `#isFatal` 归为 `false`，§5 Step 3 明确跨 3 文件改动与温热续跑验收用例 |
| 2. 单边 `401` 置 `signIn = 'expired'` 会误杀健康桥 | **实证属实**（`index.mjs:1192-1196`, `billing.mjs:184-198`） | §4.1.3 钉死「仅双侧无数据且含 401 才设 `signIn = 'expired'`，单边只挂 `out.error`」，§5 Step 4 增加断言 `evictBridge` 未被调用 |
| 3. `MAX_LINE_BYTES` 只校验入站 `#onData`（`:150, :159`），出站 `#write`（`:135`）不校验 | **实证属实**（`jsonrpc.mjs:135-162`） | §3.1 修正 `12 MiB` 上限论据为「子进程读取/内存峰值、JSON 转义余量、对齐上界触发 413」 |
| 4. `live` Set 归属与 `killTree` 来源未明，有循环依赖风险 | **实证属实**（`runtime.mjs:259, 376, 412`, `config.mjs:429`） | §2.2.1 明确 `live` 迁入 `cleanup.mjs` 并导出 `registerLive` / `unregisterLive` / `liveRunnerDirs`；`killTree` 直接引 `./config.mjs` |
| 5. `keyOf` / `sleep` / `{ server }` / `ACP_POOL_STATE_TTL_MS` / `ACP_QUOTA_PROBE_GAP_MS` 归属与导出欠定义 | **实证属实**（`index.mjs:85, 87, 636, 749-806`, `plugin.test.mjs:8`） | §2.1 逐项显式分配归属与导出清单，§5 Step 1 增补 `_internal` 12 键与 `{ server }` 断言 |
| 6. Phase 3 默认值、`'' === 0` 边界、`http` 图豁免、冗余 `ACP_PASSTHROUGH_CODES` 与默认值 10 → 20 | **实证属实**（`openai.mjs:83-93`, `runtime.mjs:367`, `index.mjs:426`） | §3.1/§3.2 采用 `DEFAULT_MAX_IMAGES = 20`、`positiveBudget` 防 `'' === 0`、写明仅统计 `data:...;base64,`，并标注 `ACP_PASSTHROUGH_CODES` 为显式兜底 |
| 7. 二轮 5 处一句话精度修正：`DEFAULT_SIGN_IN_UA` / `POLL_EVERY_MS` 导出、`DEFAULT_CONSOLE_BASE` 留 `core`、`KEY_TYPE_TTL_MS` 留 `index`、`sleep` 私有、`scheduleOrphanRunnerCleanup` 调用点 `:764`、`maxTotalBytes = maxBytes + maxImageBytes + 64 KiB`、行号微调 | **实证属实**（`index.mjs:31, 57, 62, 79, 638, 699, 708, 734, 853, 872`, `runtime.mjs:764`, `openai.mjs:83-93, 245`） | 已全部并入 §2.1、§2.2、§3.1、§3.2、§4.1.1，无任何跨文件常量/调用点歧义 |
