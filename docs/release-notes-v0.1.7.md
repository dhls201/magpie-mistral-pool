# Magpie Mistral Pool v0.1.7

本版是 v0.1.6 的收尾维护版本，集中处理审查发现的四个非阻塞边界问题，并顺手收紧累计用量与代理文档口径。全部单元测试仍为本地 mock、零网络零配额。

## 生命周期与失效清理

- **新桥首次会话轮换不再延后一小时**：`AcpBridge` 初始化时把 `lastPrune` 设为 `0`，建立后的首个 60 秒巡检就会执行 `pruneSessionsDir`。此前构造时写入当前时间，导致桥新建后的前 60 分钟内不会触发轮换；频繁重启 Magpie 或空闲桥被 TTL 回收时，GC 可能长期轮不到执行。
- **计费 401 与 key 失效闭环**：`auth.usage()` 读取 `/billing/*` 得到 `signIn: "expired"` 时，现在会同步删除 `keyTypes` 缓存并调用 `evictBridge(key)`。此前 `whoami` 仍在 10 分钟缓存期内时，计费侧已确认 key 失效，但后续模型列表仍可能使用旧缓存与旧桥。
- **CLI 安装 abort 监听收口**：`auth.cli.install()` 的 `child.once("error")` 分支补上 `signal.removeEventListener("abort", onAbort)`，异常退出不再遗留监听器。
- **LRU 淘汰复用统一清理路径**：`acpFor()` 达到 `maxBridges` 时，改为遍历 key 并调用 `evictBridge(candidateKey)`，与 401、空闲 TTL 回收共用同一套 dispose、定时器停止和 Map 删除逻辑。

## 用量与诊断

- **累计快照零增量**：`#takeTurnUsage()` 在已确认真实累计会话（`prev.steps >= 0`）且累计值未推进时返回真实的 `0 / 0 / 0`，不再把上一轮的 token 数重复回显。非累计、无 `steps` 信号的固定 mock 仍保持兼容，不会退化为 0。
- `fixtures/fake-vibe-acp.mjs` 新增 `TRIGGER_FLAT_USAGE`，用于重发当前累计快照但不推进计数。

## 文档

- 中英文 README 的代理段落与选项表对齐：显式 `noProxy` 覆盖宿主 `NO_PROXY` / `no_proxy`；未显式设置时沿用环境变量与系统例外表，并始终追加回环地址。

## 测试

`npm test` 全绿：**119 / 119**。新增两条回归：

- 累计基线后的平坦用量快照返回零增量。
- 计费 401 清空 `whoami` 缓存后，模型列表会立即重新验证。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已重置，再决定是否作为降级通道。
- 建议 ACP 路由组保持 `stays=session`，让同一会话稳定复用同一 `vibe-acp` 子进程以命中前缀缓存。
- 本版通过 GitHub 分发，不发布 npm 包。
