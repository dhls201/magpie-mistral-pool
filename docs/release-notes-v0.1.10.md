# Magpie Mistral Pool v0.1.10

本版把默认引擎换成了 `auto`：同一把 Vibe key 先吃 `$300` Monthly Vibe，用满或本机跑不了官方
CLI 时自动回落到 `$30` Platform API。全部单元测试为本地 mock、零网络零配额。

## 默认引擎 auto

- `resolveEngine()` 现在是三档：`auto` / `acp` / `direct`，空值与未知值一律落到 `auto`。
  显式写 `engine: "acp"` 或 `"direct"` 的老配置行为不变。
- 一次 chat 请求的判定顺序：API-surface 模型 → 纯 API key → `vibe-acp` 不可用 → 402 冷却中
  → Vibe 池已满且 API 还有额度，命中任一条就走直连，其余交 ACP。
- 回落复用**同一份已缓冲请求体**，不会把流消费两次；响应带 `x-magpie-engine: acp|direct`，
  一眼看出这轮谁付的钱。
- `disable_acp_fallback`（Magpie 面板同名开关，默认关闭）打开后永不回落，ACP 跑不了就直接报错。

## 402 的两段式冷却

- ACP 报 402 时立即取消响应体、写 5 分钟冷却并**当场**回落直连，不额外等计费查询。
- 后台按 key 去重（60 s 一次）读一次 `/billing/budget`：Vibe 真的耗尽就把冷却延长到
  `min(reset_at, now + 6 h)`；重置、充值或开 PAYG 则立即解除。
- ACP **401** 不冷却，而是清 `whoami` 缓存并销毁旧桥，与 v0.1.7 的处理保持一致。

## 用量卡按实际扣费的池置顶

- `selectAutoCountingPool()`：API key 或本机没有 `vibe-acp` 时置顶 `api_budget`，否则 Vibe；
  Vibe 满且 API 有额度时翻到 API。
- `disable_acp_fallback` 打开时始终按 Vibe 计，避免卡片在“只剩失败”时误导用户。

## 计费明细与控制面身份

- `/billing/*` 非 2xx 时读出 `detail` / `message` / `error` 文本（截断 200 字），402 的报错
  终于能说清是“订阅失效”还是“额度用尽”。
- 控制面（登录 / 轮询 / 兑换 / `whoami`）默认带官方 CLI 的 `User-Agent`，
  `options.signInUserAgent` / `options.userAgent` 优先；**聊天请求一律不带 UA**，不伪造指纹。

## 更快找到 vibe-acp

- 新增 `findExecutableInPath()`：认 `PATH`/`Path`、Windows `PATHEXT`（`.EXE;.CMD;.BAT;.COM`）、
  已带扩展名不重复追加、带分隔符的值按路径直接存在性判断。
- `resolveVibeAcp()` 现在先查 PATH（一次 stat 而不是起子进程），Windows 再回落 `where.exe`
  与 `~/.local/bin`；仍**只缓存成功结果**，`auth.cli.install()` 装完立刻能看见新路径。
- 新增 `isVibeAcpAvailable()` 供 `auto` 用，插件侧 60 s TTL；装完 CLI 会立刻清掉这个缓存。
- 缺 CLI 仍然报 `CLI_NOT_FOUND` / **500**（v0.1.6 刻意拍板，避免路由组无脑重试）；
  `auto` 的回落判定同时识别 `CLI_NOT_FOUND` / `ACP_UNAVAILABLE` / `ENOENT` / `EACCES`。

## 顺手修掉的两处工程卫生问题

- 插件新增 `close()`：停掉空闲桥巡检并 `dispose` 名下所有 ACP 桥，嵌入方与测试夹具可以
  确保不留下子进程和临时目录。
- `auto` 遇到“CLI 起不来”时会就地淘汰那座空桥；否则失败的桥会一直持有回环 MCP 端口，
  让 Node 测试进程跑完后不退出。修好后整套 `npm test` 能自己结束，不再需要
  `--test-force-exit`。

## 测试

`npm test` 全绿：**152 / 152**（v0.1.9 为 128）。新增覆盖：

- `resolveEngine` 三档与未知值；`auto` 命名、面板开关、ACP 成功并打标；402 回落 + 冷却
  + 后台计费核对；缺 CLI 回落；API key 与 API-surface 模型直接走直连；用量卡主池切换
  （含 `disable_acp_fallback`）。
- `createAutoFetch` 十条单测：打标、402、四种“跑不了”、401、429、调用方取消与内部取消的
  区别、非 chat 直通、`shouldUseDirect` 复用 body、content-length 超 32 MiB 不缓冲、
  无长度流 `tee()` 后回落仍拿到完整 body。
- `selectAutoCountingPool` 五种组合；402 明细进 `error`；`findExecutableInPath` 的
  `PATHEXT` / `Path` 别名 / POSIX 无扩展；`isVibeAcpAvailable`；`classifyAcpError`
  的 401 / 402 / 缺 CLI / 其它四类。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）
  不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已
  重置，再决定是否作为降级通道。
- 默认引擎变了：没写 `options.engine` 的老 entry 会从 `direct` 变成 `auto`。想锁死旧行为
  就显式写 `"engine": "direct"`。
- 升级后请重载插件宿主（或重启 Magpie）让新代码生效。
- 本版通过 GitHub 分发，不发布 npm 包。

