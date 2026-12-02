# 深度代码审查报告 — magpie-mistral-pool v0.2.3

- **审查日期**:2026-12-01
- **审查方式**:全量源码逐行精读(入口 + `src/` 全部 11 模块 + `src/acp/` 全部 7 模块)、文档与代码交叉核对、实际运行测试套件
- **运行基线**:
  - `npm test`:**181 / 181 通过**,进程自行退出,零网络零配额
  - `node --check`:全部 19 个 `.mjs` 无语法错误
  - `npm pack --dry-run`:21 文件 / 83.5 kB,`files` 白名单正确排除 `docs/`、`test/`、`fixtures/`、`scripts/`
  - git 跟踪 64 个文件,工作区干净;`1201-billing.json` / `*-out.txt` / `probe-*.mjs` 均已在 `.gitignore` 且未入库,仓库整洁
- **总体结论**:这是一个**维护水平明显高于同类插件平均线**的项目。产品价值观(诚实 provider、不伪造指纹、双池透明计费)在代码每一层贯彻一致,错误路径处处考虑"会不会让用户多花钱 / 拿到错误信息"。未发现高危缺陷;发现的问题集中在资源放大、时序边界与技术债。

---

## 一、架构与职责划分(评估:优秀)

```
index.mjs            插件入口:引擎路由、bridge pool 生命周期、auth/usage 契约
├── src/core.mjs     URL/模型目录/key 类型识别/头卫生(sanitizeHeaders 单一收口)
├── src/billing.mjs  /billing 双端点读取、窗口换算、auto 引擎记账池选择
├── src/transport.mjs  720s 首字节 + 300s idle 双看门狗、代理、首字节前重试
├── src/proxy.mjs    唯一代理决策点(option > none > system > env > Windows 注册表)
├── src/signin.mjs   PKCE 浏览器登录、429 退避、token 交换
├── src/auto.mjs     auto 引擎:双池路由、402 分类与冷却、body 缓冲复用
├── src/thinking.mjs reasoning_content → Mistral typed part 转换
└── src/acp/         官方 vibe-acp 子进程桥接
    ├── config.mjs     VIBE_HOME 生成、子进程 env、命令解析与 cmd 转义
    ├── jsonrpc.mjs    行分隔 JSON-RPC 2.0 协议层
    ├── mcp.mjs        loopback MCP 服务器(工具回桥,timingSafeEqual 鉴权)
    ├── turn.mjs       单轮状态机、事件队列、用量差量、错误映射单一收口
    ├── openai.mjs     Chat Completions ↔ ACP 提示词/图片预算/流式编码
    ├── runtime.mjs    会话级桥:子进程生命周期、parked 工具回收、逐出策略
    ├── pool.mjs       按 key 的桥池(LRU + idle TTL)
    └── cleanup.mjs    exit hook、进程树 kill、孤儿目录清扫
```

每个模块都有"为什么"级注释(而非"是什么"),关键决策(如 undici `headersTimeout: 0` 的理由、`stableSessionsDir` 为 prefix cache 服务、auto 的 `ACP_PASSTHROUGH_CODES` 防误计费)均可追溯到真实约束,这是高质量工程代码的标志。

---

## 二、安全(评估:良好,无高危)

### 2.1 已确认做对的点

| 主题 | 位置 | 结论 |
|---|---|---|
| 密钥收口 | `core.mjs:126` | `sanitizeHeaders` 白名单只剩 `content-type/accept/x-affinity/x-session-id/x-session-affinity`,harness 指纹(UA、x-stainless、anthropic-*)全部丢弃;UA **仅在用户显式配置时**才写 |
| MCP 鉴权 | `mcp.mjs:138` | `timingSafeEqual` 常量时间比较,secret 24 字节随机,loopback 绑定,会话撤销即 `secrets.delete` |
| cmd.exe 元字符 | `config.mjs:449-489` | `CMD_SYNTAX` 覆盖 `&\|<>^();,=`(v0.2.3 补齐)、`%VAR%` 展开直接拒绝、`cmdShimArgv` 用 `/d /s /c` + verbatim argv |
| 注入面 | `config.mjs:523` | `vibeGroupName` 正则替换为 `_`,工具名进入系统提示词的路径被净化 |
| 资源上限 | 多处 | MCP body 4MB、ACP 帧 16MB、图片 20 张 / 8MB / 12.5MB 合计、replay 4MB——**一律显式 413 拒绝,从不静默截断**(截断会让模型回答错误的问题,而静默丢图更甚) |
| 凭证暴露面 | 全库 | `1201-billing.json` 等实验数据未入库;日志不回显 key |

