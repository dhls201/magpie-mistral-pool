# v0.2.6 实施计划

> 状态：**已施工（I-1…I-4 与 O-1 均已落地，`npm test` 249/249；I-5 维持 4，不改默认值）**。I-1 是 0.2.6 的发版门禁，已完成；I-2 的五个平台 SHA-256 已由本会话于 2026-12-03 经 GitHub Releases API 单次核对（另一位审阅者因 GitHub API 403 限流未能独立重复，故为单通道核对；见 §4 I-2）。
> 本文登记 v0.2.5 审查中确认可接受的两点语义/结构观察，并补入 2026-12-03 参考项目更新、社区 `mistral-vibe` 对比与 0.2.6 候选改进；不改变现有行为。
> 基线：`v0.2.5`（`d9507eb`）。约束：不做 npm publish；中文文档 + 英文 `type:` commit；不伪造聊天 UA；仓库禁真实密钥。

---

## 1. 观察项 O-1：`onSuccess` 的时机从“响应头到达”改为“流干净关闭”（已知语义变化）

**现状（v0.2.5，`src/auto.mjs` 的 `instrumentAcpStreaming`）**

- `auto` 的 ACP 成功回调（`onSuccess` / `served by vibe-acp` / `onRoute('acp')`）延迟到 SSE 流**干净关闭**后才触发；中途失败的 200 流不再清除 `acpQuotaBlockedUntil` 冷却，也不再记 `served`。

**评估**

- 语义更严格：没真正服务完就不算成功，方向正确，**保持现状**。
- 副作用：一次“响应头 200 但流中途断掉”的请求不会再清除之前的 402 冷却，因此 `quota` 冷却的恢复窗口可能略变长（仍受 `acpFallbackCooldownMs` 上限约束，且有后台计费探测兜底）。

**0.2.6 要做的（只补测试，不预设改代码）**

- 在长会话/不稳定网络下观察 `acpQuotaBlockedUntil` 的实际恢复时延是否明显变长；若出现“明明 Vibe 池还有额度却长时间不再尝试 ACP”，再评估是否引入“响应头到达即预清除、流失败再回填冷却”的折中。
- 若维持现状，则补一句 README/排障说明：`402` 冷却在“ACP 流成功读完”后才清除，短请求（非流式）即时清除。
- **现在就补三条回归测试**，锁定已发布行为：非流式 2xx 即时清除冷却；SSE 成功读完清除；SSE 中途失败不清除。它们不改变实现，只防止后续重构误改。

**验收**

- 新增/复用测试：非流式 2xx 即时清除冷却；SSE 成功读完清除；SSE 中途失败不清除。语义在文档中写明。

## 2. 观察项 O-2：`auto` 与 `runtime` 双层流带来多一层异步 hop（结构观察）

**现状**

- ACP 流式响应有两层 `ReadableStream`：`src/acp/runtime.mjs` 的 `#stream`（计数 + 归因）与 `src/auto.mjs` 的 `instrumentAcpStreaming`（成功判定延迟）。字节透传已验证完整，仅多一次异步 `pull` 跳转。

**评估**

- 当前可接受，**不在 0.2.6 强行合并**。
- 仅当压测/剖析显示这层 hop 对首字节或吞吐有可测影响时，才考虑合并为单层：让 `#stream` 直接承担“成功后上报”的职责（通过回调），去掉 `auto` 的包装层。

**合并时必须保持的契约（红线）**

- 调用方 `abort` 仍原样 reject（不吞成 JSON / 不记 `warn`）。
- 中途失败仍只记一条 `acp stream failed`，且不算 `served`。
- 字节/块计数 pass-through，不缓冲整条流。
- `x-magpie-engine` 头照旧设置。
- 既有 220 项测试与 SSE 成功/失败/取消三场景全部保持通过。

**验收**

- 若做合并：提供合并前后首字节/吞吐对比数据，证明不劣化；全量测试全绿。
- 若不做：保持现状，仅在本文记录为“已知可接受的技术债”。

---

## 3. 参考项目更新与社区 `mistral-vibe` 分析

### 3.1 本轮参考项目快照（2026-12-03）

| 项目 | 当前 HEAD | 与本计划的关系 |
| --- | --- | --- |
| `magpie-mistral-pool`（本仓库） | `52fd868` | 基线为 `v0.2.5`，工作区只允许出现本计划文档 |
| `magpie-community/plugins` | `fdeb3479` | 重点：`packages/mistral-vibe` 已到 **0.1.2**（商店截图中的 0.1.0 是旧版） |
| `dsh-plugin-bundle` | `e809291` | 最新提交修复 loopback HTTP/MCP 的畸形请求目标，直接适用于本插件 |
| `magpie-mistral-code` | `1836fbd` | 仍是上游同步/计费明细参考，本计划不新增改造 |
| `mistral-vibe` | `4f1f29be` | 官方 `v3.2.0`；用于核对 ACP 行为、目录缓存和计费字段 |
| `MistralVibe2API` | `ea543e6` | 继续作为直连/密钥路由参考，不改变本插件 ACP 主路径 |
| `pi-mistral-pool` | `cb01388` | 继续参考会话恢复、上下文整形和 runner 回收思路 |

