# v0.1.10 方案（定稿）：参考项目对齐与 `engine: "auto"`

> **历史文档（已归档）**：本计划已全部落地，实现见 `v0.1.10` 发布说明（`docs/release-notes-v0.1.10.md`）。当前行为以根目录 [README.md](../README.md) 为准。  
> 基线 `v0.1.9` / `ada4506` / `npm test` 128/128（18.7s）。
> 本版已并入审方 4 项技术修正（见 §11 对照表）与 4 项拍板结论（见 §10）。

---

## 0. 结论先行

1. **`magpie-mistral-code` 不能 merge，只能摘取。** 它基于我方 v0.1.5，缺 v0.1.6 → v0.1.9 的 8 项修复（单回合 usage 增量、`tools`/`plain` 双车道、桥 TTL/LRU/`opening` 预占、`getBridge` 动态取桥、回调隔离、sessions GC、`resolveVibeAcp` 正缓存、REPLAY_OVERFLOW）。净新增只有 4 项：**auto 引擎**、**402 明细**、**PATH 探测**、**控制面 UA**。
2. **`engine: "auto"` 做成默认**，但必须同时具备四件套：回落 `warn` 日志、`auth.usage` 主计数池切换、402 明细直达 UI、`disable_acp_fallback` 逃生阀。缺任何一条都会变成「以为在花 $300、其实在花 $30」。
3. **不采纳** `dispose()` hook（宿主 `host-223444becd7e.js` 中 `dispose` 命中数 **0**）、聊天请求伪造 UA、`sync-upstream` workflow。
4. **不改** `CLI_NOT_FOUND` / 500 契约（v0.1.6 刻意拍板，防路由组无脑重试），auto 的回落判定额外识别它即可。
5. 节奏：v0.1.10 = **5 个 commit**，测试 128 → 约 145。图片预算留 v0.1.11。

---

## 1. 参考仓状态（已全部 `git pull --ff-only`）

| 仓库 | HEAD | 版本 | 与本项目关系 | 可移植度 |
| --- | --- | --- | --- | --- |
| `magpie-mistral-pool`（本仓） | `ada4506` | v0.1.9 | — | — |
| `magpie-mistral-code` | `1836fbd` | 0.3.1（包名 `@solary/magpie-mistral-vibe`） | **同源分叉**，基于我方 v0.1.5 | 高（摘取式） |
| `dsh-plugin-bundle/dsh-mistral-pool` | `e61a155` | 0.5.1 | 异构宿主，ACP 池成熟实现 | 中（模式借用） |
| `plugins/packages/agy-cli` | `a0b5a072` | — | 同宿主 ACP 桥参考 | 低（架构不同） |
| `mistral-vibe` | `fb7511a7` | 3.1.5 | 上游 CLI / `vibe-acp` | 仅作校验依据 |
| `MistralVibe2API` | `ea543e6` | — | 纯直连网关 | 低（已具备同类能力） |

---

## 2. 逐仓分析

### 2.1 `magpie-mistral-code` vs 我们：净新增 / 已具备 / 已回退

| 能力 | 他们（0.3.1） | 我们（v0.1.9） | 处置 |
| --- | --- | --- | --- |
| `engine: auto` 判定 + 运行时回落 | 有（`index.mjs:305,384`） | 无 | **移植（主干）** |
| `selectAutoCountingPool` / `isPoolExhausted` / `hasRemainingQuota` | 有（`src/billing.mjs:134-166`） | 无 | **移植** |
| 402 明细 `subscriptionDetail` / `budgetDetail` | 有（`src/billing.mjs:77-131,184-193`） | 无 | **移植** |
| `findExecutableInPath`（PATH + PATHEXT + home 候选） | 有（`src/acp/config.mjs:272-324`） | 仅 `where.exe`（`:310-337`） | **合并** |
| 控制面固定 UA | 有（`DEFAULT_SIGN_IN_UA`） | 仅 `options.userAgent` | **部分移植（红线例外）** |
| `dispose()` 生命周期 hook | 有（`index.mjs:871`） | 无 | **不采纳**（宿主 0 调用） |
| `createAcpFetch` 动态取桥 | 无，回退为静态 `bridge` | 有（`index.mjs:282-332`） | **保留我们的** |
| caller abort 重抛（不压成 499 JSON） | 无 | 有（`test/plugin.test.mjs:530`） | **保留我们的** |
| `signal` 透传到 `usage` / `models` | 无，已删 | 有 | **保留我们的** |
| 单回合 usage 增量 / `tools`·`plain` 双车道 | 无 | 有 | **保留我们的** |
| 桥空闲 TTL / LRU / `opening` 预占 | 无 | 有（`index.mjs:444-517`） | **保留我们的** |
| 缺 CLI 报 `CLI_NOT_FOUND` / 500 | 改成 503 `ACP_UNAVAILABLE` | 有（`runtime.mjs:325,332,763-766`） | **保留我们的 500** |
| `magpie.fellBack` 静态目录标记 | 无，已删 | 有 | **保留我们的** |

