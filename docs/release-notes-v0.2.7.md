# Magpie Mistral Pool v0.2.7

本版是 `v0.2.6` 之后的补丁：**修掉一个 ACP 子进程销毁时临时目录可能泄漏的真实竞态**，并把一条会偶发红的回收用例去掉 flake。不改协议、不动计费与路由。**产品改动**与**测试改动**分列如下，便于判断行为是否变化。

## A. 产品改动：强制结束子进程树后再删 runner 临时目录

- 现象：在较慢/负载高的 Windows runner 上，销毁会话后 `magpie-vibe-acp-*` 运行目录偶尔仍留在系统临时目录里（既是一次真实的临时目录泄漏，也会让对应的清理用例偶发失败）。
- 根因（Windows 分支按实际机制描述）：`#reset()` 先调 `killTree()`、紧接着就 `removeRunnerDir()`。`killTree()` 在 Windows 上是 `taskkill /PID <pid> /T`，**不带 `/F` 属温和终止**（控制台子进程常常不响应），兜底才是随后的 `child.kill('SIGTERM')` 与 2 秒后的 SIGKILL；于是一段时间内子进程树仍活着、继续持有其 `runnerDir` 的目录句柄，而 `removeRunnerDir()` 的 `rmSync` 只重试 5×50ms，重试耗尽即放弃，目录被遗留。
- 修复（两端收口）：
  1. `#reset()` 改为 `killTree(child, { force: true })`：Windows 走 `taskkill /F /T` 强杀整棵进程树（并配合 `SIGKILL`），退出钩子与 `cleanup.mjs` 本来就是 `force: true`，本次把 `#reset()` 对齐到同一口径；
  2. `removeRunnerDir()` 的删除重试窗口从 5×50ms 放宽到 10×100ms，给 Windows 释放句柄留足时间。
- 影响面：仅「销毁/冷重启会话」这条 teardown 路径；`killTree` 语义未变（只是 `#reset()` 不再走温和分支）。运行中的正常请求、计费、路由均不受影响。

## B. 测试改动：把固定 `delay(300)` 赛跑改为轮询（仅测试，无行为变更）

- `test/acp-orphan.test.mjs` 的「ACP reclaims an unsettled turn whose consumer vanished」原先在老化后 `await delay(300)` 就断言已回收；在慢 runner 上 sweeper 可能还没跑到那一拍。改为 `waitUntil(() => !conv.alive && !conv.child)` 轮询（上限 5s）：真回收会立即通过，真失败仍会被超时抓住。**这是纯测试稳健化，不是产品行为变化。**

## 验证

- `npm test`：**250 / 250** 通过（本地 + 两种 PATH 排列），进程自行退出，零网络零配额。
- `npm pack --dry-run`：22 文件（不含 `docs/`、`test/`、`fixtures/`、`scripts/`）。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24 共 9 个 job；提交 `5cf939e` 的 run `47040481546` 已 **9/9 全绿**（含此前偶发红的 `node 20 / windows`，日志确认 250/250、fail 0）。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