> 结论：**不整仓 merge 社区插件**。社区版是 Anthropic Messages 协议 + 每对话独立子进程；本插件是 OpenAI Chat Completions + 池化 ACP，两者协议和生命周期不同。只吸收与本插件目标一致的实现思路。

### 3.2 社区插件 `packages/mistral-vibe` 的事实

当前包身份：`@magpie-community/opencode-mistral-vibe-auth`，版本 `0.1.2`，同时提供 OpenCode 插件和 Magpie provider；`magpie.maxConcurrency: 8`，`engines.magpie >= 0.1.4246`（2026-12-03 已直接核对社区 `package.json` 0.1.2）。

关键实现：

1. **协议不同**：它服务 Anthropic Messages（`BASE_URL="vibe://local"`、`npm:@ai-sdk/anthropic`、`/messages` 和 `/count_tokens`）；本插件服务 OpenAI Chat Completions。它的 `thinking`、`tool_use`、`tool_result` 是原生 Anthropic 形态，不能直接搬到本插件。
2. **自动安装 `vibe-acp`**：`install.mjs` 从 Mistral 的 GitHub Releases 下载 `vibe-acp-<os>-<arch>`，钉死 `VIBE_VERSION="3.2.0"` 和每个平台的 SHA-256；用系统 `tar` 解到 staging，校验通过后再原子 rename 到插件自己的目录。`auth.cli.install()` 在没有本地 CLI 时触发；已有 `uv tool install mistral-vibe` 的副本优先使用。
3. **独立 `VIBE_HOME`**：Windows 放在 `%LOCALAPPDATA%\magpie-mistral-vibe`，其他平台放在 `XDG_DATA_HOME/magpie-mistral-vibe`；不读写用户 `~/.vibe` 和系统钥匙串。查找顺序为 `VIBE_ACP_PATH` → PATH（含 `~/.local/bin`）→ 插件自装副本。
4. **模型目录读 Vibe 自己的缓存**：`index.mjs` 读取 `VIBE_HOME/model_catalog_cache.json`（`stored_at_timestamp` + `payload.models`，30 天 TTL），按 `requires`、`provider`、`function_calling` 过滤；目录优先于会话 `models.json`，最后才是两个内置模型。0.1.2 还处理了“目录下载完成后没有 `config_option_update`”的窗口，并在模型被拒绝时最多等 15 秒再重试一次。
5. **登录 URL 同源校验**：`signin.mjs` 的 `under()` 校验 `sign_in_url` 与 `poll_url` 必须在 `console.mistral.ai` 同源且位于预期路径下，防止控制面返回的 URL 把用户带到外部域。
6. **隐私取向**：关闭 Vibe 遥测、标题生成和会话记录；本插件从 v0.1.2 起为稳定前缀缓存启用了 `session_logging` 和持久 `sessionsDir`，这是有意的取舍，不在 0.2.6 改成社区版的“完全不落盘”。
7. **进程模型不同**：社区版每个对话一个 `vibe-acp`（`maxProcs` 默认 8、空闲 10 分钟回收、工具等待 30 分钟）；本插件按 API key 建桥、桥内多会话池化，已有 `maxSessions=8`、`parkedTtlMs`、`parkedEvictAfterMs` 和孤儿 turn 回收。不能因为社区版参数不同就重写本插件池。

### 3.3 与本插件的对比结论

| 维度 | 社区版 | 本插件 | 0.2.6 取舍 |
| --- | --- | --- | --- |
| 协议 | Anthropic Messages | OpenAI Chat Completions | **不采纳**，改协议是破坏性变更 |
| CLI 安装 | 钉版本下载 + SHA-256 | `auth.cli` 只探测，安装走 `uv` | **采纳安装器思路**，保留 `uv` 作为回退 |
| 模型目录 | 读 `model_catalog_cache.json` | 实时 `/model-catalog` + `/models` + 静态兜底 | **只做缓存兜底**，实时目录仍优先 |
| 登录校验 | `under()` 同源/路径校验 | 目前只校验字段存在 | **采纳**，属于低风险安全加固 |
| 用量卡 | 按 key 类型展示单池 | 双池同时展示 | **保留双池**，不改成单池 |
| 会话记录 | 默认关闭 | 为前缀缓存保留 | **保留现状**，文档说明取舍 |
| 并发 | 每对话子进程，8 并发 | 桥内池化，默认 8 会话 | 保留池化；评估 `maxConcurrency` 是否对齐 8 |

