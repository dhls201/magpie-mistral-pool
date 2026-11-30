# v0.1.6 实施计划：全生命周期加固、控制面修复与 Magpie 宿主原生集成

> **历史文档（已归档）**：本计划已全部落地，实现见 `v0.1.6`–`v0.1.8` 发布说明（自 `docs/release-notes-v0.1.6.md` 起）。当前行为以根目录 [README.md](../README.md) 为准。  
> **基线版本**：`v0.1.5`（commit `edef12e`，`npm test` 92/92 通过）  
> **适用仓库**：`D:\workspaceAI\magpie-mistral-pool`（`@solary/magpie-mistral-pool`）

---

## 一、目标、范围与不重复边界

### 1.1 前序版本已关闭的问题（本版不重复改动）
- **`v0.1.2` (`3ff83fa`)**：`stableSessionsDir` + 确定性 `serverName` 修复 prefix cache 旋转（#1）；`buildChildEnv` 清理小写 `no_proxy`；测试环境代理隔离。
- **`v0.1.3` (`bba0526` / `a60275f`)**：客户端取消（499）与上游瞬时错误保持 `vibe-acp` 温热会话；`activePrompt` 收尾等待与 `conv.turn === turn` 并发保护。
- **`v0.1.4` (`040e185`)**：高上下文压缩改写识别并执行同子进程温热重放；超 1 MiB 重放显式返回 `413 REPLAY_OVERFLOW`。
- **`v0.1.5` (`edef12e`)**：`CONTEXT_WINDOW`（`-31004`）撕毁满载子进程触发重建；增量路径单条超 1 MiB 同样显式返回 `413 REPLAY_OVERFLOW` 而非静默截断。

### 1.2 v0.1.6 核心范围（推荐组合）
- **P0（紧急止血）— 修复 Codex + Magpie + ACP 无限压缩死循环**：修复 `Turn.onUpdate` / `result.usage` 把 `vibe-acp` 会话累计账单当成单次请求 `prompt_tokens` 的严重虚报（6 次工具调用假溢出 272k 触发压缩），以及 `#conversationKey` 未隔离 `compact` 无工具通道导致每次压缩连杀两次主 `vibe-acp` 子进程。
- **P0 — 核心逻辑 Bug 修复与完整生命周期闭环**：修复工具续跑 `await` 缺失导致的锁泄漏、`whoami` HTTP 失败缓存 10 分钟 Bug、流取消定时器悬挂、非流式 `park` 丢失 `usage`、Windows `.cmd` 启动与 `ENOENT` 错误映射、`noProxy` 覆写泄漏、`runnerDir` 退出/残留清理、`AcpBridge` 空转与 401 回收、`sessionsDir` 自动滚动保留策略。
- **P1 — Magpie 宿主原生能力深度集成**：`AbortSignal` 全链路透传、`auth.options` 原生开关与 `input.magpie.option` 热读取、`auth.cli` 检测/安装引导、`Symbol.for('magpie.fellBack')` 标记、`auth.methods[].labels` 中文化。
- **P2（轻量化）— 局部死代码清理**：仅清理明确无用字段与未生效参数误导，**暂不拆分 `src/acp/runtime.mjs` 1096 行结构**，以控制本次变更 diff 风险与可逆性。

### 1.3 红线与兼容性约束
- 不伪造 `User-Agent` 或客户端指纹；保持直连 `$30` API 池与 ACP `$300` Vibe 池边界。
- 保持对外导出接口（默认导出、`server`、`_internal`、`createAcpBridge`、`AcpBridge`、`AcpError`、`buildChildEnv`、`loadModels`、`fetchBilling`、`usageFromBilling`）与现有 92 条单元测试语义向后兼容。
- 宿主已验证约束（见 Magpie 插件宿主 `host-223444becd7e.js`）：
  - `auth.options[].key` 必须匹配 `/^[a-z0-9_-]{1,40}$/`（第 2426 行）——**禁止驼峰大写字符**，否则会被宿主静默丢弃。
  - `provider.models` 的回退标记 `next?.[Symbol.for("magpie.fellBack")] === true`（第 2346 行）应设为 `enumerable: false`，避免影响 `Object.entries` / `structuredClone` / `assert.deepEqual`。

---

## 二、逐模块详细改造设计

### 模块 A：ACP 运行时核心 Bug 与取消语义（`src/acp/runtime.mjs`）

#### A0. 紧急修复 `usage` 累计虚报与 `compact` 槽位撞车导致的压缩死循环（最高优先级 P0）