> **不要 `git merge` 或整文件覆盖。** 按 §6 清单逐点摘取；`src/acp/runtime.mjs` 除 `#open` 不改、`src/acp/jsonrpc.mjs` 一行都不动。

### 2.2 他们的 auto 引擎源码拆解

- `resolveEngine(value)`（`index.mjs:305`）：`acp` / `direct` / 其余一律 **`auto`**。
- `createAutoFetch({...})`（`index.mjs:384-454`）：只拦 `POST /chat/completions`，其余路径直接 `directFetch`。
- 请求体先物化（`request.clone().arrayBuffer()`），再用 `modelFromBody()` 取 `model`。

**请求前判定（命中即直连，`index.mjs:806-820`）**：

| 顺序 | 条件 | 原因码 |
| --- | --- | --- |
| 1 | `isApiSurfaceModel(model)`（codestral/ministral/pixtral） | `api-surface-model` |
| 2 | `keyTypes.get(key).keyType === 'api'` | `api-key` |
| 3 | `!isAcpUsableNow()`（未装 CLI / 上次不可用冷却） | `acp-unavailable` |
| 4 | `now < acpQuotaBlockedUntil`（402 冷却，默认 5 min） | `acp-quota-cooldown` |
| 5 | 计费快照：vibe 100% 且 api 有余量（< 5 min） | `vibe-pool-exhausted` |

**运行时回落（`index.mjs:415-452`）**：

| 事件 | 行为 |
| --- | --- |
| `bridgeFor()` 抛 `ACP_UNAVAILABLE` / `ENOENT` | 记 60s 不可用 → 同请求走直连 |
| `response.status === 402` | `body.cancel()` → 记冷却 → 同请求走直连 |
| 抛 `402` / `QUOTA` / `AUTH_OR_QUOTA` | 记冷却 → 同请求走直连 |
| `signal.aborted` | 原样抛出（**不回落、不包 499 JSON**） |
| `429` | 不在任何分类里 → 原样抛错，**不回落**（正确） |
| 其它错误 | JSON 错误响应，不回落 |

### 2.3 参考实现的 5 个缺陷（移植时必须加固）

| # | 缺陷 | 后果 | 我们的加固 |
| --- | --- | --- | --- |
| D1 | `createAcpFetch({ bridge: acpFor(key) })` 静态捕获实例 | 桥被 TTL/LRU/401 回收后，宿主缓存的 `fetch` 永久 500 `MCP bridge was closed` | 强制 `getBridge: () => acpFor(key)`（v0.1.8 已修，不得回退） |
| D2 | abort 被压成 `499` JSON 响应 | 与直连引擎语义分叉，破坏 v0.1.6 契约（`test/plugin.test.mjs:530`） | 两个 fetch 都先判 `activeSignal?.aborted` → `throw error` |
| D3 | `keyType` 冷启动未知时仍先起 `vibe-acp` | API key 首次请求白起一个子进程，冷却 5 min 后才纠偏 | `loader()` 非阻塞预热 `keyInfoOf(key)`；首次 `AUTH_OR_QUOTA` 按已落定 keyType 再分类 |
| D4 | `poolStates` 只由 `auth.usage`（UI 面板）刷新 | 无面板场景（CLI / headless）永远不知道 $300 已耗尽，每个冷却窗口再吃一次 402 | 402 时 **先立即写 5 min 基础冷却并立刻回落**，再 fire-and-forget（按 key 去重）拉一次 `fetchBilling` 把冷却延长到 `min(reset_at, 6h)` |
| D5 | body 物化无上限、且直接读一次性流 | 大请求整包进内存；`ReadableStream` 读到一半超限后无法回放 | 见 §3.4 的 `content-length` 预检 + `tee()` 方案，上限 32 MiB |