---

## 4. 建议纳入 0.2.6 的改进项

### I-1（P0）加固 loopback MCP 的畸形请求目标

**发布门禁**：这是本机任意进程都能触发的宿主进程崩溃，**必须在 0.2.6 发版前完成**；不能用“后续再修”处理。

**来源**：`dsh-plugin-bundle` 最新提交 `e809291`。该提交修复了畸形请求目标导致 `new URL()` 抛错、异步 handler 未捕获 rejection 或宿主异常退出的问题。

**实测结论（2026-12-03，Node 24.12，每个变体在独立子进程中发送；已用本仓库 `McpBridge` 复现）**：

| 请求形式 | 结果 |
| --- | --- |
| `GET //[ HTTP/1.1` **带 `Host` 头**（标准写法） | **进入 handler，`new URL` 抛错，进程 exit 1** |
| 同上但**不带 `Host` 头**，或请求行只用 `\n` 行尾 | 400，被 Node HTTP 解析器拒绝，没有进入 handler |
| ` GET //[ HTTP/1.1`（请求行带前导空格） | 400，同样被解析器拒绝 |
| `GET  //[ HTTP/1.1`（方法后两个空格） | **进入 handler，`new URL` 抛错，进程 exit 1** |
| `GET //%5B HTTP/1.1` | **同上，进程 exit 1** |
| 普通 `fetch('http://127.0.0.1:<port>//%5B')` | **同上，进程 exit 1** |

- 之前把标准写法记成 400，是因为复现脚本**漏了 `Host` 头**（或只用了 `\n` 行尾）；补上 `Host` 后标准 `GET //[` 同样会进入 handler 并崩溃。带前导空格的 ` GET //[` 才是真正的解析器 400。
- 回归用例继续用 `//%5B`（普通 `fetch` 即可触发，不需要原始 socket）和 `GET  //[`（两个空格）；不要用缺 `Host`/LF-only 的 400 样例，它们证明不了修复有效。标准 `//[` 带 `Host` 也可以作为补充用例。
- 该路径在 Bearer 校验之前执行，因此**本机任意进程不需要 secret 就能打崩宿主进程**；未安装 `unhandledRejection` 处理器时进程以 exit code 1 退出。
- **Bun 补测（2026-12-03，临时安装 Bun 1.4.5，Windows x64，跑 `fixtures/mcp-probe-child.mjs`）**：修复后四个变体都不崩溃、后续带 Bearer 的 `tools/list` 都 200。差异是 `pct-5b-fetch` 在 Bun 下返回 **404**（Bun 的 fetch 客户端把 `//%5B` 规范化成合法路径，走到路径不匹配的 404），其余 `GET  //[`（两个空格）、`//%5B` raw、标准 `//[` + Host 都是 **400**。Node 与 Bun 都不再出现进程退出；回归矩阵里的“400”断言按 Node 写，Bun 下 `pct-5b-fetch` 断言应放宽为 400/404 二者皆可（或仅记录实测）。

**本插件对应位置**：

- `src/acp/mcp.mjs:81-82`：`createServer` 里 `void this.#handle(req, res)`，没有 `.catch(...)`。
- `src/acp/mcp.mjs:129`：`new URL(req.url ?? '/', 'http://127.0.0.1')` 在 try/catch 之外。
- `src/acp/mcp.mjs:37-44`：`writeJson` 没有检查 `headersSent`、`writableEnded`、`destroyed`。
- `src/acp/mcp.mjs:87-93`：listen 成功后没有持久的 `server.on('error')`。

**实施**：

1. 增加 `parseRequestUrl(rawUrl)`：捕获 `new URL` 异常并返回 `null`；无效目标返回 `400 bad request target`。
2. `createServer` 的异步处理统一 `.catch(...)`，记录日志并尽量返回 500；绝不让 rejection 冒到宿主。
3. `writeJson` 在写入前检查响应状态；已发送/已销毁时直接返回或 destroy，避免二次写。catch 分支也要判断 `res.headersSent`：SSE 头已发出时不能补写 400 JSON，直接 `res.destroy()`。
4. listen 成功后注册 `server.on('error')`，只记录并关闭受影响的桥，不让进程崩溃。
5. 增加 raw TCP 回归测试，使用**能进入 handler 的变体**：`GET  //[ HTTP/1.1`（两个空格）和 `//%5B`（后者用普通 `fetch` 即可）。每条用例在独立子进程中运行，断言三件事：请求得到 400、进程没有退出、随后一个带正确 Bearer 的 `tools/list` 仍成功。不要用缺 `Host`/LF-only 的 400 样例或带前导空格的 ` GET //[`（它们被解析器提前拒绝，证明不了修复有效）；标准 `//[` 带 `Host` 可作为补充用例。
6. 修复后先用 `//%5B` 重跑本节的复现步骤，确认 handler 不再抛错，再提交。