> **实测根因证据（2026-11-29 夜间 `usage.jsonl` + Codex `rollout` + `vibe-acp` 源码）**：  
> 1. `vibe-acp` 源码（`vibe/acp/agent.py:1810-1848`、`vibe/app_server/models.py:466-509`）的 `usage_update._meta`（`promptTokens` / `completionTokens` / `cachedTokens`）以及 `PromptResponse.usage`（`stats.token_usage`）上报的是**整条 `vibe-acp` 子进程生命周期的累计总消耗**，只有 `usage_update.used`（`stats.context_tokens`）才是当前上下文窗口实时大小。插件在 `runtime.mjs:170-179, 932, 941-946` 忽略了 `used` 且未做会话基线减法，导致同一会话每多走 1 次工具调用（`park`），`prompt_tokens` 就把前面所有轮次再加一遍（`37k → 115k → 157k → 200k → 245k → 292k`，实际 `up_bytes` 仅 141KB→178KB），第 6 步即撞破 Codex `magpie-desktop-models.json` 中 `group/mistral-vibe` 的 `auto_compact_token_limit = 272000` 触发强制压缩；同时也使 Magpie `usage.jsonl` 产生平方级重复记账。  
> 2. Codex 发 `kind=compact` 请求时携带相同的 `x-session-id`，但更换为压缩 `system` 且 `tools = []`。`#conversationKey`（`runtime.mjs:418-423`）未区分有/无工具通道，导致压缩请求因 `fingerprint` 变化直接 `#reset(conv)` 杀掉温热主 `vibe-acp` 子进程；压缩完恢复编码时又杀掉压缩子进程冷启新子进程，`v0.1.4` 的 `softRebuild` 实际无法触发，最终陷入每分钟压缩一次的 Step 1 死循环。

- **A0-1. 按 `Conversation` 核算单回合 `usage` 增量并参考 `update.used`**：
  1. 在 `Conversation` 增加会话基线（在 `#reset(conv)` 同步清零）：
     ```js
     this.reportedUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, steps: -1 }
     ```
  2. 在 `Turn.onUpdate(update)`（`runtime.mjs:170-179`）同步记录：
     - `update.used`（有效非负数字时写入 `this.contextTokens`）；
     - `update._meta` 累计快照（`promptTokens`、`completionTokens`、`cachedTokens` 及 `steps`）；
     - **关键**：当同一个 `Turn` 通过多次 `park` 返回给 Magpie/Codex 时，每次发出响应时只扣除之前已汇报过的部分，防止同一长 Turn 多段 `park` 重复记账。
  3. 封装 `takeTurnUsage(conv, turn, rawUsage)`（同时覆盖流式/非流式的 `park` 与 `done` 四处出口）：
     - 将 `rawUsage`（`park` 时取 `turn.usage`，`done` 时取 `event.result?.usage ?? turn.usage`）归一化为 `{ input, output, cached }`。
     - **累计 vs 非累计兼容判定**（保护既有 mock 测试如 `fixtures/fake-vibe-acp.mjs` 连续每轮返回固定 `100` 而不归零）：
       - 若出现非单调回落（`input < prev.input || output < prev.output || cached < prev.cached`），视为非累计实现：直接返回当次 `raw` 且重置/按该值更新基线；
       - 若累计单调递增（`input > prev.input` 或 `typeof turn.steps === 'number' && turn.steps > prev.steps && prev.steps >= 0`），则计算**本回合真实增量**：
         ```js
         delta = {
           inputTokens: input - prev.input,
           outputTokens: Math.max(0, output - prev.output),
           cachedReadTokens: Math.max(0, cached - prev.cached),
         }
         ```
         并将 `conv.reportedUsage` 推进到 `{ inputTokens: input, outputTokens: output, cachedReadTokens: cached, steps }`；
       - 若 `input === prev.input && output === prev.output` 且无递增 `steps` 信号（典型为 `fake-vibe-acp.mjs` 连续返回同一恒定 mock 值）：保留原值返回，不退化成 `0`。
     - 若 `park` 时 `_meta` 尚未到齐但已有 `turn.contextTokens > 0`，允许降级产出 `{ inputTokens: turn.contextTokens, outputTokens: 0 }`；`openai.mjs` 的 `usageOf()` 继续保证 `cached_tokens <= prompt_tokens`。
  4. **效果验证**：对于实测日志里的 `37k → 115k → 157k → 200k → 245k → 292k`，修正后每一跳输出均为真实增量（`~37k, ~78k, ~42k, ~42k, ~45k, ~47k`），既不触发假 `272k` 压缩，又使 Magpie `usage.jsonl` 总账严格守恒不重复记账。

- **A0-2. 隔离 `compact` / 无工具辅助请求的会话槽位（`runtime.mjs:418-423`）**：
  1. 修改 `#conversationKey(headers, system, messages, tools)`，在基于 `x-session-id` / `x-affinity` 时附加工具通道区分：
     ```js
     const session = headers.get('x-session-id') || headers.get('x-affinity')
     const lane = Array.isArray(tools) && tools.length > 0 ? 'tools' : 'plain'
     if (session) return `s:${session}:${lane}`
     ```
     （无 `session` header 时回退 `h:${hash}:${lane}`，同步避免无粘性会话撞车）。
  2. **兼容核对**：现有 `test/acp.test.mjs:66-106`（`ACP replays compacted history into the warm child without a restart`）三轮均保持 `tools: []`，依然命中同一个 `s:compact-1:plain`，`acp.stats.conversations === 1` 与 `acp.stats.live === 1` 不受任何影响；而在 Codex 主编码流程（`tools.length > 0` → `s:<id>:tools`）触发 `kind=compact`（`tools = []` → `s:<id>:plain`）时，压缩调用落在独立 `plain` 槽位完成，**不再破坏温热主 `vibe-acp` 子进程**，压缩结束后 Codex 回到 `s:<id>:tools` 时 `v0.1.4` 的 `softRebuild` 得以真正命中并保住前缀缓存。

