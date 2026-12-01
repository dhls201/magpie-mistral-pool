# v0.2.3 实施计划（决策已定稿，待 12/1 实测反馈收齐后施工）

> 状态：**决策已定稿，收集 12/1 实测反馈后施工，当前源码未改动**。
> 基线：`v0.2.2` / `2c52023`（除本文件外工作区干净；`npm test` 172/172，`npm pack --dry-run` 21 文件 / 81.0 kB，解包 255.5 kB）。
> 约束：不做 npm publish（GitHub 分发）；中文提交说明写在文档，commit message 用英文 `type:`；不伪造聊天 UA / 客户端指纹。

---

## 1. 范围与边界

本版只做三类事：**（a）已确认的小修**、**（b）12/1 实测反馈的 bug**、**（c）文档一致性**。

明确不做（避免复发已拍板的结论）：

- 不做 `engineTagInBody`（响应体塞引擎标记，属改 wire protocol，对 codebuddy / codex / opencode 有回归风险）。
- 不动图片预算（`maxImages` / `maxImageBytes` / `maxTotalBytes`，v0.2.0 已定稿）。
- 不回退 v0.1.2–v0.2.2 已关闭的修复：缓存前缀稳定、温热重放、`REPLAY_OVERFLOW`、`CONTEXT_WINDOW` 重建、per-turn usage 增量、compact 车道隔离、`getBridge` 动态取桥、abort 语义、`CLI_NOT_FOUND`/500、`classifyAcpError` 状态码优先、`IMAGE_BUDGET_EXCEEDED` 413、cmd 元字符转义（N6 属在此基础上的扩展，不是回退）。

---

## 2. 已确认待改项

### N1（P1）`logDebug` 缺省不安静 — `src/auto.mjs:210-222`

现状：

```js
const logDebug = (message) => {
  let enabled = true          // ← 未传 isDebug 时无条件打
  if (typeof isDebug === 'function') { ... enabled = isDebug() === true }
  if (enabled) log?.('debug', message)
}
```

生产路径始终经 `index.mjs:562` 传入 `isDebug`（`readBoolOption('acp_debug', options.debug)`，默认 `false`），所以**线上无影响**；但 `createAutoFetch` 是公共导出（`_internal.createAutoFetch`），将来若有调用方漏传就会无条件打日志，违背「默认安静」。

改法（采纳方案 A 并统一布尔口径）：

- 将 `enabled` 默认改为 `false`，同时与 `AcpBridge.#debugEnabled()`（`src/acp/runtime.mjs:120-130`）对齐支持布尔入参：`typeof isDebug === 'function' ? ... : isDebug === true`（**顺带修掉一个潜在 bug**：当前传入布尔 `isDebug: false` 时也进不去 `typeof === 'function'` 分支，`enabled` 仍为 `true` 照样打日志）。

验收：现有 `test/plugin.test.mjs:998-1013`（`() => true`→一条、`() => false`→空）保持通过；新增两条单测：「完全不传 `isDebug` 时 `log` 不被调用」与「显式传布尔 `isDebug: false` / `isDebug: true` 各自符合预期」。

风险：极低，纯防御。

### N2（P2）README 引擎判定口径收窄 — `README.md:19` / `README.en.md:19`

现状文案：「出现 `engine auto: ... using Platform API credits` 就是回落 **$30**，没有这行就是 `vibe-acp` 的 **$300**」。

问题：`src/auto.mjs:295-297` 对**非 `/chat/completions`** 的请求（模型列表、探测）直接走直连且**不打任何日志**；另外当用户显式配置 `engine: "direct"` / `"acp"` 时也不会出现 `engine auto:` 日志。

改法：把该结论明确限定为「**对使用 `auto` 引擎的 `/chat/completions` 对话请求而言**」，补一句「模型列表 / 探测等非对话请求不计费、不参与该判断」（同时说明该判据依赖 `app.log` 保留 `debug` 级，合并 N3 结论）。中英各改一处。

验收：文档 diff 即为验收；无代码改动。

### N3（P2，已拍板 A + 待补一条宿主实证）日志级别一致性 — `src/auto.mjs:231-234` vs `:310-313` vs `:350-354`