**验收**：畸形请求不产生 unhandled rejection、不杀死 MCP listener；正常 `tools/list`、`tools/call` 不受影响；Node 下的结果写入测试说明，Bun 下的结果写入本节。

### I-2（P1）没有 `vibe-acp` 时自动安装钉版本官方构建

**来源与核对**：社区插件 `packages/mistral-vibe/install.mjs`。这是它相对本插件最大的易用性优势：用户不必先安装 Python/uv，也不必知道 `uv tool install`。

- 该文件中的下载根是 `https://github.com/mistralai/mistral-vibe/releases/download/v3.2.0/`；资产名为 `vibe-acp-darwin-aarch64-3.2.0.tar.gz`、`vibe-acp-darwin-x86_64-3.2.0.tar.gz`、`vibe-acp-linux-aarch64-3.2.0.tar.gz`、`vibe-acp-linux-x86_64-3.2.0.tar.gz`、`vibe-acp-windows-x86_64-3.2.0.zip`。
- 2026-12-03 已用 GitHub Releases API 核对上述资产存在；Windows x64 实际下载 99,583,465 字节，SHA-256 为 `3DEBBD8BB287560F60CADEF656AEAB93D2B8BBFE60E1CF2F7A1569AAA04F0F00`，与社区插件写死的值一致。
- 其余四个平台的 SHA-256 已于 2026-12-03 通过 GitHub Releases API 的 `assets[].digest`（`sha256:...`）逐一核对，**五个平台全部一致**（本会话单次查询；随后 GitHub API 对该出口 IP 返回 403 限流，另一位审阅者未能独立重复）：
  - darwin-arm64 `3427003aa8d6a06c9a65b0d4e438187f0ac7aabe0d0eb5441fe78005d928eaf2`
  - darwin-x64 `0723dcde2562131381fcc9229b47f7e51948c0b275aa348d5928dea35b5e411b`
  - linux-arm64 `e3293694474efe4a69226f29c3237cd6646a50f1ee9b87a5a5989dce694d08a0`
  - linux-x64 `ce794df91ba1ec189369e85405500424965c356104e0ba20e6ac865196565777`
- 复核来源的边界：`digest` 是 GitHub 对 release 资产计算的校验值，不是 Mistral 的独立签名。它证明“下载内容与 GitHub 上发布的资产一致”，信任锚仍是 GitHub release；不要把它写成“官方签名验证”。施工时在代码注释里注明复核日期与来源。
- Windows 资产是 zip。社区版用系统自带的 `tar` 解包，依赖 Windows 10 之后才有的 bsdtar；本插件若采用同样做法，需要在 README 写明这一系统要求，或在解包失败时回退 `uv`。
- 资产体积约 98–150 MB。下载必须**流式写临时文件**，不要 `arrayBuffer()` 整体进内存；同时设置最大字节数（以资产声明大小 + 少量余量）和整体超时，失败/超限/取消都要删除半成品。

**实施边界**：

1. 新增 `src/acp/install.mjs`（或 `src/install.mjs`），导出 `assetFor()`、`installVibeAcp()`；默认钉 `3.2.0`，平台映射至少覆盖 `win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`。
   - 同时导出 `ownVibeAcpPath()`：插件自装副本的位置（建议 `~/.magpie-mistral-pool/vibe-acp/3.2.0/vibe-acp(.exe)`，Windows 可用 `%LOCALAPPDATA%`；与 `sessionsDir` 同根，便于卸载时一起清理）。**这是本项能否工作的关键**：安装完成后 `auth.cli.installed()`、`probeCliInstalled()`、`isVibeAcpAvailable()` 都必须能解析到它。