### 2.2 设计意图而非漏洞的项(确认安全)

- `config.mjs:145-146` 的 `safety = "yolo"` / `bypass_tool_permissions`:CLI 子进程的工具调用由**宿主持有权限策略**通过 MCP 桥执行(`mcp.mjs:185` 明示"Every call is executed by Magpie under its own permission policy"),`#permission()` 白名单(`runtime.mjs:578-600`)只放行 `run_typescript` 与本桥工具名,拒绝未知工具。这是"插件即执行方"的有意架构,依赖面收敛在白名单上,当前实现正确。
- 子进程只继承白名单环境变量(`config.mjs:209-236`),`MISTRAL_API_KEY` 显式注入,不泄漏宿主多余变量。

### 2.3 一个值得记录的观察(非漏洞)

`identifyKey`(whoami)与登录流使用**默认的 CLI User-Agent**(`signin.mjs:20`)。这是官方控制面的必要身份,聊天请求不带任何 UA——文档与代码一致地遵守"不发明客户端指纹"红线。此设计使控制面与聊天面在身份上分离,是本项目"诚实"立场的直接体现。

---

## 三、正确性(评估:扎实;发现 2 个时序级小问题)

### 3.1 做得最精细的两处

**a) 计费降级分类(`auto.mjs:114-137`)**——全项目最关键的判断:

```
AUTH_OR_QUOTA(-32000) → 先读消息再分 auth/quota(AUTH_HINTS 与 QUOTA_HINTS 排斥检查)
ACP_PASSTHROUGH_CODES → 绝不当配额(REPLAY_OVERFLOW/IMAGE_BUDGET/CONTEXT_WINDOW…)
其余 4xx 原样透传,只有裸消息匹配才做关键词兜底
```

如果一个客户端错误(重放过载 413)被误判为"额度耗尽",auto 引擎会把请求打到 $30 API 池——用户为同一个 413 付了两次钱。分类器的克制程度与注释可验证性都达标,且有 8 行单测(`plugin.test.mjs:1368-1386`)锁死。

**b) 使用量差量(`runtime.mjs:297-346`)**:vibe-acp 上报 session 级累计 token,OpenAI 契约要单轮值。`#takeTurnUsage` 同时处理累计型(有 step 计数)、单调型、固定 mock 三种 reporter,非单调时整体重置基线、步骤计数未推进时返回零 delta。边界完备性罕见。

### 3.2 发现的问题

#### P1(中):非流式 402 分支下 `replayable` 流的 body 被二次消费风险不存在,但缓冲策略有放大

`auto.mjs:243-285` 对**所有** chat 请求(含 auto 引擎)做全量缓冲:先 `request.clone().arrayBuffer()`,再 `mistralBody()` 再 JSON 往返。注释自证动机"body already read for ACP attempt reused instead of replaying a stream"。但注意 `index.mjs:97` 与 `auto.mjs` 各做一次 body 读取/转换——`createPluginFetch` 里也调用了 `mistralBody`(`index.mjs:97`),而 auto 路径下 `directFetch` 收到的已是转换后的 body,`mistralBody` 二次处理是幂等的(无 thinking 字段时字节不变,`thinking.mjs:64` 返回原值)。**正确但冗余**,无功能影响,仅多一次 JSON 解析。

#### P2(中):`#stream` 的 iterator 与 turn 生命周期存在理论上的交错窗口

`runtime.mjs:802-822`:`#stream` 构造 ReadableStream,pull 异步拉 `#chunks` generator。若客户端**读了一半流后直接销毁**(Magpie 网关超时场景),`cancel()` 触发 `#abandonTurn` + `release()` + `iterator.return?.()`。而 `#chunks` 的 `finally` 块(`runtime.mjs:889-892`)也会调用 `release()` — 双 `release` 依赖 `#acquire` 的 `counted` 单次守卫(`runtime.mjs:373-380`),**正确**。但 `onFinish` 在双路径下可能被调用两次(`cancel` 回调 + `finally`),其内部只是刷 `lastUsed`,幂等。**结论:已防御,但防御依赖三处分散的守卫,建议在注释里互相引用**(可维护性建议,非 bug)。

