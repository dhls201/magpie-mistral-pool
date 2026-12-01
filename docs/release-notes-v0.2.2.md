# Magpie Mistral Pool v0.2.2

本版只做两件事：把 `auto` 引擎「这轮是谁付的钱」的判断口径写对，并在 ACP 成功路径补一条
受开关控制的 debug 日志。**不改请求/响应语义、不改流式协议、不新增选项、不动计费判定。**

## 文档修正：`x-magpie-engine` 经 Magpie 网关后看不到

插件确实会给自己的响应打 `x-magpie-engine: acp|direct`（`src/auto.mjs` 的 `tagEngine()`），
但**经 Magpie 网关调用时，响应头由网关重建，这个头被丢弃**。

真机证据（Magpie 网关 `0.1.5239`，端口 `127.0.0.1:3425`）：

| 项 | 结果 |
| --- | --- |
| 非流式 | `200`，10.2 s，`prompt_tokens 4997` / `cached_tokens 4864` / `completion 3` |
| 流式 | `200`，首 chunk 3.07 s，SSE 正常，`prompt_tokens 5000` / `cached_tokens 640` / `completion 6` |
| 客户端可见响应头 | 只有 `content-type`、`x-magpie-model`、`x-magpie-provider`（流式/非流式一致） |

根因侧证据：在 `magpie-windows-amd64.exe` 里搜不到 `x-magpie-engine`；宿主
`host-223444becd7e.js` 里连 `x-magpie-model` 都没有。网关只输出自己那一组头。

因此 `README.md` / `README.en.md` 的「两个引擎的差别」一节改为可验证的口径：看
`app.log` 里有没有 `engine auto: ... using Platform API credits`——有就是回落到了 **$30
Platform API 额度**，没有就是走了 `vibe-acp` 的 **$300 Vibe 池**；再配合用量卡两本账的
增量交叉确认。同一段落也写清了：为什么不是「响应体里塞引擎标记」。

## 新增：ACP 成功路径的 debug 日志

- `src/auto.mjs`：ACP 成功返回前打一条 `engine auto: served by vibe-acp`（`debug` 级），
  与既有的回落 warn 行成对，日志里正反两面都能查。
- 受面板「输出 ACP 调试日志」（`acp_debug`）控制：**开关关闭时这一行完全不写**，默认不
  污染日志。为保持既有行为，回落方向的 `... using Platform API credits` 等 debug 行未改动。
- `index.mjs` 的 `auth.options` 同步更新该开关的标签与描述（中英），说明它同时覆盖
  `auto` 每轮的路由结果；**选项键 `acp_debug` 与默认值均未变**，已有 `plugins.json` 无需改动。

### 被明确否决的方案：`engineTagInBody`

把引擎标记写进响应体（额外的 JSON 字段或合成 SSE chunk）。否决理由：

1. 流式下要让调用方「看得到」就必须插入合成 chunk，那是改 wire protocol；
2. 对 codebuddy / codex / opencode 这类严格客户端是回归风险，收益只是省一次查日志；
3. 默认关闭的 opt-in 选项同样解决不了「一眼看出」的问题，只增加配置面。

## 验证

- `npm test`：**172 / 172** 通过（新增 1 条用例：ACP 成功且 `acp_debug` 打开时收到
  `debug: engine auto: served by vibe-acp`，关闭时一行都没有），进程自行退出，零网络零配额。
- `npm pack --dry-run`：21 个文件 / 81.0 kB（解包 255.5 kB），不含 `docs/`、`test/`、
  `fixtures/`、`scripts/` 与实验 JSON。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24 共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm
publish**。已装旧版的升级：`magpie plugin update mistral-vibe`。