2. 每个资产必须内置 SHA-256；下载后先校验，校验失败**不落盘、不执行**，并返回可读错误。不得使用“下载失败就跳过校验”的降级。
3. 下载必须复用插件已解析的代理（`resolvedProxy`），不能依赖 Node 默认 `fetch` 自动读取环境变量；保留 `AbortSignal`，安装被取消时清理临时文件。建议整体超时 10 分钟（100–150 MB 资产 + 企业代理），并与调用方 `signal` 用 `combineSignal` 合并；超时/取消都删除半成品。
4. 解包到同目录 staging，确认 `vibe-acp`/`vibe-acp.exe` 存在并设置执行位后再替换。**替换要可回滚**：社区版的“先 `rmSync(final)` 再 rename”有一个旧版本已删、新版本尚未就位的窗口；本插件应先把旧目录 rename 成 backup，再把 staging rename 到 final，成功后删 backup，失败则回滚 backup。不要照搬社区版的删除顺序。
5. `auth.cli.install()` 顺序改为：已有 CLI 直接返回；否则尝试钉版本下载；下载器不可用、网络失败、404 或平台无资产时，回退现有 `uv tool install --python 3.14 mistral-vibe`；两者都失败才报错并给出 manual 命令。**SHA-256 校验失败是例外：不得回退 `uv`**，直接报错（附期望/实际哈希），临时文件仍按第 2 条删除；因为校验失败说明内容不是预期的官方资产，回退只会在更弱的供应链上继续。
6. **把插件自装副本接进解析链（阻断项）**：`resolveVibeAcp()` 的顺序改为 `options.vibeAcpPath` → `VIBE_ACP_CMD` → PATH → 现有 `~/.local/bin`/homebrew/`/usr/local/bin` 候选（用户自己 `uv tool install` 的副本）→ **插件自装副本（最后兜底）** → 裸命令名；`isVibeAcpAvailable()` 和 `probeCliInstalled()` 自动继承。自装副本必须排在所有用户已有候选之后，否则用户自己的副本会被插件副本覆盖（社区版 `findVibeAcp` 也是把 own 放最后）。若不改这里，安装成功后 `probeAcp()` 仍会 spawn 裸 `vibe-acp` 并失败，`install()` 会抛 “still not detected after install”，整个功能不可用。
7. 安装成功后除了清零 `acpUnavailableUntil`/`acpBinaryProbe`，还要让 `resolvedAcpCache` 重新解析（它只缓存成功路径，路径不存在会自动重查，施工时补一条断言确认）。
   - 现有 `probeCliInstalled()` 的 `vibe-acp --version` 超时是 5 秒（`src/acp/pool.mjs:135`）。刚解包的 100 MB 级二进制冷启动可能超过 5 秒，安装后会误报 “still not detected”。安装完成后的这次探测要放宽到 20 秒或重试一次；普通 `auth.cli.installed()` 探测仍可保留 5 秒。
8. 测试注入：下载根地址要可注入（例如 `options.vibeAcpInstallBase` 或 `VIBE_BRIDGE_INSTALL_BASE`，仅供测试/镜像），否则“本地 HTTP 测试服务器”无法让下载器命中。生产默认仍必须是固定的 GitHub Releases URL。
9. README 中英文补“登录时自动安装、已装 uv 版本优先、失败可手动安装”，写明固定版本、校验策略、首次登录会下载约 100–150 MB、Windows 需要系统 `tar`（Windows 10+）。

**验收**：

- 本地 HTTP 测试服务器提供伪造归档：正确 SHA-256 安装成功；错误 SHA-256 不产生可执行文件。
- 代理注入测试证明下载走 `resolvedProxy`，不是直连。
- `signal` 取消时安装退出且 staging 被清理。
- 已有 PATH/`vibeAcpPath` 时安装器不下载。
- 不支持平台/无资产时回退 `uv`，错误信息包含 manual 命令。
- 没有内置哈希的平台不会发起下载，直接回退 `uv`。
- 安装完成后 `auth.cli.installed()` 为 true、`isVibeAcpAvailable()` 为 true，且 `probeCliInstalled()` 能启动自装副本。
- 替换过程中人为让 rename 失败时，旧版本仍可用（回滚成功）。
- 下载超过声明大小或超时会被中止，临时文件被删除。

### I-3（P1）登录 URL 同源与路径校验

**来源**：社区插件 `signin.mjs` 的 `under()`。本插件 `src/signin.mjs:startSignIn()` 目前只检查 `process_id`、`sign_in_url`、`poll_url` 是否存在，没有验证 URL 是否仍在 `console.mistral.ai` 的预期 origin/path 下。

**实施**：

1. 在 `src/signin.mjs` 增加 `under(url, base)`：校验协议、host、用户名/密码为空，并对 `.`、`..` 做路径规范化。校验口径与官方 CLI `vibe/setup/auth/http_browser_sign_in_gateway.py` 一致：`sign_in_url` 必须 `under(ctx.consoleBase)`，`poll_url` 必须 `under(ctx.consoleApi)`；默认 `consoleBase` 是 `https://console.mistral.ai`（origin），所以默认情况下任意控制台路径都允许，但自定义带路径的 `consoleBase` 也必须按路径收窄。`ctx.consoleApi` 已是 `.../api`，真实轮询路径是服务端返回的 `.../api/vibe/sign-in/...`，不要在代码里硬编码另一层 `/vibe/sign-in`。
   - **`consoleBase` 带 `/api` 的边界**：`core.mjs` 的 `consoleApiOf()` 明确支持 `consoleBase` 带 `/api`（注释 “whether or not the base had `/api`”）。如果 `sign_in_url` 直接对原始 `consoleBase` 做路径校验，`consoleBase = https://console.mistral.ai/api` 会把登录页（不在 `/api` 下）误拒。施工时 `sign_in_url` 的 base 取 `originOf(consoleBase)`（去掉 `/api`、`/api/v1`、`/v1`），`poll_url` 的 base 取 `consoleApiOf({ consoleBase })`；补一条 “consoleBase 带 /api 时合法 sign_in_url 仍通过” 的用例。