### 2.4 `dsh-mistral-pool` 值得借的两点

| 能力 | 位置 | 价值 |
| --- | --- | --- |
| `isAcpKeyExhausted(error)` 正则分类器（区分「key 无效 401」与「额度耗尽 402」） | `lib/acp-runtime.js:789-825` | auto 必须精确区分，否则会把 401 当额度耗尽误冷却 |
| 图片数量/字节预算 + `IMAGE_OFFLOAD_REQUIRED`（保留最新、卸载最旧） | `lib/image-budget.js` | 我们目前全量透传图片，多图请求可能被上游拒收且无明确错误 → **留 v0.1.11** |

> 他们 `REPLAY_BUDGET_BYTES = 512 KiB` 与我们 1 MiB + 413 语义等价，**不改**。

### 2.5 `mistral-vibe` 侧证据（确认 v0.1.2 的修法正确）

`vibe/app_server/_runtime.py:894-955`：`ThrowawayStorageRoot` 只在 `session_logging.enabled is false` 时才建 `mkdtemp(prefix="vibe-session-logging-disabled-")`。我们 v0.1.2 已改为 `session_logging.enabled = true` + 稳定 `save_dir`，所以 `<available-plugins><path>` 前缀已稳定 —— **issue #1 的修法站得住**，本次不再改动。

### 2.6 `MistralVibe2API` / `agy-cli`

- `MistralVibe2API` 的 header 白名单与 `surface=vibe-code` 过滤我们早已具备；`src/anthropic.mjs`（Anthropic 入站协议）与 Magpie 宿主形态不匹配，**不做**。
- `agy-cli` 的 `park-reread` / `step-usage` / `usage-settlement` / `transient-history` 与我们 v0.1.6 已完成的 park 与增量核算同构，无净新增。

---

## 3. `engine: "auto"` 设计

### 3.1 语义

    acp     只用官方 vibe-acp（$300 Monthly Vibe）
    direct  只用直连 Platform API（$30 API credits，surface=vibe-code）
    auto    默认档：优先 vibe-acp；无法使用或额度用尽时逐跳回落到直连

命名（`index.mjs:627-635` 增加第三分支）：

| providerId | engine | 名称 |
| --- | --- | --- |
| `mistral-vibe` | acp | `Mistral Vibe (ACP · $300)` |
| `mistral-vibe` | direct | `Mistral Vibe` |
| `mistral-vibe-api` | direct | `Mistral Vibe (API)` |
| `mistral-vibe` | auto | `Mistral Vibe (Auto)` |
| 自定义 | auto | `Mistral Vibe (Auto · <providerId>)` |

> 约束：`test/plugin.test.mjs:131-140` 已断言 `mistral-vibe-api` 必须叫 `Mistral Vibe (API)`，不要顺手动它。

### 3.2 判定顺序（最终版，命中即停）

| 顺序 | 条件 | 结果 | 日志 |
| --- | --- | --- | --- |
| 1 | `disable_acp_fallback` 为 true | ACP，失败即报错 | — |
| 2 | `isApiSurfaceModel(model)` | 直连 | debug |
| 3 | `keyType === 'api'` | 直连 | debug |
| 4 | `!isAcpUsableNow()` | 直连 | warn（每次状态翻转只记一次） |
| 5 | 402 冷却未过期 | 直连 | debug |
| 6 | 计费快照：vibe 耗尽且 api 有余量（< 5 min） | 直连 | debug |
| 其它 | — | ACP | — |

### 3.3 代码结构（`sendViaAcp` 共享原语）

参考实现把 `bridge.fetch` 直接写进 auto，导致错误码契约与 `createAcpFetch` 分叉。抽出共享原语：

