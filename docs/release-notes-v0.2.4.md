# Magpie Mistral Pool v0.2.4

本版聚焦「**让问题可归因**」「**让上下文窗口与 `vibe-acp` 的真实压缩点一致**」「**前向兼容 `vibe-acp` 3.2.0 的计费语义**」，并收口了 `v0.2.3` 之后的 3 项小修。不新增模型、不改协议、不动计费池判定。

## A. 传输失败可归因

- 首字节前失败、流中途断流（如 `ECONNRESET`）、流空闲超时，日志现在带通道标签、已转发字节数与耗时：
  `direct: stream broke mid-reply after 1234ms (5678 bytes forwarded): ECONNRESET`
- 控制面请求使用 `control-plane` 标签，ACP 子进程相关的失败仍由 ACP 层报告，三者不再混在一起。
- 调用方主动 abort 不记 `warn`，避免把用户取消当成网络故障。

对应测试：`test/transport.test.mjs` 5 条（标签、流中 RST、空闲、abort 前/中不记日志）。

## B. 路由判定改为回调，不再嗅响应头

- 删除 `x-magpie-engine` 头嗅探：Magpie 网关会重建响应头，之前对非聊天请求、错误响应都会误报 `serving via direct`。
- `auto` 现在由 `onRoute` 明确上报：ACP 或直连只有返回 **2xx/3xx** 才记 `engine auto: serving via …`；直连 402/500 不改写路由，只记 `direct failed (<status>)`。
- `vibe-acp` 不可用额外记一条一次性 `warn`，方便在日志里第一时间看到回落原因。
- README 中英判据段同 commit 改写：判断「谁付钱」看 `app.log` 的 `engine auto: serving via …` 与回落 `warn`，不再依赖 `x-magpie-engine`。

## C. 上下文窗口按真实压缩点公布

- `auto` / `acp` 向宿主公布 `min(max_context_length, round(0.9 × max)) - 16384`：
  - 1M 模型显示约 **927K**（927334）
  - 262K 模型显示约 **220K**（219546）
- 让宿主先于 Vibe 自己的 `auto_compact_threshold` 压缩，避免历史在子进程里静默丢失；`engine: "direct"` 仍报原始窗口。
- `config()` 会把 0.2.3 持久化的旧 raw 列表重新整形，且不修改宿主原对象；重复调用幂等，不二次扣减。
- 新增逃生阀 `contextShaping: false`。升级后若面板显示的可用上下文变小，是预期行为；旧模型配置建议重新获取一次模型列表。

对应测试：`vibeWindowOf` 数值、1M/262K 公布值、API-surface 原样、`direct` 原样、`contextShaping:false` 回退、旧 raw 列表整形且原对象不变、CLI 别名同步整形。

## F. `vibe-acp` 3.2.0 计费语义兼容

- 3.1.5 的流式 `_meta` 与 `PromptResponse.usage` 都是会话累计；3.2.0 把 `PromptResponse.usage` 改成单回合增量，而流式 `_meta` 仍是累计。
- 桥接在 `done` 路径对流式累计与结果用量做**字段级取大**后再差分：3.2.0 的单回合增量不会被当成累计再减一次；3.1.5「最后一个 `usage_update` 滞后、`result` 给终值」也不会少报。
- `park` 路径继续使用流式累计，不变。升级 `vibe-acp` 到 3.2.0 无需改插件配置。

对应测试：3.2.0 形态跨两轮不二次相减；3.1.5 结果高于最后 `_meta` 时按终值上报。

## D. ACP 诊断脱敏

- 子进程继承 `MISTRAL_API_KEY`，它写到 stderr 的 traceback/调试输出可能回显该 key。
- `vibe-acp stderr:` 调试日志与 `ACP_CLOSED` 消息现在**先对完整缓冲脱敏，再截断**，key 跨越 400/300 字符边界也不会泄漏；短于 8 字符的占位 key 不替换，保持测试日志可读。

对应测试：`TRIGGER_STDERR` 让 key 跨 400/300 截断边界，断言日志与错误消息均不含原 key。

## E. `v0.2.3` 之后的 3 项小修（一并发布）

1. **内部 abort 返回通用 500**（行为变更）：不再用 408 谎称服务器超时；真实原因保留在 JSON `code: "ABORTED"`，调用方 signal 触发的 abort 仍按原样 reject。
2. **畸形小数 `Retry-After`**：加 1 秒下限，`Retry-After: 0.001` 不再触发毫秒级紧密重试。
3. **`error_code` 数字串归一**：`"9004"` 与 `9004` 都命中工作区不适配指引。

## 验证

- `npm test`：**207 / 207** 通过（0.2.3 基线 181 + 本版 26 条），进程自行退出，零网络零配额。
- `npm pack --dry-run`：21 文件 / **87.4 kB**（解包 276.2 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/` 与实验 JSON。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24，共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