2. 校验失败直接抛出错误，不返回可点击 URL；文案使用实际 base 的 origin（例如 “Mistral sign-in pointed outside http://mock.local: it wasn't opened”），不要在多环境测试里硬写 `console.mistral.ai`。
3. `index.mjs` 的 `signInCtx` 当前只有 `consoleApi`，没有 `consoleBase`；施工时把已解析的 `consoleBase` 显式放入 `signInCtx`，不要在 `signin.mjs` 里重新猜默认值。
4. **现有测试数据必须同步修改**：`test/plugin.test.mjs:43` 的登录模拟返回 `sign_in_url: 'https://console.test/login?p=1'`，而该用例注入的 `consoleBase` 是 `http://mock.local`（第 90 行）。两者不同源，新校验会拒绝它，浏览器登录用例会失败。这是过时的测试数据，不是真实的登录页在别的源上（官方 CLI 的规则见上一条）。把模拟值改成与 `consoleBase` 同源（例如 `http://mock.local/login?p=1`），并同步修改第 297 行对该 URL 的断言。`poll_url: 'http://mock.local/api/vibe/sign-in/p1/poll'` 已经满足路径要求，不用改。
5. 保留 `options.consoleBase` 的测试注入能力；测试覆盖外部域、协议不符、`..` 穿越、带路径的 `consoleBase` 越界、`consoleBase` 带 `/api` 时合法登录、合法同源路径。
6. 不改变现有 PKCE、429 退避、exchange 和 `error_code 9004` 逻辑。

**验收**：恶意 `sign_in_url`/`poll_url` 不会进入宿主 UI；合法 URL 流程与现有测试一致。

### I-4（P2）把 Vibe 模型目录缓存作为“最后兜底”

**来源**：社区插件 0.1.2 的 `readCatalog()`。本插件已经有实时 `/model-catalog`、`/models` 和静态 `STATIC_VIBE_MODELS`，因此**不把缓存改为主来源**，只在实时目录失败且宿主没有可用缓存时补一层。

**实施**：

1. 在 `src/core.mjs` 增加只读解析器，读取 `options.sourceVibeHome` 下的 `model_catalog_cache.json`。**文件实际结构是“按账号的 map”**：`{ <accountId>: { stored_at_timestamp, payload: { models: [...] } } }`，不是单个 `{stored_at_timestamp, payload}` 对象。解析时必须遍历 `Object.values(entries)`、`stored_at_timestamp` 按**秒**比较（`now / 1000 - 30*24*3600`）、按时间降序、按 id 去重合并（与社区版 `readCatalog()` 一致）；只读单个对象会永远读不到真实缓存。
2. 过滤与映射：`requires != null` 丢弃、`provider` 非 `mistral` 丢弃、`capabilities.function_calling !== true` 丢弃；`label` → 名称、`max_context_length` → `limit.context`、`capabilities.vision` → `attachment`。**本插件模型记录没有模型级 `thinking` 档位字段**（思考档位由 `options.effort` 全局处理），`parameters.reasoning` 目前没有消费方；要么把它映射成 `capabilities.reasoning`（数组非空即 true），要么不读，别新增一个没人用的字段。复用 `toOpenCodeModel()`/`modelsFromCatalog()` 的既有形状，不要另写一套。
3. `sourceVibeHome` 只在 `index.mjs` 解析一次：`options.sourceVibeHome ?? sourceVibeHome()`；同时通过 `resolveBridgeOptions()` 的 `options` 传给 ACP runtime（`runtime.mjs:483` 已读 `this.options.sourceVibeHome`），并放进 `modelOptions()`，由 `loadModels` 读取 `options.sourceVibeHome`。`core.mjs` 不直接 import `acp/config.mjs`，避免默认值散成两份和循环依赖。
4. 调用顺序按“宿主有列表就不读 Vibe 缓存”定：无 key 时 `provider.models` 优先，没有才用静态表；有 key 时实时 `/model-catalog` → 实时 `/models` → Vibe 缓存 → `STATIC_VIBE_MODELS`。注意现状：有 key 时 `index.mjs` 本来就不看 `provider.models`（直接进 `loadModels`），所以“宿主已有列表”只约束无 key 分支；不要为了 I-4 改变有 key 时的实时优先行为。缓存不得覆盖实时成功结果。
5. 返回值继续走 `shapeModels()`/`withCliAliases()`；**缓存命中不是实时结果，必须 `markFallback` 标记**，与静态兜底语义一致。
6. 缓存文件不存在、半写入、JSON 损坏或 TTL 过期时静默回退，不影响启动；不要把文件内容写回宿主配置。半写入场景可保留“上一次成功读取的内存快照”（社区版 `lastCatalog` 的做法），但进程内首读失败直接回退静态表。
7. 增加测试：有效缓存（map 多账号）、过期缓存、半写入、过滤 `requires`/非 mistral provider/无 function calling、上下文/vision 映射、宿主已有列表时不读缓存。