现状三种落点：

| 路径 | 级别 | 是否受 `acp_debug` 控制 |
| --- | --- | --- |
| `tagDirect(reason)`（缓冲超限、模型不在 Vibe surface、池已耗尽预判） | `debug` | 否 |
| `directAfterAcp(detail)`（ACP 402 / 不可用 / 额度） | `warn` | 否 |
| 新增 `served by vibe-acp` | `debug` | 是 |

事实核查：Magpie `data/settings.json` 未发现 log level 配置；今日 `app.log` 里 692 条 `served by vibe-acp` 均为 `debug`，说明宿主本身不设级别阈值，但这些 `debug` 均来自受 `acp_debug` 门控的代码路径，`tagDirect` 那条至今 **0 条样本**，因此「宿主是否会过滤**未门控**的 `debug` 日志」**尚未实证闭合**。

**施工前/中加一步实证**：关闭 `acp_debug` → 请求一次 API-surface 模型（触发 `skipFor` 返回 `api-surface-model` 走 `tagDirect` 的 `debug` 日志）→ 观察 `app.log` 是否出现 `using Platform API credits`。

**已拍板**：
- 若 `app.log` 正常出现（预期）：保持方案 A，代码与日志级别不动，只在 README 明注「该判据依赖 `app.log` 保留 `debug` 级」；
- 若被宿主静默过滤：立即切换为方案 C（将 `tagDirect` 路由回落判定提到 `info` 级）。

### N4（P2）历史计划文档统一归档 — `docs/plan-v0.2.0.md:3` / `docs/plan-v0.1.10.md:3`

现状：`docs/plan-v0.2.0.md:3`（`方案已自查并与代码核验对齐，源码尚未改动`）与 `docs/plan-v0.1.10.md:3`（`方案定稿，未改动任何源码`）仍带「未改动源码」状态，但对应版本均已发布。

改法：照 `docs/plan-v0.1.6.md:3` 的样式统一加一行归档横幅（已落地，行为以 `README.md` 为准）。纯文档。

### N5（P2，已拍板保留并加固状态边界）`src/auto.mjs:344-354` 的 Response 分支

事实：真实 `AcpBridge.fetch` 只抛 `AcpError`（`src/acp/runtime.mjs:145-159`），正常只返回 `200` `Response`；`:344-349` 的 `402 Response` 分支目前仅被 mock 用例走到。但若后续桥或 mock 返回非 `402` 的错误 HTTP 状态（如 `500`/`413` `Response` 而非抛错），现在 `:350-353` 会无条件执行 `onSuccess?.()` 与 `logDebug('engine auto: served by vibe-acp')`。

**已拍板**：保留 `402 Response` 防御分支并加注释标明 `defensive / mocks`，同时把 `onSuccess?.()` 与 `logDebug('engine auto: served by vibe-acp')` 收进明确的状态守卫下（避免 `undefined`、`4xx`/`5xx` 异常响应清掉冷却并误记成功日志，且兼容不含 `.ok` 的最小 mock `{ status: 200 }`）：

```js
const status = Number(response?.status)
if (response && status >= 200 && status < 400) {
  onSuccess?.()
  logDebug('engine auto: served by vibe-acp')
}
```

补 1 条非 402 的 `4xx/5xx` `Response`（例如 `status: 500`）mock 测试，完整断言：`onSuccess` 未调用、`logDebug` 未调用、返回的 `response.status === 500`、响应头 `x-magpie-engine` 仍为 `'acp'`。

> **已知限制（本期不强制修）**：该守卫只看响应头。若 ACP 返回 `200` 但 **SSE 流内报错**，仍会执行 `onSuccess` 并记 `served by vibe-acp`（header 阶段无法判定流内失败，现状亦然）。后续可在流结束回调里补「失败则回滚冷却 / 标记失败」。另：守卫 `status < 400` 含 3xx，`/chat/completions` 不会出现，实现时也可写成 `status === 200`（更贴切，可选）。

