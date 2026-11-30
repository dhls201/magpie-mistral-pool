# Magpie Mistral Pool v0.1.12

本版是针对性热修复：`auto` 引擎会把一次**本地**的重放超限（413）误判成额度耗尽，
于是给 ACP 写 5 分钟冷却再回落直连，把诚实的 413 掩盖成上游 402
（`Mistral Vibe (Auto): API budget exhausted.`）。全部单元测试为本地 mock、零网络零配额。

## 根因：413 被文中的 “budget” 骗成了 quota

- 历史重放超过预算时，`src/acp/openai.mjs` 抛 `REPLAY_OVERFLOW`（413），文案是
  `The history transcript exceeds the 1048576-byte replay budget; refusing to send a silently truncated prompt`。
- `classifyAcpError()` 原来不认这个码，落到 `QUOTA_HINTS` 正则（含 `budget`）→ 判 `quota`。
- `createAutoFetch` 因此写 `acpFallbackCooldownMs`（默认 5 分钟）冷却并回落直连；
  而 `$30` Platform API 池在 12/1 前已满 → 上游 402，客户端只看到“额度用尽”。
- 同一窗口里连着触发时更明显：面板“测试模型”会在冷却期内把 9 个模型全部打到 `$30` 池，
  于是出现「9 个模型中有 9 个没有响应」的全红。
- 实测日志（`app.log`）可直接对照：`09:xx` 里 `engine: acp` 下同一条请求诚实地返回 413，
  `13:03` 起 `engine auto: vibe-acp cannot serve this request (… replay budget …); using Platform API credits`
  紧跟一条 `402 API budget exhausted`。

## 修复 1：先信状态码，再信措辞

- 新增 `ACP_PASSTHROUGH_CODES`：`REPLAY_OVERFLOW`、`CONTEXT_WINDOW`、`REFUSAL`、`BAD_REQUEST`、
  `RATE_LIMIT`、`TIMEOUT`、`EMPTY_RESPONSE`、`MAX_SESSIONS`、`ABORTED` 一律判 `other`——
  不冷却、不回落，把 413 / 429 / 400 原样还给调用方。
- 分类顺序改为：`AUTH_OR_QUOTA` 先看措辞（v0.1.11 的死 key 判定）→ 已知透传码 → `402`/`QUOTA` →
  `401`/`AUTH` → 不可用码 → **任何其它 4xx 直接 `other`** → 最后才用文案正则兜底。
- 效果：只有真正没有状态语义的兜底错误才会被措辞猜测，限流、窗口满、本地拒收都不再花 `$30`。

## 修复 2：重放预算 1 MiB → 4 MiB，且可配置

- 新增 `DEFAULT_MAX_REPLAY_BYTES = 4 * 1024 * 1024`，`buildReplayText()` 与 `toPromptBlocks()`
  共用同一阈值（历史文本 4 MiB、合计 4 MiB + 64 KiB 的余量）。
- 新增 `options.maxReplayBytes`（正数才生效），`AcpBridge` 构造时读取并透传到三个调用点。
- 更长的历史带来的真实窗口溢出仍由 `vibe-acp` 的 `-31004 CONTEXT_WINDOW` 兜底：
  该码会冷重建子进程并从压缩后的摘要重新起步，不会静默截断。

## 未包含

- 图片预算 / 图片卸载（把历史图片转占位以腾出上下文）留到 12/1 账期实测与 v0.2.0；
  宿主网关本身已经在做一层图片裁剪，插件侧再加会与它冲突。

## 测试

`npm test` 全绿：**158 / 158**（v0.1.11 为 155）。新增覆盖：

- `classifyAcpError`：`REPLAY_OVERFLOW` / `RATE_LIMIT` / `CONTEXT_WINDOW` / `REFUSAL`
  即使文案里有 `budget` / `billing` / `payment` 也判 `other`。
- `createAutoFetch`：ACP 抛 `REPLAY_OVERFLOW` 时返回 413、不写冷却、直连一次都不调用；
  `RATE_LIMIT` 且文案含 `quota` 时同样留在 ACP。
- 重放预算：默认 4 MiB 生效，`options.maxReplayBytes` 可调，原 1 MiB 用例显式传参后仍绿。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）
  不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已重置。
- 遇 413 时客户端应做压缩 / 精简历史后重试，本版不会再把它转成 `$30` 的 402。
- 升级后请重载插件宿主（或重启 Magpie）让新代码生效。
- 本版通过 GitHub 分发，不发布 npm 包。

