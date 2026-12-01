# Magpie Mistral Pool v0.2.1

本版是 v0.2.0 的两处收尾：一处把 Windows `.cmd` / `.bat` 启动路径上的命令行转义补严，
一处把已有的合计预算选项写进文档。**不含行为回归**，v0.1.2–v0.2.0 的全部修复与 v0.2.0 的
模块拆分均保持不变。全部单元测试为本地 mock，零网络零配额。

## 修复：`.cmd` / `.bat` 命令行按 cmd 语法转义

`quoteCommandLine()`（`src/acp/config.mjs`）此前只在参数含空白或双引号时才加引号，把 `&`、
`|`、`<`、`>`、`^`、`(`、`)` 留在引号外。cmd.exe 会把这些字符当作命令分隔符或重定向：

```
cmdShimArgv('C:/a b/x.cmd', ['--cfg', 'C:/p&q/z'], { platform: 'win32', comspec: 'cmd.exe' })
  v0.2.0  -> ""C:/a b/x.cmd" --cfg C:/p&q/z"      <- "&" 在引号外，命令在此截断
  v0.2.1  -> ""C:/a b/x.cmd" --cfg "C:/p&q/z""    <- 整个参数带引号
```

- 新判定集合 `CMD_SYNTAX = /[\s"&|<>^()]/`：命中即整体加引号，内部双引号转义成 `""`。
- 新增 `CMD_VARIABLE = /%[^%]*%/`：cmd 在双引号内**依然**会展开 `%NAME%`，没有任何
  verbatim 形式，因此含成对百分号的参数直接抛错并提示改用包装脚本从环境变量取值，
  而不是静默改形。单独的 `%`（如 `50%`）不算变量引用，照常透传。
- 生产路径不受影响：默认 `vibe-acp` 是 `.exe`，`vibeAcpArgs` 默认为空；该风险只出现在
  用户自定义的 `.cmd` / `.bat` 包装器上。

## 文档：补上 `maxTotalBytes`

`maxTotalBytes` 自 v0.2.0 就已实现（`src/acp/runtime.mjs`），默认值为
`maxReplayBytes + maxImageBytes + 64 KiB`（即 12 MiB + 64 KiB），无图片的请求会跳过该项。
本次只把它补进中英 README 的选项表，默认值与行为均未改动。

## 验证

- `npm test`：171/171 通过（新增 1 条 `cmdShimArgv` 用例，覆盖 7 个 cmd 元字符、`%TEMP%`
  拒收与裸 `%` 透传），进程自行退出，零网络。
- `npm pack --dry-run`：21 个文件 / 80.3 kB（解包 253.6 kB），不含 `docs/`、`test/`、
  `fixtures/`、`scripts/` 与实验 JSON。
- CI：三平台（ubuntu / windows / macos）× node 20/22/24 共 9 个 job。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm
publish**。已装旧版的升级：`magpie plugin update mistral-vibe`。