### N6（P1，已实证真 Bug）Windows `.cmd`/`.bat` 补全 `;` `,` `=` 分隔符转义 — `src/acp/config.mjs:446`

现状：`CMD_SYNTAX = /[\s"&|<>^()]/` 只覆盖空格、引号与重定向/管道符号。在真实 Windows `cmd.exe /d /s /c`（含 `windowsVerbatimArguments`）实测 `cmdShimArgv`：`one,two` / `one;two` / `one=two` 被劈成 `A=[one] B=[two]`，`--flag=val` 被劈成 `A=[--flag] B=[val]`——即 `;` `,` `=` 都被批处理当作参数分隔符（`vibeAcpArgs` 传 `--flag=val` 给 `.cmd` 包装器会直接失效）。

改法：`CMD_SYNTAX` 扩为 `/[\s"&|<>^();,=]/` 即可将含 `;` `,` `=` 的参数整段包进双引号；并在 `quoteCommandLine` 顺手补充 `text.length === 0 || CMD_SYNTAX.test(text)`，防止空串实参被拼接吞掉。同时在代码注释留明：若将来显式给 `cmd.exe` 传入 `/v:on`，`!VAR!` 延迟展开仍会生效（当前未传 `/v:on`，无现实风险）。

验收：
- 单测（跨三平台 CI）：直接扩充 `test/acp.test.mjs:1068` 的 `for (const meta of ['|', '<', '>', '^', '(', ')', ';', ',', '='])` 循环，并增补一条空串 `''` 断言（传 `{ platform: 'win32', comspec: 'cmd.exe' }`）；若追加真实 `cmd.exe` 子进程验证，用 `process.platform === 'win32'` 守卫；
- 文档同步：同步更新 `README.md:101, 257` 与 `README.en.md:103, 288-289`（在 `vibeAcpArgs` 说明及 `.cmd`/`.bat` 启动段落补明「含空格、`; , =` 等元字符的参数与空参数会整体加引号」）。

风险：极低；不影响默认 `.exe` 与 POSIX 路径。

---

## 3. 12/1 实测 Bug 收集区（施工前填满）

### 3.1 采集渠道

- 插件日志：`D:\Program Files\magpie\data\logs\app.log`
- 请求台账：`D:\Program Files\magpie\data\usage.jsonl`
- 面板：用量卡双池 + Provider 视图
- GitHub Issues：<https://github.com/zhuangzm/magpie-mistral-pool/issues>

### 3.2 一键取证命令（PowerShell）

```powershell
# 本插件最近的日志（含 auto 路由判定、ACP 报错、代理解析）
Select-String -Path 'D:\Program Files\magpie\data\logs\app.log' -Pattern 'mistral-vibe' |
  Select-Object -Last 80 | ForEach-Object { $_.Line }

# 仅看回落 / 警告 / 错误（过滤常规 served by vibe-acp）
Select-String -Path 'D:\Program Files\magpie\data\logs\app.log' -Pattern 'mistral-vibe|Mistral Vibe' |
  Where-Object { $_.Line -notmatch 'served by vibe-acp' } |
  Select-Object -Last 50 | ForEach-Object { $_.Line }

# 最近的 402 / 429 / 413 / 499
Select-String -Path 'D:\Program Files\magpie\data\usage.jsonl' -Pattern '"status":(402|429|413|499)' |
  Select-Object -Last 20 | ForEach-Object { $_.Line }

# 双池现状
node scripts/billing-probe.mjs snapshot
```

### 3.3 每条反馈的登记模板

```
- ID: B<序号>
- 时间: 2026-12-0X HH:mm（日志里的原始时间戳）
- 现象: 一句话（客户端报错原文 / 卡住 / 扣错池 / 缓存暴跌 …）
- 引擎: auto | acp | direct
- 请求特征: 模型、是否流式、是否带图片、上下文大小、是否压缩轮
- 关键日志: app.log / usage.jsonl 的相关行（脱敏后）
- 复现: 步骤或「偶发 N 次中 M 次」
- 期望: 应扣哪本账 / 应返回什么
- 优先级: P0 / P1 / P2
- 状态: 待判 / 已定位 / 修复中 / 已修复
```