#### A1. 修复工具续跑分支缺失 `await`（`src/acp/runtime.mjs:351-357`）
- **现状与风险**：第 356 行 `return this.#response(conv, conv.turn, request, { signal, release })` 缺少 `await`（对比第 407 行 `return await this.#response(...)`）。当多轮工具续跑（`awaitFirst = false`）在非流式 `#collect()` 中因超时或客户端 abort 抛错时，Promise 拒绝会直接穿过 `async #chat` 的 `try/catch`（第 408-415 行），导致第 795 行的 `release()` 被跳过——`this.activeRequests` 计数器永久残留、该会话互斥锁卡死直至 60s 超时，且 `#isFatal` / `#abandonTurn` 均未触发。
- **方案**：将第 356 行改为 `return await this.#response(conv, conv.turn, request, { signal, release })`。
- **需注意**：确认 `release()` 具备幂等保护（第 436-457 行已有 `released` 与 `counted` 双重布尔守卫），`#chat` `catch` 重复调用 `release()` 不会造成双减或异常。

#### A2. 修复非流式 `park` 丢失 `usage`（`src/acp/runtime.mjs:989`）
- **现状**：流式 `#chunks` 在 `event.kind === 'park'`（第 932 行）会输出 `usage: usageOf(turn.usage)`，而非流式 `#collect`（第 989 行）仅在 `done` 时赋值 `usage`，导致第 767/810 行的 `usageOf(collected.usage)` 恒为 `undefined`。
- **方案**：在 `#collect` 的 `park` 返回值补齐 `usage: turn.usage`：
  ```js
  return { text, reasoning, toolCalls, park: true, usage: turn.usage }
  ```

#### A3. 完善 `Queue` 关闭唤醒，消除流取消后的悬挂定时器（`src/acp/runtime.mjs:58-102, 202-208, 845-874`）
- **现状**：`Turn.abandon(reason)`（第 202-208 行）设置 `this.aborted = true` 并拒绝所有 `calls`，但未唤醒正挂在 `turn.events.wait(signal, timeoutMs)` 上的等待者（首包超时最长 720s，空闲超时最长 300s）。若下游取消 `ReadableStream`（触发 `cancel()`）而外部 `signal` 未同步触发 `abort`，`#chunks` 中的 `wait()` 定时器仍会挂至超时才执行 `finally`。
- **方案**：
  1. 为 `Queue` 增加 `this.closed = false` 与 `close()` 方法：`close()` 置 `this.closed = true`，调用并清空所有挂起的 `waiters`（传入 `false` 唤醒并清除各自 `timer`）。
  2. `Queue.wait()` 入口追加 `if (this.closed) return false`。
  3. `Turn.abandon(reason)` 追加 `this.events.close()`。
  4. `#nextEvent(turn, signal, timeoutMs)` 在 `!ready` 分支细化判断：`if (signal?.aborted || turn.aborted)` 抛出 `AcpError('Request aborted', 'ABORTED', 499)`，仅真实超时抛 `TIMEOUT`（504）。

#### A4. `#open()` 失败清理空会话壳 + Windows `.cmd`/`.bat` 启动 + `ENOENT` 精准报错（`src/acp/runtime.mjs:249-263, 337-342, 377-382, 518-548`）
- **空壳清理**：在 `#chat` 调 `#open` 失败或 `#reset` 后，若新建会话未能激活（`!conv.alive` 且无活跃 `turn`），从 `this.conversations` 清理该键（注意必须先确认当前持有者仍是本 `conv` 且在互斥锁保护之内，以免误删并发覆盖的新建会话）。
- **Windows `.cmd`/`.bat` 兼容**：对照仓库既有实践 `scripts/billing-probe.mjs:530-536`，在 `src/acp/runtime.mjs:519-524` 对 `spawn(binary, args, ...)` 增加：
  ```js
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)
  ```
  仅在 `isCmdShim` 时启用 `shell: true`，继续保留 `windowsHide: true`。
- **可执行文件错误映射与 `jsonrpc.mjs` 链路保护**：
  - **关键实现陷阱（代码复核新确认）**：`child.once('error', (error) => peer.close(error))`（`runtime.mjs:547`）触发后，`JsonRpcPeer.close(error)`（`src/acp/jsonrpc.mjs:114`）会构造全新的 `new AcpClosedError(\`${pending.method}: ${error.message}\`)`，**丢弃原 `error.code`（如 `ENOENT` / `EACCES`）与 `cause`**；单独在 `mapError(error)` 里查 `error?.code === 'ENOENT'` 会抓不到！
  - **方案**：
    1. 在 `#open()` 内记录 `let spawnError = null; child.once('error', (error) => { spawnError = error; peer.close(error) })`；
    2. 同时在 `src/acp/jsonrpc.mjs:16-21, 114` 让 `AcpClosedError` 可选保留 `this.cause = cause`（`new AcpClosedError(..., error)`）；
    3. 在 `#open()` 的 `catch` 中若 `spawnError?.code === 'ENOENT' || spawnError?.code === 'EACCES'`，明确抛出 `new AcpError(\`vibe-acp executable "${binary}" could not be started (${spawnError.code}). Install Mistral Vibe CLI (uv tool install --python 3.14 mistral-vibe) or configure options.vibeAcpPath.\`, 'CLI_NOT_FOUND', 500)`；
    4. `mapError(error)` 在 `runtime.mjs` 中将 `ENOENT` / `EACCES` / `CLI_NOT_FOUND` 统一归为 **HTTP `500` + `code: 'CLI_NOT_FOUND'`**（本机缺 CLI 属配置/环境错误，不返回可能诱发路由重试的 `503`），且不覆盖既有 `-32000`/`-31001`/`-31004`/`-31005`/`401`/`402`/`429`/`ACP_CLOSED`/`REPLAY_OVERFLOW` 映射。