```js
// 只发请求，只抛类型化错误，不做任何 HTTP 包装（499/402/500 语义全部保留可判）。
// 负责三件事：Request → url/method/body 归一化；非 /chat/completions 走 onFallback；
// 每次调用都通过 getBridge() 解析当前有效桥。
async function sendViaAcp({ input, init, getBridge, onFallback }) { ... }

// acp 单引擎：保持现有契约，一个字都不改语义
function createAcpFetch({ getBridge, fallback }) {
  return async (input, init = {}) => {
    const request = input instanceof Request ? input : null
    const activeSignal = init.signal ?? request?.signal
    try {
      return await sendViaAcp({ input, init, getBridge, onFallback: fallback })
    } catch (error) {
      // v0.1.6 契约：caller abort 原样重抛，绝不压成 499 JSON
      if (activeSignal?.aborted) throw error
      return jsonErrorResponse(error)
    }
  }
}

// auto：判定 + 逐跳回落
function createAutoFetch({ getBridge, directFetch, shouldUseDirect, hooks, log }) { ... }
```

要点（逐条对应审方修正）：

1. **abort 语义**：`createAutoFetch` 捕获异常时同样先判 `if (activeSignal?.aborted) throw error`，取消既不回落也不包 499 JSON。判定只看**调用方 signal**，不看裸 `AbortError`（内部 controller 的 abort 不算取消）。
2. **`getBridge` 始终是函数**，每次调用时解析当前有效桥（D1）。
3. **402 分支顺序**：先 `response.body?.cancel?.()` → 立刻写 5 min 基础冷却 → 立刻回落直连；计费探测放后台（D4，见 §3.5）。
4. **回落复用同一份已物化 body**（`ArrayBuffer`），不重新 `clone()`。
5. **`duplex` 只对真正的 `ReadableStream` 补**；已物化成 `ArrayBuffer`/`Uint8Array` 的 body 不需要 `duplex: 'half'`。
6. 非 `/chat/completions` 路径一律直通 `directFetch`（与现状一致）。

### 3.4 请求体物化（修正 D5）

```
传入 Request 且带 content-length 时：
  length > 32 MiB  → 不读、不 clone，原样把 request 交给 ACP（零拷贝）
  length <= 32 MiB → request.clone().arrayBuffer() 物化一次，之后 ACP / 直连复用

传入 init.body 是 ReadableStream（无 content-length）：
  先 body.tee()：
    branchA 用于物化与 ACP
    branchB 保留未消费分支 —— 一旦物化超 32 MiB，回落直连可用 branchB
  物化超限 → 取消 branchA reader，记一次 debug，走 ACP（不截断、不丢内容）

传入 string / Uint8Array / ArrayBuffer：
  byteLength > 32 MiB → 不物化，走 ACP（本就已在内存里，无需二次拷贝）
```

超限时**绝不静默截断**（与 v0.1.4 的 `REPLAY_OVERFLOW` 策略一致）：要么原样交 ACP，要么直连，不抛 413。

### 3.5 计费与失败语义（对外承诺）

| 场景 | 实际扣费 | 客户端看到 |
| --- | --- | --- |
| $300 有余 | $300 Monthly Vibe | 200 + `x-magpie-engine: acp` |
| $300 用尽（无 PAYG）、$30 有余 | $30 API credits | 200 + `x-magpie-engine: direct` |
| $300 与 $30 都用尽 | 无 | 402 `API budget exhausted` |
| 未装 `vibe-acp` | $30 | 200 + warn 日志 |
| 纯 API key（surface key） | $30 | 200 |
| codestral / ministral / pixtral | $30 | 200 |
| 429 | 无 | 429 原样（**不回落**，避免双池同时被限流） |
| 客户端取消 | 视已发生部分 | 原样抛（客户端侧 499） |

**402 冷却的两段式**：

1. 命中 402 → 立即写 `acpQuotaBlockedUntil = now + 5min`（`acpFallbackCooldownMs`）→ 立刻回落直连。**当次请求不增加任何延迟**。
2. 后台 fire-and-forget（`fetchBilling`，8s 超时，按 key 去重、每 key 每 60s 最多一次）：
   - `vibe_budget` 已耗尽且无 PAYG → 冷却延长到 `min(reset_at, now + 6h)`；
   - `vibe_budget` 未耗尽 → `acpQuotaBlockedUntil.delete(key)`（提前解锁）。