### 3.4 优先级口径

- **P0（当天出补丁）**：402 误判导致扣错池、500/崩溃、前缀缓存命中率骤降、长会话中断或压缩死循环、子进程/端口泄漏。
- **P1（本版合并）**：计费或路由口径偏差、跨平台启动失败（`.cmd`/空格路径/ENOENT）、错误码不诚实（把本地 4xx 说成额度问题）、代理解析错误。
- **P2（可延后）**：文案、体验、日志可读性、文档。

### 3.5 待修列表（施工前逐条填）

| ID | 日期 | 现象 | 引擎 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| （待填） | | | | | | |

---

## 4. 发版门槛（Definition of Done）

1. `npm test` 全绿，用例数 ≥ 172 + 本版新增（以实际新增用例数为准，覆盖 N1 / N5 / N6，当前预计 `175`）。
2. `npm pack --dry-run` 只含运行所需文件（约 21 个），不含 `docs/`、`test/`、`fixtures/`、`scripts/`、实验 JSON。
3. CI 三平台（ubuntu / windows / macos）× node 20/22/24 **9/9 绿**。
4. 文档同步：`README.md`、`README.en.md`（同步涵盖 N2 口径收窄、N3 `debug` 依赖注记与 **N6 `.cmd`/`.bat` 参数加引号说明**）、`docs/release-notes-v0.2.3.md`、`docs/publish.md`（版本号/测试计数/打包体积/tag 范围）。
5. `package.json` 与 `package-lock.json`（`:3`、`:9`）版本号一致，均为 `0.2.3`。
6. tag `v0.2.3`（annotated）推送 + GitHub Release 正文取自 `docs/release-notes-v0.2.3.md`。
7. 真机验证一次：`magpie plugin update` 后安装副本为 `0.2.3`，并在 `app.log` 看到符合预期的路由判定。

---

## 5. 提交与发版顺序（建议）

1. `fix: keep the auto success log quiet unless acp_debug asks for it`（N1 + N5 的 `status < 400` 成功日志守卫）
2. `fix: quote cmd batch separators in quoteCommandLine`（N6：经 `cmdShimArgv` 暴露；`;,=` 与空串转义 + `test/acp.test.mjs:1068` 扩展 + README 同步）
3. `docs: scope the engine verdict to auto chat requests`（N2 + N3 的 README 注记；若 N3 实证发现宿主过滤 `debug`，改为独立 `fix:` 把 `tagDirect` 提至 `info`）
4. `docs: archive the 0.1.10 and 0.2.0 plans`（N4）
5. 每个新收集的 12/1 P0/P1 bug 一条独立 `fix:` 提交（便于 `git revert` 单点回退）
6. `chore: release 0.2.3`（版本号 + release notes + publish.md）

---

## 6. 决策结论（已拍板锁定）

1. **N1（已拍板）**：`logDebug` 缺省改为 `false`，且支持布尔与函数两种形态（与 `#debugEnabled()` 一致）。
2. **N3（已拍板，带实证闸门）**：先按方案 A（保持现有日志级别与 `acp_debug` 控制范围，README 明注判据依赖 `app.log` 保留 `debug` 级）；施工中按 N3「施工前/中加一步实证」验证，若宿主静默过滤未门控的 `debug`，则切换方案 C（`tagDirect` 路由回落判定提到 `info`）并拆独立 `fix:` 提交。
3. **版本节奏（已拍板）**：若实测出现 P0，立即单独抢先发 `0.2.3`（其余非阻断项顺延 `0.2.4`）；无 P0 则等收集齐反馈连同 N1–N6 一次合入 `0.2.3`。
4. **N5（已拍板）**：保留 `402 Response` 防御分支并注明 `defensive / mocks`，同时将 `onSuccess` 与 `logDebug('engine auto: served by vibe-acp')` 收到 `status < 400` 守卫内。
5. **N6（已实证 P1）**：`CMD_SYNTAX` 扩为 `;` `,` `=`，空串参数也加引号；同步 `README.md` / `README.en.md` 与 `test/acp.test.mjs:1068`。