#### A5. 内聚 `bridge.isBusy()` 与轻量化死代码清理（WP 3.2）
- 在 `AcpBridge` 上新增 `isBusy()` 方法，把 `index.mjs:409-413` 跨层读取 `bridge.conversations` 状态的逻辑收口到 `AcpBridge` 内部。
- 清理 `src/acp/runtime.mjs` 明确无用代码：
  - 第 47 行 `SOFT_REPLAY_NOTE` 多余前导空格；
  - 第 150 行未使用的 `Turn.nextCall = 0`；
  - 第 280 行未使用的 `AcpBridge.waiting = []`；
  - 第 877-884、902、937 行 `#chunks` 中无效的 `openText` / `openReasoning` / `closeBlocks()` 占位逻辑。

---

### 模块 B：完整生命周期与磁盘资源治理（`src/acp/runtime.mjs`、`src/acp/config.mjs`、`index.mjs`）

#### B1. 进程退出清理 `runnerDir` 与遗留孤立目录清扫（`src/acp/runtime.mjs:239-247, 487-492`）
- **现状**：`installExitHook()` 在 `process.once('exit', ...)` 时调用了 `killTree(conv.child, { force: true })`，但没有清理各会话创建的临时目录 `conv.runnerDir`（`mkdtempSync(join(tmpdir(), 'magpie-vibe-acp-'))`）。Magpie 插件宿主卸载/重启时通过 `process.exit(0)`（`host-223444becd7e.js:4072-4075`）退出，导致临时目录持续堆积。
- **方案**：
  1. 提取同步删除辅助 `removeRunnerDir(dir)`（`rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })`，外层 `try/catch` 兜底）。
  2. `installExitHook()` 杀树之后立即对 `conv.runnerDir` 调 `removeRunnerDir` 并清空引用（注意：Node `exit` 事件仅允许同步 I/O，顺序必须是先 `killTree(..., { force: true })` 释放文件句柄，再 `rmSync`）。
  3. 模块级增加一次性的后台清理函数 `scheduleOrphanRunnerCleanup()`（在首次 `#open` 后用 `setTimeout(..., 1000).unref()` 异步执行，绝不阻塞首请求）：扫描 `tmpdir()` 中前缀为 `magpie-vibe-acp-` 且未在当前进程 `live` 集合任何活跃 `conv.runnerDir` 内的目录，若 `mtimeMs` 距今超过 24 小时则异步删除。

#### B2. 持久化 `sessionsDir` 自动轮换 GC（`src/acp/config.mjs`、`src/acp/runtime.mjs:265-305, 1038-1049`）
- **现状**：`stableSessionsDir` 固定的 `<base>/<keyId16>/sessions` 目录至今无自动清理策略（已在 `docs/release-notes-v0.1.5.md:26-28` 注明）。
- **核心保护**：
  - **绝对不删除 `sessionsDir` 根目录本身**，也不删除当前最近创建的活跃会话文件，保证 prefix cache 的路径与当前会话热状态不受影响。
- **配置项**（支持设为 `0` 或 `Infinity` 禁用对应维度）：
  - `options.sessionRetentionDays`：默认 `30`（超过 N 天未修改的历史条目清理）。
  - `options.maxSavedSessions`：默认 `200`（按 `mtimeMs` 保留最新的 N 条记录）。
- **实现设计**（导出 `pruneSessionsDir(sessionsDir, { maxAgeMs, maxEntries, logger })` 于 `src/acp/config.mjs`）：
  1. 使用 `node:fs/promises` 的 `readdir(sessionsDir, { withFileTypes: true })` 列举直属条目（目录不存在时直接返回 `{ removed: 0 }`）。
  2. 对每个直属条目 `lstat` 取 `mtimeMs`（并发被删或单条读取失败时跳过），按 `mtimeMs` 降序排列。
  3. 删除判定：下标 `index >= maxEntries`（当 `maxEntries > 0`）或 `(maxAgeMs > 0 && now - mtimeMs > maxAgeMs)` 的条目，逐条 `try { await rm(join(sessionsDir, entry.name), { recursive: true, force: true }) } catch {}`。**Windows 容错约束**：正在被活跃 `vibe-acp` 子进程写入或锁定的文件会返回 `EBUSY` / `EPERM`，单条删除失败必须静默跳过并继续处理本轮其余条目，绝不因一条锁定文件中断整轮 GC。
  4. **触发节奏**：在 `AcpBridge` 实例上维护防重入锁与最小清理间隔（如每 1 小时最多执行一次，首次触发在空闲 `#sweep()` 或启动后延迟执行，不阻塞请求热路径）。