**401（key 失效）**：不设冷却，但必须同步 `keyTypes.delete(key)` + `evictBridge(key)`（与 v0.1.7 的 `keyInfoOf` / `auth.usage` 处理一致），避免带着失效桥进入直连或下次重用。

### 3.6 `auth.usage` 联动（同批必做）

auto 模式下卡片仍按 `poolForKeyType(keyType)` 计数就会骗人：

```js
const counting = engine === 'auto'
  ? selectAutoCountingPool(billing, info, { acpAvailable: isAcpUsableNow() })
  : poolForKeyType(info.keyType)
return usageFromBilling(billing, info, { counting })
```

另外：

- 回落到直连期间，卡片主池切到 `Platform API credits`（另一池 `aside: true` 自动处理）。
- 402 时把 `detail` 写进 `error`，用户直接看到 `API budget exhausted`。
- `vibe_budget` 未耗尽时清 402 冷却。

### 3.7 `auth.cli.install()` 成功后清零冷却（修正 ④-c）

`index.mjs:615` 的 `probeCliInstalled()` 通过后，必须立即：

```js
acpUnavailableUntil = 0                 // 清 60s 不可用冷却
acpBinaryProbe = null                   // 清 isVibeAcpAvailable 的 60s TTL 缓存
await probeCliInstalled()               // 已有：二次确认
```

否则用户刚在面板装好 CLI，auto 在前 60s 内仍判定不可用、继续走 $30。

### 3.8 观测性

- 回落必记 `warn`：`engine auto: vibe-acp unavailable (<code>); using Platform API credits`。
- 决策只记 `debug`；状态翻转（可用↔不可用、冷却开始/结束）记 `info`。
- 响应头加 `x-magpie-engine: acp|direct`（SDK 忽略，排障时一眼看出扣哪个池）。

### 3.9 相对参考实现的 6 处加固

1. `getBridge` 动态取桥（D1）。
2. abort 原样重抛，不压 499 JSON（D2）。
3. keyType 非阻塞预热 + 首次 AUTH 分类（D3）。
4. 402 两段式冷却 + 后台探计费（D4）。
5. body 物化 `content-length` 预检 + `tee()` 防半读（D5）。
6. 429 永不回落（参考实现已正确，但要用单测锁死）。

---

## 4. 其余优化项

### P0

**4.1 402 明细**（`src/billing.mjs`）

- `readBillingErrorDetail(response)`：读 body 的 `detail`/`message`/`error`，截断 200 字符。
- `fetchBilling` 返回 `subscriptionDetail` / `budgetDetail`（注意：现有 `:90` 在非 ok 时直接 `body.cancel()`，需改为先读文本再取消）。
- `usageFromBilling` 在 402 时输出 `Mistral subscription inactive (402): <detail>`。
- 风险：低。

**4.2 CLI 探测合并**（`src/acp/config.mjs`）

- 新增 `isExecutableFile` / `findExecutableInPath(cmd, { env, platform })`（PATH + `PATHEXT`，win32 兼容 `PATH`/`Path`）。
- `resolveVibeAcp` 顺序：`options.vibeAcpPath` → `VIBE_ACP_CMD` → **正缓存（`existsSync` 校验）** → `findExecutableInPath` → `where.exe` → `~/.local/bin/vibe-acp(.exe)` → POSIX `/opt/homebrew/bin`、`/usr/local/bin`。
- **保留现有签名** `{ platform, probe, exists }`，新增 `env`/`home` 为可选，不破坏 `test/acp.test.mjs` 现有注入。
- 新增 `isVibeAcpAvailable(explicit, opts)` 供 auto 用（插件侧 60s TTL）。
- **不引入负缓存**（否则 `auth.cli.install()` 装完立刻探测会读到旧的裸命令名）。

**4.3 缺 CLI 的错误码：保持不变（修正 ②）**

- `src/acp/runtime.mjs:763-766` **维持** `CLI_NOT_FOUND` / `500`，文案继续指 `options.vibeAcpPath`。`test/acp.test.mjs:783-809` 的断言**一行不改**。
- 理由：没装 CLI 是确定性环境缺失，不是可重试的临时不可用。纯 `engine: "acp"` 或 `disable_acp_fallback: true` 时返回 503 会诱导路由组反复重试（`docs/plan-v0.1.6.md:291` 当初刻意拍板 500 就是这个原因）。
- auto 的回落判定**同时识别** `CLI_NOT_FOUND` / `ACP_UNAVAILABLE` / `ENOENT` / `EACCES` 四个码（双保险，不依赖单一码）。
- `_internal` 不导出新错误码，不改 `mapError`（`:325,332`）。