#### P3(低):`jsonErrorResponse` 对 `overrideStatus` 的语义

`auto.mjs:55-67`:`overrideStatus` 为 `undefined` 时取 `error.status`(≥400)否则 500。当真实 `AcpError` 的 `status` 是 499(ABORTED)或 402 时,直接回 `new Response(..., {status: 499})` —— HTTP 499 不是标准状态码,部分网关会视作非法。abort 情况已被 `activeSignal?.aborted` 前置拦截(`auto.mjs:182-185`),所以实际只影响 402(被 `afterAcp` 先行拦截)。**残留面极小**,防御性代码路径,可加一行 `Math.min(598, Math.max(200, status))` 兜底。

#### P4(低):`tagEngine` 重建 Response 丢失原 body 的 `signal`/tee 关系

`auto.mjs:72-85`:`new Response(response.body, ...)` 在 body 已被 transport 的 `wrapBody` 包装过的场景下安全(ReadableStream 可转移)。已 try/catch 兜底 `return response`,**可接受**。

---

## 四、健壮性(评估:优秀)

### 4.1 资源生命周期

- **进程清理三重保障**:`bridge.dispose()`(宿主契约)→ `closeAll()`(插件 close)→ `cleanup.mjs` 的 `process.once('exit')` hook + `taskkill /T /F` 杀 Windows 进程树 + 24h 孤儿目录清扫(`cleanup.mjs:51-75`)。测试 `dispose removes the runner temp dir it created` 锁死该承诺。
- **桥池回收**(`pool.mjs`):LRU 移动 + idle TTL + 满员淘汰空闲桥,`isBridgeBusy` 阻止正在服务的桥被 TTL 杀掉。
- **parked 会话回收**(v0.2.3 PR #2):`parkedTtlMs` 30min 兜底、`parkedEvictAfterMs` 5min 宽限后才淘汰 park 中会话、优先空闲会话。这是修掉"客户端取消后 `pendingCalls` 恒非空 → `maxSessions` 槽位漏满 → 全部新会话 503"的真实事故修复,测试回归(`acp-parked.test.mjs` 5 条)覆盖"新鲜 park 不淘汰"与"满员+parked→淘汰最老"两条路径。

### 4.2 无死锁设计验证

- `#acquire` mutex:超时/abort 时 `releaseOnce` 解锁后续 waiter(`runtime.mjs:365-371`),测试 `ACP mutex recovers when a queued request aborts while waiting for the lock` 直接验证。
- `Queue.wait`:定时器 + abort 双通道清理,`splice` 移除自身(`turn.mjs:60-85`)。
- 订阅泄漏:所有 `addEventListener('abort')` 都有对应 `removeEventListener`(`auto.mjs:71` / `turn.mjs:123` / `transport.mjs:181`),且测试覆盖"caller abort after headers errors the body"。

### 4.3 超时与代理

- 720s/300s 与官方 CLI 默认值对齐,undici 内部 `headersTimeout: 0` 防止 300s 默认值提前杀死深思考请求(`transport.mjs:87-92`)。
- 代理唯一决策点 `resolveProxy`,插件与子进程共用同一 `resolvedProxy` 答案,子进程 env 重建(`config.mjs:260`)显式注释"never a second guess at the environment or the Windows registry"——避免注册表重探导致两扇门不一致。
- Bun 检测回退宿主 fetch(`transport.mjs:78-81`),避免 undici 绕过宿主代理。

---

## 五、计费与用量(评估:符合"诚实"承诺)

- `/billing/subscription` + `/billing/budget` 双读,`Promise.all` 并行;单端点失败不谎报"登录过期"(`billing.mjs:198-216` 专门处理了这一点,防止宿主清 key 缓存误杀运行中的任务)。
- `aside: true` 双池并列、只计入 key 所属池;auto 引擎的 `selectAutoCountingPool` 让 Vibe 池优先、API 池兜底,与路由逻辑一致。
- **用量卡与路由的自洽性**:402 → `probeQuotaInBackground` 后台轮询(60s 节流,重置/透购即解锁),`reset_at` 解析失败降级 6h 上限(`index.mjs:289-293`)——注释已说明"stale answer can never lock ACP out for a whole month"。README "确定谁付钱"的判据限定为 auto 对话请求,并主动披露 `x-magpie-engine` 头会被网关丢弃——**文档诚实度罕见**。

---

## 六、测试与 CI(评估:良好,有一个覆盖缺口)

- **8 个测试文件、181 用例**,ACP 层用真实子进程(`fixtures/fake-vibe-acp.mjs`)跑通初始化/会话/工具 relay/取消/恢复/parked 回收全链路,含真实 HTTP SSE 透传测试(`transport.test.mjs`)。
- **关键回归的测试先行**:`8c64c84`(修复)→ `a4ed110`(补"新鲜 park 不淘汰"回归),commit 顺序健康。
- **覆盖缺口(P5,低)**:`src/signin.mjs`(PKCE 登录、429 退避、exchange 重试)无独立单测文件,仅被 `plugin.test.mjs:291` 的集成式用例间接覆盖。`rateLimitWaitMs` 的 Retry-After 秒数/HTTP-date 双形态解析是纯函数,值得 10 行单测锁定。
- CI 三平台 × Node 20/22/24 全矩阵,`npm pack --dry-run` 在 CI 里防止打包漂移——配置成熟。

---

## 七、文档与仓库卫生(评估:优秀,一处小瑕疵)

- README 双语文档 ~25KB × 2,选项表与代码默认值**逐条核对一致**(engine/providerId/maxBridges/sessionTtlMs/parkedTtlMs/parkedEvictAfterMs/firstOutputMs/includeApiSurface…全部对上,无文档漂移)。
- 28 个 docs 文件分级清晰:release-notes 按版本、plan-* 已加归档横幅、experiment-1201-billing 实验方法论完整(带对照臂与 JSON 落地说明)。
- `.gitignore` 明确排除本地调试残留;入库 64 文件无杂物。
- **小瑕疵(P6,极低)**:根目录 `probe-auto.mjs` / `probe-budget*.mjs` 三个探针脚本已被 `.gitignore`(`probe-*.mjs`)但又出现在磁盘上——它们被 gitignore 保护未入库,新成员 clone 后看不到、无法理解其用途。建议移入 `scripts/` 并加 README 说明(它们不在 `files` 白名单内,不影响分发)。

---

## 八、问题清单(汇总,按严重度)

| # | 级别 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| P1 | 低 | `auto.mjs:243` + `index.mjs:97` | auto 路径下 body 被 `mistralBody` 处理两次(幂等但冗余) | 可忽略;如需优化,auto 路径跳过 `createPluginFetch` 的二次转换 |
| P2 | 低 | `runtime.mjs:802-892` | 流 cancel 与 iterator finally 双路径 release/onFinish 依赖分散守卫 | 加互相引用的注释;行为已正确 |
| P3 | 低 | `auto.mjs:55-67` | `jsonErrorResponse` 可产出非标准 499/402 状态 Response(实际路径已被前置拦截) | 可加 `Math.min(598, Math.max(200, status))` 兜底 |
| P4 | 低 | `auto.mjs:72-85` | `tagEngine` 重建 Response 依赖 body 可转移(已 try/catch) | 防御性路径,保持现状 |
| P5 | 低 | `test/` | `signin.mjs` 无独立单测(退避/Retry-After 双形态) | 补 10-20 行单测即可 |
| P6 | 极低 | 根目录 | 三个 `probe-*.mjs` 被 gitignore 但留在仓库根,新成员不可见 | 移入 `scripts/` 或删除 |

**无高危、无中危正确性缺陷。** 所有"防御性"代码路径(402 Response 分支、`classifyAcpError` 兜底)已有注释说明其触发面为 mock/未来桥,属合理的向前兼容。

---

## 九、结论与建议优先级

1. **项目可放心维护**:181 测试全绿、三平台 CI、双入口并存、收尾钩子完备,是"能长期养"的代码库。
2. **值得优先做的一件事**:补 `signin.mjs` 单测(P5),这是唯一有实际行为逻辑却缺直接覆盖的模块。
3. **可选清理**:P1/P2/P3 属技术债级优化,可随下一个 feature release 顺手处理;P6 是 5 分钟的事。
4. **保持不做的事**:不要让 auto 的 `ACP_PASSTHROUGH_CODES` 因为某个新错误码被顺手加进去做"配额识别"——当前分类器的克制正是它正确性的来源。README 里"判据仅对 auto 对话请求有效"的口径收窄(N2/N3)是文档诚实的好范例,后续变更请保持同等口径。