#### B3. `AcpBridge` 池的 401 失效销毁与空闲 TTL 回收（`index.mjs:407-440, 597-612`）
- **现状**：`acpBridges`（`Map<key, bridge>`）仅在超过 `maxBridges`（4）时按 LRU 淘汰，没有空转 TTL，也没有在检测到 API key 失效（401）后清理对应桥及其正在监听回环端口的 `McpBridge`。
- **方案**：
  1. 新增 `options.bridgeTtlMs`（默认 `30 * 60_000`；设为 `0` 或 `false` 时关闭定时回收）。
  2. 给 `AcpBridge` 维护 `this.lastUsed`（构造初始化，并在每次 `fetch()` 开始与流结束时更新），通过 `bridge.stats` 暴露或直接供 `index.mjs` 读取。
  3. 在 `index.mjs` 增加 `evictBridge(key)`：销毁并删除指定 key 的桥（`bridge.dispose?.().catch(() => {})`）。当 `keyInfoOf` 或 `auth.usage` 检测到 `401`（`out.signIn === 'expired'` 或 `info.status === 401`）时，清理 `keyTypes.delete(key)` 并调用 `evictBridge(key)`。
  4. 增加按需启停的清理定时器（仅当 `acpBridges.size > 0 && bridgeTtlMs > 0` 时启动，使用 `.unref()`；扫描空闲且 `!bridge.isBusy()` 且 `bridge.stats.live === 0` 且超时超过 `bridgeTtlMs` 的桥调用 `evictBridge`；当 `acpBridges.size === 0` 时立即 `clearInterval`，防止空定时器挂住宿主/测试进程）。

#### B4. 修复 `buildChildEnv` 的 `noProxy` 覆写不一致（`src/acp/config.mjs:240-258`）
- **现状**：`src/proxy.mjs:125-128` 定义当显式传 `noProxy` 时，应替换环境 `NO_PROXY`；但 `src/acp/config.mjs:243, 250-255` 在组装子进程 `NO_PROXY` 时仍把 `inheritedNoProxy`（`[env.NO_PROXY, env.no_proxy]`）无条件拼接回去，导致显式 `options.noProxy` 无法覆盖宿主 `no_proxy`。
- **方案**：直接复用 `resolveProxy(proxyUrl, { noProxy, env: base, probe })` 已经计算好的 `resolved.bypass`：
  ```js
  env.NO_PROXY = [
    ...new Set([
      ...resolved.bypass,
      ...parseNoProxy(LOOPBACK_NO_PROXY),
    ]),
  ].join(',')
  ```
  - 未传 `noProxy` 时，`resolved.bypass` 本就包含 `base.NO_PROXY`/`base.no_proxy` + 系统例外（现有 4 条 `buildChildEnv` 单测全部通过）；
  - 显式传 `noProxy` 时，`resolved.bypass` 严格按显式列表生效，不再被旧环境变量污染。

---

### 模块 C：控制面 Caching Bug & 宿主 `AbortSignal` 传播（`index.mjs`、`src/core.mjs`、`src/billing.mjs`）

#### C1. 修复 `whoami` HTTP 失败误用 10 分钟长 TTL（`index.mjs:380-397`）
- **现状**：`identifyKey` 在 HTTP 非 2xx 时返回 `{ keyType: 'unknown', status: response.status }`（`429`/`503`/`401` 等均为 truthy），导致 `index.mjs:393` 的 `value.status ? KEY_TYPE_TTL_MS : retryTtl` 把 `502`/`429` 也缓存了 10 分钟（只有抛网络异常时才会走 15s 短重试）。
- **方案**：
  ```js
  const ok = value.status >= 200 && value.status < 300
  const ttl = ok ? KEY_TYPE_TTL_MS : retryTtl
  ```
  并在 `value.status === 401` 时触发清理对应 `acpBridges`（如存在）且不走长缓存（`retryTtl` 或直接从 `keyTypes` 删除以等待用户重登后立刻重验）。

#### C2. 全链路透传与组合宿主 `AbortSignal`（`index.mjs`、`src/core.mjs`、`src/billing.mjs`）
- **现状**：Magpie 宿主会在 `provider.models(given, { auth, signal })`（`host-223444becd7e.js:2339`）和 `auth.usage(getAuth, p, { signal })`（`host-223444becd7e.js:3448`）传入 `signal`，当前插件完全忽略了它。
- **方案**：
  1. 在 `src/core.mjs` 提供共享工具 `combineSignal(timeoutMs, callerSignal)`（优先使用 `AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])`，并做兼容回退）。
  2. 透传点：
     - `identifyKey(key, { ..., signal })`（`src/core.mjs:376-403`）：透传至 `fetchImpl`；若在调用前已中止或 `catch` 捕获到 `signal?.aborted`，**必须直接 rethrow 中止异常**（不要吞成 `{ keyType: 'unknown' }` 后再被上层缓存 15s）；
     - `loadModels({ key, keyType, signal, options })`（`src/core.mjs:332-369`）：透传至 `getJson`；若 `signal?.aborted` 导致中断，`getJson` 与 `loadModels` **直接 throw 中止异常**，禁止回退到静态列表 + `fellBack`（否则会让宿主误收一份“有效模型列表”，且与 `host-223444becd7e.js:2376-2377` 对中止感知的设计冲突）；
     - `fetchBilling(key, { ..., signal })`（`src/billing.mjs:77-109`）：透传至内部 `ask()`；与 `loadModels` 对称，若捕获到**外部 `signal?.aborted`** 而非内置 timeout 或网络故障，必须抛回中止异常而不是吞成 `{ status: 0, data: null }`（否则会误报错 `"Mistral billing endpoints unreachable"`）；
     - `index.mjs`：`keyInfoOf(key, signal)`、`auth.usage(getAuth, _provider, { signal } = {})` 与 `provider.models(provider, { auth, signal } = {})` 全程接入并向下传递 `signal`。

