# Magpie Mistral Pool v0.1.9

本版是一次打磨与加固：隔离 ACP 回调异常、给 `vibe-acp` 查找加正向缓存、让第三个同款入口不再重名，并顺手清理死字段与文档口径。全部单元测试为本地 mock、零网络零配额。

## ACP 回调异常隔离

- `JsonRpcPeer` 的 `onClose` 与 `onNotification` 原本直接跑在子进程流的 `data` 回调栈顶，handler 抛错会变成宿主未捕获异常。
- 现在统一走内部 `#dispatch()`，异常就地收敛，并可选上报给 `handlers.onHandlerError`（它自己抛错也不会重新冒泡）。
- 不再因为一条坏通知（例如某次 `session/update` 渲染失败）中断 TCP 读取循环。

## `vibe-acp` 查找缓存

- `resolveVibeAcp()` 原本每个新会话都同步执行一次 `where.exe`；现在命中缓存直接返回。
- **只做正缓存**：`options.vibeAcpPath` / `VIBE_ACP_CMD` 仍然直接返回、不入缓存；`where.exe` 失败也不缓存，仍回落到 `vibe-acp`。这样 `auth.cli.install()` 装完立刻再探测时能拿到刚落盘的绝对路径，不会被“未找到”的旧结果钉死。
- 命中时先用 `existsSync` 轻量校验，路径被删或变动会重新解析；探测与文件检查可通过 `{ probe, exists }` 注入，便于单测。

## 入口命名去重

- 保持既有契约：`mistral-vibe` → **Mistral Vibe**，`mistral-vibe-api` → **Mistral Vibe (API)**，`acp` 自定义 id → **Mistral Vibe (ACP · id)**。
- 新增：`engine: "direct"` 且 id 不是上述两者的第三类入口，命名为 **Mistral Vibe (API · providerId)**，避免两个直连入口显示同一个名字；`options.providerName` 依旧最高优先级。

## 清理与文档

- 删除 `Conversation.issuedIds` 这个全仓零读取的死字段（5 处写/清）。
- README（中英）补充说明：插件列表里两条 entry 都会显示 `package.json` 的 **Mistral Vibe (honest)**，这是宿主读包名的结果，区分入口请看 Provider 视图。
- README 新增「高级选项 / Advanced options」小节，收录 `debug`、`defaultModel`、`cancelSettleMs`、`baseUrl`、`consoleBase`、各控制面超时、`keepAliveInitialDelayMs`、`maxRetriesBeforeFirstByte`、`pollEveryMs` 等只在特殊场景才需要改的开关。
- `docs/publish.md` 状态表更新到 `0.1.9` / 128 项测试 / 64.2 kB；`docs/plan-v0.1.6.md` 挂上归档横幅。

## 测试

`npm test` 全绿：**128 / 128**。新增覆盖：

- `onNotification` 抛错不冒泡且后续帧继续处理；`onHandlerError` 自身抛错也不外泄。
- `onClose` 抛错被隔离，桥仍标记为已关闭。
- 显式路径不触发 PATH 探测；解析成功后被缓存且只在文件消失时重探；查找失败不缓存、后装的 CLI 能被立即发现。
- 第三个直连入口按 providerId 推导唯一名称，`providerName` 仍可覆盖。

## 升级注意

- **2026-12-01 账期重置前，`mistral-vibe-api`（`engine: "direct"`，$30 池已满会 402）不要加入任何路由组**；重置后先跑 `node scripts/billing-probe.mjs snapshot` 确认双池已重置，再决定是否作为降级通道。
- 升级后请重载插件宿主（或重启 Magpie）让新代码生效。
- 本版通过 GitHub 分发，不发布 npm 包。