**验收**：实时目录成功时缓存完全不参与；两个实时端点都失败时能列出缓存模型；损坏缓存不会让 `provider.models` 抛错。

### I-5（P2）评估 `magpie.maxConcurrency` 是否从 4 对齐到 8

社区版声明 `maxConcurrency: 8`，本插件 `package.json:45` 仍是 4，而运行时 `DEFAULT_MAX_SESSIONS` 已是 8。二者不一致可能让“4 个窗口 + 压缩第 5 槽”在宿主侧先被限流。0.2.6 先做一次宿主行为验证，再决定是否改为 8；实测必须分别记录主请求和压缩等旁路请求的排队情况，而不是只看总数。

建议的实测方法：开 4 个长会话并同时触发一次压缩，记录每个请求的开始/结束时间、`usage.jsonl` 的并发数、`app.log` 里是否出现队列等待或 `MAX_SESSIONS`；再用 8 个并发重复一次。如果宿主侧的 `maxConcurrency` 在网关层就排队/拒绝，日志会先于插件的 `MAX_SESSIONS` 出现；如果没出现，说明这个字段没有参与调度，改 8 的收益就需要重新评估。

若改，必须同时验证：

- 8 个并发首开不会绕过 `opening` 预占；
- 第 9 个请求仍按 `MAX_SESSIONS`/队列语义处理；
- 低配机器不会因 8 个子进程造成明显内存峰值。

> 这是候选改动，不在没有宿主实测数据时直接改默认值。

---

## 5. 明确不纳入 0.2.6 的项

1. **不改成 Anthropic Messages 协议**：本插件下游是 Magpie/OpenAI 兼容客户端，改协议会破坏现有 220 项契约和所有客户端配置。
2. **不照搬“每对话一个 `vibe-acp`”**：本插件的桥内池化已经解决多窗口复用、`maxSessions`、parked/orphan 回收；社区版进程模型不适合直接替换。
3. **不关闭 `session_logging`**：本插件用它稳定 `save_dir`、命中前缀缓存并支持温热重放；社区版的隐私优先是另一种产品取舍，保留现状并在文档中说明。
4. **不把双池改成单池**：双池透明展示是本插件卖点；社区版按 key 类型展示单池，不适用于本插件。
5. **不引入社区版的 `session/load`/每轮 `config_option_update` 作为 0.2.6 核心**：本插件当前用 TOML 配置模型/thinking，动态 `set_config_option` 会改变已稳定的会话状态机；先记录为后续评估项。
6. **不复制社区版的权限/工具中转实现**：本插件已有 MCP 工具桥、`relayAfterMs`、`magpie_await_result` 和权限策略；社区版的 `mode=ask` 只适合它的 Anthropic 流式模型。

---

## 6. 建议提交顺序

1. `fix(acp): harden the loopback MCP listener against malformed targets`（I-1，P0）
2. `fix(acp): resolve the plugin's own vibe-acp copy`（I-2 前置：自装路径接入 `resolveVibeAcp()`，单独可回退）
3. `feat(acp): install a pinned vibe-acp release when none is present`（I-2 下载器；与第 2 条分开，失败可只回退下载器）
4. `fix(signin): reject sign-in URLs outside the console origin`（I-3，P1）
5. `feat(core): fall back to Vibe's cached model catalog`（I-4，P2；若实测无收益可单独 revert）
6. `chore: document the 0.2.6 compatibility and release notes`（I-5 的实测结论、README 双语、发布说明）

每个提交都必须独立可回退；I-2 的下载器与 I-1 的 MCP 加固不得混在同一提交里。第 2 条（自装路径）单独先行，是因为没有它，第 3 条的安装器无法通过自身探测；两条都要能单独 revert。

---

## 7. 验收矩阵

当前基线：`v0.2.5`，`npm test` 220/220；`npm pack --dry-run` 21 文件 / 91.5 kB（解包 289.4 kB）。0.2.6 新增测试至少覆盖：