#### C3. 统一 ACP 与 Direct 的客户端主动 `abort` 拒绝语义（`index.mjs:294-314`）
- **现状**：`createPluginFetch`（Direct）在请求被调用方 `signal.aborted` 中止时直接 reject `AbortError`；而 `createAcpFetch` 的 `catch` 把所有异常（包括调用方主动取消引起的 `ABORTED`）统一包成 `{ status: 499 }` HTTP `Response`，导致上游 SDK/Magpie 网关无法按原生取消分支识别。
- **方案**：`AcpBridge` 内部在 caller abort 时继续抛出 `AcpError('Request aborted', 'ABORTED', 499)`（保持 `test/acp.test.mjs:439` 现有契约）；在插件入口 `createAcpFetch` 的 `catch (error)` 顶部增加：
  ```js
  const activeSignal = init.signal ?? request?.signal
  if (activeSignal?.aborted) throw error
  ```
  - **关键约束（审方修正）**：**不加裸 `error?.name === 'AbortError'`**，只判断 `activeSignal?.aborted`，避免未来任何内部 `AbortController` 冒泡的 `AbortError` 被误判为调用方取消；调用方真正取消时 `activeSignal?.aborted` 必然为 `true`，单条件已足够。
  - 其余 ACP 服务端/协议错误（`401`/`402`/`413`/`429`/`500`/`502`/`503`/`504`）维持返回 JSON 错误 `Response` 的既有契约不变。

---

### 模块 D：Magpie 宿主原生 UX 集成与细节修正（`index.mjs`、`src/core.mjs`、`src/billing.mjs`、`src/acp/openai.mjs`）

#### D1. 原生 `auth.options` 开关与 `input.magpie.option` 动态读取（`index.mjs:399-440, 461-635`）
- **新增配置读取辅助**：
  ```js
  const readBoolOption = (key, fallback) => {
    const live = input?.magpie?.option?.(providerId, key)
    return typeof live === 'boolean' ? live : Boolean(fallback)
  }
  ```
- **声明 `auth.options`**（key 严格遵循 `/^[a-z0-9_-]{1,40}$/`，默认继承 `plugins.json` 的静态 `options`）：
  1. `include_api_surface`（全引擎可见）：
     - `label`: `'Show API-surface models'`
     - `labels`: `{ zh: '显示 API 专属模型（Codestral / Ministral / Pixtral）' }`
     - `description`: `'Expose Codestral / Ministral / Pixtral when signed in with an API key (billed to the $30 API pool).'`
     - `descriptions`: `{ zh: '使用 Studio/API key 时放出 API 专属模型（计入 $30 API 额度）。' }`
     - `default`: `options.includeApiSurface === true`
     - `filtersModels`: `true`
  2. `acp_debug`（仅当 `engine === 'acp'` 时加入数组）：
     - `label`: `'Log ACP subprocess stderr'`
     - `labels`: `{ zh: '输出 ACP 子进程调试日志' }`
     - `description`: `'Write vibe-acp stderr diagnostics to Magpie plugin logs.'`
     - `descriptions`: `{ zh: '将 vibe-acp 子进程 stderr 诊断输出到 Magpie 插件日志。' }`
     - `default`: `options.debug === true`
- **动态联动**：
  - `modelOptions()` 每次调用实时读取 `readBoolOption('include_api_surface', options.includeApiSurface)`；
  - 传入 `AcpBridge` 的 `options`（或动态 `isDebug()` 函数）读取 `readBoolOption('acp_debug', options.debug)`，使在 UI 开启调试开关立刻对后续 stderr 生效；
  - 无 `input.magpie`（单元测试或 OpenCode 宿主）时无缝退回静态 `options`。

#### D2. 原生 `auth.cli` 检测与安装引导（`index.mjs:461-465`、`src/acp/config.mjs`）
- **宿主登录行为前提（`host-223444becd7e.js:2985-2988, 3008-3016`）**：当用户点击登录且 `auth.cli.installed()` 返回 `false` 时，Magpie 会先自动执行 `auth.cli.install({ signal })`，安装完成后才进入 `authorize()`；若 `install()` 失败则展示 `auth.cli.manual`。
- **方案**（仅在 `engine === 'acp'` 时挂接 `auth.cli`）：
  - `name`: `'vibe-acp'`
  - `manual`: `'Install Mistral Vibe CLI: uv tool install --python 3.14 mistral-vibe (or set options.vibeAcpPath)'`
  - `installed()`: 异步探测 `resolveVibeAcp(options.vibeAcpPath)`，结合 `options.vibeAcpArgs`（测试包装器兼容）执行 `--version`（5s 超时、Windows `.cmd`/`.bat` 启用 `shell: true`、`windowsHide: true`），退出码 `=== 0` 返回 `true`，否则返回 `false`。
  - `install({ signal })`: 使用插件已解析的代理环境（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，使 `uv` 在 WinINET/Clash 下可正常连 PyPI）执行 `uv tool install --python 3.14 mistral-vibe`（绑定 `signal` 取消并杀子进程），退出码 0 后再校验 `installed()`；若无 `uv`（`ENOENT`）或失败，抛出明确错误让宿主显示 `manual` 指引。

