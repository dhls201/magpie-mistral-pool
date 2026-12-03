# Magpie Mistral Pool v0.2.6

本版聚焦「**堵住回环 MCP 的畸形请求崩溃**」「**没装 CLI 时自动装钉版本官方构建**」「**登录 URL 同源校验**」「**模型目录多一层缓存兜底**」。不改协议、不自动重试、不动计费池判定，也不改 `magpie.maxConcurrency` 默认值。

## A. 回环 MCP listener 加固（I-1，发版门禁）

- 问题：回环 Streamable-HTTP MCP listener 在鉴权之前先对请求目标做 `new URL`。`GET //[`、`//%5B` 这类写法会让 `new URL` 抛错，而 `void this.#handle()` 没有 `.catch` —— 本机任意进程**无需 Bearer secret** 就能把宿主进程打崩（Node 24.12 实测 `exit 1`，栈指向 `src/acp/mcp.mjs`）。
- 修复：`new URL` 挪进 `try/catch`、`#handle` 外层补 `.catch`、`writeJson` 前置检查 `headersSent`/`destroyed`（SSE 头已发出时只 `res.destroy()`），并挂持久 `server.on('error')`。畸形目标一律回 `400` 且进程存活，随后的 `tools/list` 仍 `200`。
- 回归：每条畸形变体在**独立子进程**、无 `unhandledRejection` 处理器下断言三件事：拿到 `400`、进程未退出、带正确 Bearer 的 `tools/list` 仍成功。用能真正穿过解析器的变体（`GET  //[` 两个空格、普通 `fetch('//%5B')`），不用「缺 Host / LF-only / 前导空格」那些解析器先拒的 `400` 样例。Node 下通过；另用 Bun 1.4.5（Windows x64）实测：四个变体进程均不崩、`tools/list` 均 200，`two-spaces`/`pct-5b-raw`/`std-with-host` 回 400，`pct-5b-fetch` 回 404（Bun 的 fetch 规范化了目标，差异只在状态码，不影响存活与继续服务）。

## B. 没有 `vibe-acp` 时自动安装钉版本官方构建（I-2）

- 现状此前要求用户先 `uv tool install --python 3.14 mistral-vibe`，缺 CLI 只能等首个请求才失败。
- 现在在 Magpie 里点「安装」时：先下载**钉死 `v3.2.0`、逐平台校验 SHA-256** 的官方 `vibe-acp` 资产，流式校验后解包到插件自己的数据目录（`~/.magpie-mistral-pool/vibe-acp/...`，不写进 PATH）；校验失败**绝不落盘、绝不执行**，也不会在失败后退到更弱的供应链，下载失败才回退 `uv tool install`。
- 查找顺序：`options.vibeAcpPath` → 用户自己 `uv tool install` 的副本 → 插件自装副本（最后兜底）。自装副本永远排在用户已装副本之后，装好即清掉「不可用」冷却与探针缓存，可立即使用。
- 五个平台 SHA-256 与社区安装器、GitHub Releases API 的 `digest`（本会话单次核对，非 Mistral 签名）一致；未能复核的平台不内置哈希、直接回退 `uv`。
- **解包可移植性**：`tar` 调用改为「从归档所在目录用相对名解包」，并在 Windows 上优先用系统 `System32\tar.exe`（bsdtar）。原写法把 `C:\...` 绝对路径直接交给 `tar`，当 Git 的 GNU tar（1.35）排在 System32 之前时，它会把盘符冒号当成远程主机、报 `Cannot connect to C:` 而解包失败（已在本机 GNU tar 1.35 复现）；修复后 Windows 走 bsdtar（还支持 release 的 `.zip`），其它平台用相对名 GNU/bsdtar 均可。

## C. 登录 URL 同源与路径校验（I-3）

- 浏览器拿到的 `sign_in_url` 必须与 console **同源**，轮询地址必须落在 console 的 `/api` 路径下，否则拒登——避免把登录 token 送到第三方域。`options.consoleBase` 覆盖时同样校验（测试注入的 mock 地址也须同源）。

## D. Vibe 模型目录缓存作为最后兜底（I-4）

- 两个实时端点（`/model-catalog`、`/models`）都失败时，多读一份 **Vibe CLI 自己缓存的模型目录**（`<VIBE_HOME>/model_catalog_cache.json`：按账号 map、`stored_at_timestamp` 按秒、30 天 TTL、按 id 去重）。
- 它只顶替静态表，**绝不覆盖实时结果**；命中时同样 `markFallback`（非枚举 `magpie.fellBack`）。缓存不存在、半写入或损坏都静默回退静态表，不影响启动；一次成功读后遇到半写入会用内存快照兜住。
- `sourceVibeHome` 在 `index.mjs` 解析一次，同时喂给模型缓存读取与 ACP 子进程的 `VIBE_HOME`，二者不再各算一份默认值。

## E. 观察项与 I-5

- O-1（`onSuccess` 时机）：语义「ACP 流成功读完才算 served、才清 402 冷却」保持不变；补三条回归锁定：非流式 2xx **即时**清冷却、SSE 成功读完清、SSE 中途失败不清。
- O-2（auto + runtime 双层流）：结构观察，不合并，留待未来流性能优化。
- I-5（`magpie.maxConcurrency`）：宿主确实读取该字段（`host` 的 `concurrencyOf`），但**没有真实多窗口宿主数据**证明 4 会造成网关侧排队/拒绝，按计划**不擅自改默认值**，维持 4（桥内 `maxSessions` 已是 8）。

## 验证

- `npm test`：**250 / 250** 通过（0.2.5 基线 220 + I-1/I-2/I-3/I-4 与 O-1 回归，含 tar 可移植性用例），进程自行退出，零网络零配额；并在「Git GNU tar 1.35 排在 System32 之前」的 PATH 下复跑，仍全绿。
- `npm pack --dry-run`：22 文件 / 99.2 kB（解包 312.3 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/` 与实验 JSON。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24，共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。升级后如模型列表依赖缓存兜底，重新获取一次模型即可拿到实时目录。