| 项 | 测试文件 | 关键断言 |
| --- | --- | --- |
| I-1 | 新 `test/mcp.test.mjs` | 用 `GET  //[`（两个空格）和 `//%5B`（普通 `fetch`）各打一次，每次在独立子进程中：返回 400、进程没有退出、随后的 `tools/list` 成功。标准 `//[` 带 `Host` 也可作为补充；缺 `Host`/LF-only 的 400 样例不能用 |
| I-2 | `test/acp-install.test.mjs` | SHA-256 正确/错误、代理、取消、staging 清理、下载超时/超限、已有 CLI 不下载、五平台哈希、安装后 `installed()`/`isVibeAcpAvailable()` 为 true、替换失败回滚、测试下载根注入 |
| I-3 | `test/signin.test.mjs` | 外部域、协议、`..`、`consoleBase` 带 `/api` 时合法登录、合法同源 URL；并确认 `test/plugin.test.mjs` 的浏览器登录用例在模拟 URL 改为同源后通过 |
| I-4 | `test/core.test.mjs` | 有效/过期/损坏缓存、map 多账号去重、过滤、上下文/vision 映射、实时优先、`markFallback` |
| I-5 | 宿主实测记录 | 4/8 并发下的队列、`MAX_SESSIONS`、内存峰值 |

目标：`npm test` 全绿且新增用例全部通过；不引入网络依赖、真实密钥或真实 GitHub 下载。安装器测试使用本地 HTTP 服务和临时归档。

发版前逐项确认：I-1 的回归用例在 Node 下通过，并已记录 Bun 下的结果；I-2 五个平台的哈希与 I-2 记录的 GitHub API `digest` 单次核对一致（若条件允许再补一次独立核对）；I-2 的自装路径已接入 `resolveVibeAcp()`；O-1 的三条回归测试已加入。

---

## 8. 自审记录

1. 社区插件 0.1.2 的模型目录缓存是“读 Vibe 自己的缓存”，本插件不能直接照搬为实时目录替代；因此 I-4 明确限定为最后兜底。
2. `dsh-plugin-bundle` 的 `e809291` 与本插件 `src/acp/mcp.mjs` 的代码形态高度相似，I-1 属于真实可复现的健壮性问题，不是纯风格建议。
3. 自动安装必须把 SHA-256 和代理放在同一层设计；只做“下载 + 解包”会在企业代理/受限网络下变成新的故障点。
4. 登录 URL 校验不改变现有 OAuth 成功路径，只增加拒绝分支，适合放在 0.2.6 的低风险安全批次。
5. `maxConcurrency` 4→8 先验证宿主行为，不在没有数据时改默认值；这与本插件此前“先测再改默认”的原则一致。
6. I-1 的回归样例已改为能进入 handler 的变体：`GET  //[`（两个空格）与 `//%5B`。**更正**：标准 `//[` 带 `Host` 也会进入 handler 并崩溃；之前记成 400 是因为复现脚本漏了 `Host` 头（或用了 LF-only 行尾）。带前导空格的 ` GET //[` 才是解析器 400。
7. I-2 五个平台的 SHA-256 已于 2026-12-03 通过 GitHub Releases API 的 `assets[].digest` 单次核对，与社区插件写死值一致；来源是 GitHub 对 release 资产的计算值，不是 Mistral 独立签名。随后同一 API 对该出口 IP 返回 403 限流，另一位审阅者未能独立重复，所以这是“两个独立来源一致、但只有一个通道实际查询”的状态；施工时若能在无网络限制环境再跑一次 API 核对更稳妥。代码注释要保留来源与日期。
8. I-2 的阻断点：只写下载器不够，插件自装副本必须进入 `resolveVibeAcp()` 的查找链，否则安装成功后 `probeCliInstalled()` 仍 spawn 裸 `vibe-acp` 并失败，`auth.cli.install()` 会抛 “still not detected after install”。
9. I-2 的替换不能照搬社区版“先删 final 再 rename”；必须先 rename 旧目录为 backup，失败可回滚。下载要流式写盘并设大小/超时上限（资产 98–150 MB）。
10. I-4 的缓存文件是“按账号的 map”，`stored_at_timestamp` 是秒；只读单个对象会永远读不到。本插件模型记录没有 thinking 档位字段，`parameters.reasoning` 要么映射成布尔 reasoning，要么不读。
11. I-3 的校验口径已对照官方 CLI 源码确认：`sign_in_url` 对 `ctx.consoleBase`（origin + path），`poll_url` 对 `ctx.consoleApi` 路径；本插件当前 `signInCtx` 还没有 `consoleBase`，施工时必须补入。现有浏览器登录用例的模拟 `sign_in_url` 与注入的 `consoleBase` 不同源，施工时必须同步修改测试数据。`consoleBase` 带 `/api` 时，`sign_in_url` 必须对 `originOf(consoleBase)` 校验，否则会误拒。
12. I-1 的 Bun 运行时已补测（临时 `npm install --prefix .tmp-bun bun@1.4.5`，Bun 1.4.5 / Windows x64）：四个变体都不崩溃、`tools/list` 均 200；`GET  //[`、`//%5B` raw、标准 `//[` + Host 为 400，`pct-5b-fetch` 为 404（Bun 的 fetch 规范化了目标）。Node 与 Bun 的差异只在该变体的状态码，不影响“进程存活、listener 继续服务”的结论。