#### D3. 标记静态模型目录回退（`Symbol.for('magpie.fellBack')`）与登录多语言 `labels`
- **`src/core.mjs`**：新增 `markFallback(models)` 使用 `Object.defineProperty(models, Symbol.for('magpie.fellBack'), { value: true, enumerable: false, configurable: true })`；在 `loadModels()` 两级远端查询均未果回退 `cloneStaticModels()` 时调用 `markFallback(...)`。
- **`index.mjs:638-643`**：`provider.models()` 无 key 回落到 `cloneStaticModels()` 时同样调用 `markFallback(...)`（若宿主传入非空 `provider?.models` 则直接透传返回，保持已有测试 `assert.deepEqual(..., fallback.models)` 成立）。
- **`index.mjs:464-595`**：为两个 `auth.methods` 补充 `labels: { zh: '浏览器登录 Mistral' }` 与 `labels: { zh: '粘贴 Vibe API key' }`，保留英文 `label` 字段。

#### D4. `usageFromBilling` 与未转发 ACP 采样参数处理
- **`src/billing.mjs`**：保留 `out.error` 严格仅用于 API 故障/401，防止触发宿主错误横幅；当传入 `options.engine` 且对应主池 `used >= 100` 时，不修改既有 `windows` 核心数值字段，仅在有需要时提供可读说明（或由日志提示，避免破坏 UI 进度条解析）。
- **`src/acp/openai.mjs:27-28` & `src/acp/runtime.mjs`**：因官方 `vibe-acp` 不支持按 Chat Completions 请求传 `temperature` / `max_tokens`，记录调用方请求是否显式传了这两个字段并在开启调试日志时打一条一次性提醒（而非在代码结构上留下“解析了却假装已使用”的错觉）。

---

## 三、分步实施顺序（4 个可独立回归的 Commit）

| 步骤 | 目标与包含项 | 涉及文件 | 回归门禁 |
| --- | --- | --- | --- |
| **Step 1** | **P0 止血 + ACP 运行时 + 生命周期基建**：**A0-1**（`usage` 增量基线与 `used` 校准）、**A0-2**（`#conversationKey` 隔离 `tools`/`plain` 通道保活主子进程）、A1（补 `await`）、A2（`park` usage 补齐）、A3（`Queue.close`）、A4（空壳清理、`.cmd` spawn、`jsonrpc.mjs` cause + `spawnError` 捕获、`CLI_NOT_FOUND` 500）、A5（`isBusy()` + WP 3.2 清理）、B1（`runnerDir` 退出与孤立清理）、B2（`pruneSessionsDir` + Windows `EBUSY`/`EPERM` 容错）、B4（`buildChildEnv` `noProxy`） | `src/acp/runtime.mjs`, `src/acp/jsonrpc.mjs`, `src/acp/config.mjs`, `src/acp/openai.mjs`, `test/acp.test.mjs`, `fixtures/fake-vibe-acp.mjs` | `npm test` 全绿 |
| **Step 2** | **P0 控制面缓存 + 桥池生命周期 + Signal 透传**：B3（401 回收与 `bridgeTtlMs`）、C1（`whoami` 仅 2xx 长 TTL）、C2（`signal` 组合透传 + `identifyKey`/`loadModels`/`fetchBilling` 中止抛错）、C3（`createAcpFetch` 按 `activeSignal?.aborted` rethrow） | `index.mjs`, `src/core.mjs`, `src/billing.mjs`, `test/plugin.test.mjs`, `test/billing.test.mjs`, `test/core.test.mjs` | `npm test` 全绿 |
| **Step 3** | **P1 Magpie 宿主原生集成**：D1（`auth.options` + `input.magpie.option`）、D2（`auth.cli`）、D3（`Symbol.for('magpie.fellBack')` + `labels`）、D4（`temperature`/`max_tokens` 调试提示） | `index.mjs`, `src/core.mjs`, `src/acp/config.mjs`, `src/acp/runtime.mjs`, `test/plugin.test.mjs`, `test/core.test.mjs` | `npm test` 全绿 |
| **Step 4** | **文档同步与 `v0.1.6` 发版收尾**：更新中英文 README 新选项与行为说明（删去旧“无自动清理”备注）、纳入本计划文档 `docs/plan-v0.1.6.md`、编写 `docs/release-notes-v0.1.6.md`、更新版本号 `0.1.6` | `README.md`, `README.en.md`, `docs/plan-v0.1.6.md`, `docs/release-notes-v0.1.6.md`, `package.json`, `package-lock.json` | `npm test` + `npm pack --dry-run` |

---

## 四、新增单元测试矩阵（全本地 Mock，零网络零配额）