### P1

**4.4 控制面 UA 加固（红线例外，仅限 `console.mistral.ai`，修正 ⑤）**

- `sign-in` / `poll` / `exchange` / `whoami` 四个控制面请求：`user-agent` 缺省填 `mistral-client-python/Mistral-Vibe/<version>`。
- **优先级**：`options.userAgent` 显式配置优先；未配置才用官方 UA。不替用户做决定。
- `keepalive: false`（对 `fetch` 有效）。
- **不发 `connection: close`**：`connection` 属 forbidden header name，undici 下会被忽略或抛错，跨 Node 20/22/24 不一致。参考实现这一条是死代码，不移植。
- `sanitizeHeaders` 的 `ALLOWED_CLIENT_HEADERS` 白名单**不动**，`test/core.test.mjs` 的断言不变。
- **聊天请求（`api.mistral.ai/v1/chat/completions`）一律不动** —— 不伪造指纹的红线不变。
- README 明确写「仅控制面」。

**4.5 `isAcpKeyExhausted` 分类器 + 401 联动（修正 ④-b）**

- 从 `dsh-mistral-pool` 摘正则，把 `AUTH_OR_QUOTA` 细分为：
  - `401 / invalid api key / unauthorized` → `AUTH_INVALID`（不冷却）
  - `402 / insufficient / quota / credit / billing` → `QUOTA`（冷却）
- 401 分支必须同步 `keyTypes.delete(key)` + `evictBridge(key)`，与 v0.1.7 一致。

**4.6 auto 下的 UI 选项**

- `auth.cli` 暴露条件从 `engine === 'acp'` 放宽为 `engine !== 'direct'`（`index.mjs:557`）。
- `acp_debug` 同理。
- `auth.options` 新增布尔开关 `disable_acp_fallback`（默认 false，符合宿主 `/^[a-z0-9_-]{1,40}$/` 校验；**不能用大写或驼峰**）。

### P2（本次不做）

**4.7 图片预算** → 留 v0.1.11 / v0.2.0。v0.1.10 专注把 auto + 402 明细 + PATH 探测 + 控制面 UA 做透，不把新特性与图片卸载逻辑搅在一起。

---

## 5. 明确不采纳

| 项 | 理由 |
| --- | --- |
| `hooks.dispose()` | 宿主 `host-223444becd7e.js` 中 `dispose` 命中数 **0**，永不调用 |
| 聊天请求伪造 UA / 指纹 | 硬红线：本插件卖点是「诚实直连」 |
| `connection: close` | forbidden header，undici 下无效，跨版本不一致 |
| 把缺 CLI 改成 503 `ACP_UNAVAILABLE` | 会破坏 v0.1.6 的防重试决策与既有单测 |
| `createAcpFetch` 改回静态 `bridge` | 会回退 v0.1.8 的生命周期修复 |
| abort 压成 499 JSON | 会回退 v0.1.6 契约 |
| `.github/workflows/sync-upstream.yml` | 我们是上游，不适用 |
| 多账号 key rotation | Magpie 原生多账号 + `maxBridges` LRU 已够 |
| Anthropic 入站端点 | 宿主协议不匹配 |
| `npm publish` | 维持 GitHub-only 分发 |

---

## 6. 文件级改动清单