1. **`test/acp.test.mjs`**：
   - **（A0-1）累计账单增量回放测试**：扩展 `fixtures/fake-vibe-acp.mjs` 模拟 `vibe-acp` 连续在多轮 `park`（同 `Turn`）与多轮 `end_turn`（跨 `Turn`）上报单调递增的 `session_prompt_tokens` / `session_cached_tokens` / `steps` 及真实 `used`；断言每轮 OpenAI 响应的 `usage.prompt_tokens` 与 `cached_tokens` 为**单回合真实增量**（不随历史轮次线性累加上涨），且非累计固定值 mock 仍按原值返回不退化为 `0`；
   - **（A0-2）`compact` 不杀主子进程回归测试**：在同一 `x-session-id` 先跑带 `tools` 的主对话回合，中间插入 `tools: []` 且不同 `system` 的模拟压缩请求，再带着压缩后摘要回到 `tools` 主对话回合；断言主对话仅启动过 **1 次 `vibe-acp` 主子进程**（通过 `turn` 计数继续累加证明未冷重建且 `softRebuild` 真正命中）；
   - 非流式多轮工具续跑在外部取消 / 超时后，`activeRequests` 正确归零，后续同 session 请求正常获取锁并成功；
   - 非流式工具 `park` 响应保留增量 `usage`；
   - 流式消费端主动 `reader.cancel()` 时迅速释放锁并唤醒结束（不拖到超时）；
   - `dispose()` 与进程退出钩子逻辑确认删除 `conv.runnerDir`；
   - `pruneSessionsDir` 验证按 `maxAgeMs` 与 `maxEntries` 淘汰最旧记录、保留目录根及最新会话文件，以及单条遇到 `EBUSY`/`EPERM` 时跳过并继续清理其余条目；
   - `buildChildEnv` 显式传入 `noProxy` 时不再泄露宿主 `env.NO_PROXY`/`env.no_proxy`；
   - 指向不存在的 `vibeAcpPath` 返回 `status: 500`、带可执行路径及配置建议的 `CLI_NOT_FOUND` 错误。
2. **`test/plugin.test.mjs`**：
   - `whoami` 返回 `503`/`429` 时走短 `whoamiRetryMs`，恢复为 200 后立即识别为对应 `keyType`；
   - `auth.usage` 遇到 `401` 后立即销毁对应 `AcpBridge` 与清除 `keyTypes` 缓存；
   - `bridgeTtlMs` 到期且桥无活跃会话/请求时自动 `dispose()` 并关闭 `McpBridge`；
   - `createAcpFetch` 在 `activeSignal?.aborted` 时直接 reject，非调用方取消但错误名为 `AbortError`（内部错误）及上游 `402` 继续转成对应 HTTP JSON 响应；
   - `auth.options` 字段格式合法性校验（全小写下划线键、含 `filtersModels: true`）以及 `input.magpie.option` 动态切换对 `provider.models` 的实时影响；
   - `engine: 'acp'` 暴露 `auth.cli`（`installed()` 正常判断可/不可执行）且 `direct` 模式不暴露；
   - `auth.methods` 含 `labels.zh`；
   - `provider.models` / `auth.usage` 接收已取消或请求过程中取消的 `{ signal }` 并立即中止底层 `fetch`。
3. **`test/core.test.mjs` & `test/billing.test.mjs`**：
   - `loadModels` 远端全失败回退静态目录时附带 `Symbol.for('magpie.fellBack') === true` 且为不可枚举属性；但外部 `signal` 中止时直接 reject，不返回带 `fellBack` 的静态目录；
   - `identifyKey` / `fetchBilling` 在外部 `signal` 中止时均向上抛出中止异常而不吞成 `unknown` / `status: 0`。

---

## 五、已审定决策与运维红线

### 已审定决策（4 项拍板）
1. **A4 错误码**：确定 **`status: 500`, `code: 'CLI_NOT_FOUND'`**（附可执行文件路径与 `uv tool install --python 3.14 mistral-vibe` / `options.vibeAcpPath` 指引），不用诱发路由重复重试的 `503`。
2. **B2 配额默认值**：确定 **`sessionRetentionDays = 30`**、**`maxSavedSessions = 200`**（传 `0` 或 `Infinity` 可关闭对应维度），单条 `EBUSY`/`EPERM` 静默跳过不中断整轮 GC。
3. **B3 空桥 TTL**：确定 **`bridgeTtlMs = 30 * 60_000`**（高于 `sessionTtlMs = 10 * 60_000`），仅当 `!bridge.isBusy() && bridge.stats.live === 0 && (now - bridge.lastUsed > bridgeTtlMs)` 时回收，定时器 `.unref()` 且 `acpBridges.size === 0` 时 `clearInterval`。
4. **C3 abort 语义**：确定 `createAcpFetch` **仅在 `activeSignal?.aborted` 为真时直接 rethrow**（与 Direct 路径对齐），不通过裸 `error?.name === 'AbortError'` 触发。

### 运维与交付红线
- `docs/plan-v0.1.6.md` 随 Step 4（或前置 `docs:` commit）一并入库。
- **2026-12-01 重置前，`mistral-vibe-api` 不加入任何路由组**；仓库禁止写入真实密钥；本迭代不做 `npm publish`。