| 文件 | 改动 | 关键锚点 |
| --- | --- | --- |
| `index.mjs` | `resolveEngine` 三档；`modelFromBody`；`sendViaAcp` 抽取；`createAutoFetch`；命名第三分支；`loader()` 接 auto；`auth.usage` 接 `selectAutoCountingPool`；402 两段式 + 后台探计费；`auth.cli`/`authOptions` 放宽；`install()` 后清冷却；`x-magpie-engine` 响应头；控制面 UA 缺省 | `:339`、`:54`、`:282-332`、`:546-566`、`:557`、`:627-635`、`:782-805`、`:807-826`、`:615` |
| `src/billing.mjs` | `readBillingErrorDetail`、`isPoolExhausted`、`hasRemainingQuota`、`selectAutoCountingPool`、`usageFromBilling(billing, info, { counting })`、402 明细 | `:77-111`、`:114-135` |
| `src/acp/config.mjs` | `isExecutableFile`、`findExecutableInPath`、`resolveVibeAcp` 扩展（保留正缓存与注入签名）、`isVibeAcpAvailable` | `:310-337` |
| `README.md` / `README.en.md` | engine 三档表、auto 计费矩阵、`disable_acp_fallback`、控制面 UA 说明、选项表补 `acpFallbackCooldownMs` | 选项表 |
| `docs/release-notes-v0.1.10.md` | 新增 | — |
| `package.json` / `package-lock.json` | `0.1.10`（两处） | `:3`、`:9` |
| `test/*.test.mjs` | 见 §7 | — |

**不动**：`src/acp/runtime.mjs`（除 `#open` 一行都不改）、`src/acp/jsonrpc.mjs`、`src/acp/mcp.mjs`、`src/transport.mjs`、`src/proxy.mjs`、`src/thinking.mjs`。

---

## 7. 单测矩阵（目标约 145 项）

| # | 用例 | 断言 | 文件 |
| --- | --- | --- | --- |
| 1 | `resolveEngine` 三档 + 未知值 | `acp`/`direct`/`auto` | `plugin.test.mjs` |
| 2 | auto + vibe-acp 可用 | 走 ACP，`x-magpie-engine: acp` | `plugin.test.mjs` |
| 3 | auto + ACP 返回 402 | 同请求回落直连，5 min 冷却写入 | `plugin.test.mjs` |
| 4 | auto + 冷却期内 | 直接直连，不起桥 | `plugin.test.mjs` |
| 5 | auto + `CLI_NOT_FOUND` / `ENOENT` / `ACP_UNAVAILABLE` | 三者都回落直连 + 60s 不可用 | `plugin.test.mjs` |
| 6 | auto + 客户端 abort | 原样抛出（**不回落、不包 499**） | `plugin.test.mjs` |
| 7 | **回归**：`createAcpFetch` 内部 `AbortError` 仍转 JSON | 现有 `:530` 用例继续绿 | `plugin.test.mjs` |
| 8 | auto + 429 | 原样抛错，**不回落** | `plugin.test.mjs` |
| 9 | auto + ACP 401 | 不冷却，且 `keyTypes`/`bridge` 被清 | `plugin.test.mjs` |
| 10 | auto + API key / api-surface model | 直接直连 | `plugin.test.mjs` |
| 11 | auto + 非 `/chat/completions` 路径 | 直通直连，不物化 body | `plugin.test.mjs` |
| 12 | body 超 32 MiB（有 content-length） | 不物化，原样交 ACP | `plugin.test.mjs` |
| 13 | body 超 32 MiB（无 content-length 的 stream） | `tee()` 后回落直连仍读到完整 body | `plugin.test.mjs` |
| 14 | `install()` 成功后冷却清零 | 下一次 auto 立刻试 ACP | `plugin.test.mjs` |
| 15 | `selectAutoCountingPool` 四种组合 | `vibe_budget` / `api_budget` | `billing.test.mjs` |
| 16 | 402 明细进 `error` | 含 `detail` 文本 | `billing.test.mjs` |
| 17 | `findExecutableInPath` win32 PATHEXT / posix | 命中 `.exe`/`.cmd`/无扩展 | `acp.test.mjs` |
| 18 | **回归**：缺 CLI → `CLI_NOT_FOUND` 500 | 现有 `:783` 断言不改 | `acp.test.mjs` |
| 19 | `isAcpKeyExhausted` 401 vs 402 分类 | 401 不冷却、402 冷却 | `acp.test.mjs` |
| 20 | 控制面 UA 只作用于 console 域、且用户配置优先 | chat 请求无 UA 注入 | `core.test.mjs` |

---

## 8. Commit 拆分与发版

1. `feat: add an auto engine that prefers vibe-acp and falls back to direct`
2. `feat: bill the pool auto mode actually spends and surface 402 details`
3. `feat: detect vibe-acp on PATH and expose isVibeAcpAvailable`
4. `fix: send the official control-plane user agent for sign-in and whoami`
5. `chore: release 0.1.10`

发布：`npm test` 全绿 → `npm pack --dry-run` 16 文件 → `git tag -a v0.1.10` → `git push origin main v0.1.10` → GitHub Release（正文取 `docs/release-notes-v0.1.10.md`）。**不做 npm publish。**

---

## 9. 风险与红线

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 默认档变更 | `engine` 缺省从 `direct` 变 `auto` | release notes 明确声明；`disable_acp_fallback` 可回退；每次回落 warn；需同步把 `test/plugin.test.mjs:96-110` 等默认引擎断言改为显式 `engine: 'direct'` |
| 静默花 $30 | $300 用尽后自动落 $30 | warn + 卡片主池切换 + 402 明细 + `x-magpie-engine` |
| 桥生命周期回退 | 照搬参考实现会退回 v0.1.8 的 500 | 强制 `getBridge`，用例 4/5 锁死 |
| abort 语义回退 | 压成 499 会破坏 v0.1.6 契约 | 用例 6/7 双向锁死 |
| 冷却过久 | 402 后冷却到 `reset_at` 可能整月不试 ACP | 上限 6h；PAYG 开启时不冷却；`auth.usage` 见到 vibe 未耗尽即解锁 |
| 12/1 红线 | `mistral-vibe-api`（direct，$30 已满）**不得进任何路由组** | 仅静态加载，发版说明重申 |

---

## 10. 拍板结论（已定）

| # | 决策 | 结论 | 理由 |
| --- | --- | --- | --- |
| 1 | `auto` 是否做默认 | **做默认** | 与「同时用满 $300 与 $30」目标一致；四件套（warn / 主池切换 / 402 明细 / 逃生阀）全部具备；12/1 账期重置起零配置即优先 $300 |
| 2 | `disable_acp_fallback` 默认值 | **false（允许回落）** | 默认 true 会让 auto 退化成 acp，失去存在意义；不想动 $30 的用户可在面板一键关闭 |
| 3 | 402 冷却到 `reset_at`（上限 6h） | **接受** | 两道解锁阀：6h 上限 + `auth.usage` 见 vibe 未耗尽即清；且后台探测不拖慢当次回落 |
| 4 | 图片预算 | **留 v0.1.11** | v0.1.10 专注 auto 主线，不与图片卸载逻辑混批 |

---

## 11. 审方修正的吸收对照

| 审方意见 | 本版落点 | 结论 |
| --- | --- | --- |
| ① `createAcpFetch` 伪代码把 abort 改回退成 499 | §3.3 伪代码改为 `if (activeSignal?.aborted) throw error`；§2.3 D2；§5 不采纳表；§7 用例 6/7 | 全盘采纳 |
| ② 缺 CLI 改 503 会破坏 v0.1.6 防重试 | §4.3 改为「维持 500 `CLI_NOT_FOUND`」；auto 回落识别 4 个码；§2.1 对照表标「保留我们的 500」 | 全盘采纳（原方案此处有误） |
| ③ 32 MiB 上限在 ReadableStream 上会半读无法回放 | §2.3 D5 + §3.4 改为 content-length 预检 + `tee()` 双分支；`duplex` 仅对流生效 | 全盘采纳 |
| ④-a 402 探测不能阻塞主请求 | §3.5 改为两段式：立即 5 min 冷却 + 立刻回落，后台 fire-and-forget | 全盘采纳 |
| ④-b ACP 401 要清缓存与旧桥 | §3.5 + §4.5：`keyTypes.delete` + `evictBridge` | 全盘采纳 |
| ④-c `install()` 成功后清冷却 | §3.7 新增 `acpUnavailableUntil = 0` + `acpBinaryProbe = null` | 全盘采纳 |
| ⑤ `options.userAgent` 优先、`connection: close` 是 forbidden header | §4.4 改为「用户配置优先」+ 完全去掉 `connection: close` | 全盘采纳 |
| ⑥ `options.acpCmd` 在本仓不存在 | §4.3 / §6 全部改用 `options.vibeAcpPath` + `vibeAcpArgs` | 已修正 |

