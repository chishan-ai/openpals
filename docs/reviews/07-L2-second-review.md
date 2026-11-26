# L2 第二轮复核（含 L0 / L1 一致性）

> **评审对象**：L2 v2、L1 v6.1、L0 v2.6（提交 `a0af404`），对照 DeepSeek Harness `4b399c3` 源码。
>
> **方法**：独立复核，不沿用 [06 评审](06-L2-review.md) 的结论；对 06 的每条修正重新核对源码，再逐节检查 L2 新增内容。
>
> **结论**：06 的 10 条修正中 8 条成立，1 条部分错误（Token 用量来源），1 条不完整（`causeSeqs` 的当前轮次定位）。另发现 4 个高优先级问题、8 个中优先级问题、4 个低优先级问题。修正已合入 L0 v2.7、L1 v6.2、L2 v3。

---

## 一、06 评审结论复核

| 06 的结论 | 复核 | 依据 |
| :--- | :--- | :--- |
| 工具名字段是 `exec.name` | 成立 | `core/tools/src/contracts.ts:182` |
| `ask` 由 `serviceAsk` 在 `prepare` 阶段处理，`tools/post-execute` 在 `final-result` 分支会被跳过 | 成立 | `core/tools/src/pipeline.ts:204-231, 356-365` |
| 必须注入 `sessionPersistence` | 成立 | `core/agent/src/index.ts:209` |
| `/room` 命令需 `recordInput: false` | 成立 | `interaction/commands/src/index.ts:71-75` |
| 同一包可同时声明 `bin` 与 `dsh.bundle` | 成立 | `boot/plugin-manager/src/operations.ts:81-118` |
| 功能插件不应声明 `dsh.client.external` | 成立 | `packages/client/AGENTS.md:40, 84` |
| 跨包 Slot 用 `ctx.slots.inject` 包裹 | 成立 | `packages/client/AGENTS.md:164` |
| 桌面版 `openWebSocket` 可用 | 成立，且风险比 06 估计的低 | `apps/desktop/src/main.ts:852-863` 对主窗口发往 `ws://127.0.0.1/*` 的所有路径都附加凭据，不限 `/api/remote.mux` |
| Token 用量来自 `assistant/message` 与 `assistant/attempt` | **部分错误** | `core/session/src/types.ts:346-367`：只有 `assistant/message` 有 `usage`，`assistant/attempt` 没有该字段 |
| 用 `agent/inbox/claimed` 按轮次记录 `causeSeqs` | **方向对，但不完整** | 工具执行上下文 `ToolRunContext` 不含轮次号，L2 v2 没说明工具如何知道“当前轮次”，见问题 M3 |

---

## 二、高优先级

### H1. DSH 自己恢复会话时，房间能力全部丢失

**现象**：L1 7.1 与 L2 2.7 把房间工具、`room:policy` / `room:identity` 提示词、工具拦截、Team 关闭都放在 `agents.create/resume` 的 `setup` 回调里。但用户重启 dsh 后在左侧点开房间会话时，恢复它的是 DSH 的 `session-controller`，用的是它自己的 `setup`（只挂预设和模型选择）：

- `api/session-controller/src/agent.ts:278-317, 335-371`：已加载就直接用，否则 `ctx.agents.resume({ ..., setup: composition.setup })`。

结果：会话照常可用，但没有 `room_*` 工具、没有房间身份、没有越权拦截。主人在里面让 Agent 干活时，它不会受写入范围约束，也不知道自己在房间里。我们的 `AgentBridge` 之后再想 `resume` 也拿不到机会（已在内存中）。

**修正**：房间能力统一在全局 `ctx.on('agent/created', ...)` 里按 `agent.id` 查 `bindings.json` 安装到 `agent.ctx`。该事件对新建和恢复都触发，且“AgentLoop 在所有监听器完成前不处理排队输入”（`core/agent/src/runtime-types.ts:279-291`），不管是谁恢复的都能装上。DSH LiveShare 用的就是这个方式（`experimental/liveshare/src/host/share-host.ts:459`）。我们自己调 `create/resume` 时，`setup` 只负责挂预设。

### H2. “一条指令一个 seq”与多条消息写入冲突

L1 规定 `messages.seq` 唯一且等于本次写入的 `event_log.seq`，但有三处一次写入会产生两条消息或两种实体：

1. L1 7.7：跳数超限时“照常保存，并在 Thread 里贴提示”，即原消息加一条系统提示，两条消息同一个 `seq`，违反唯一约束。
2. L2 v2 / L1 v6.1 的 `replyToMessageId` 自动建串：同时产生 Thread 和消息，没说是一个事件还是两个。
3. `messages.kind` 有 `task_event`、`system`，但没有说明哪些指令产生它们；如果任务迁移同时写任务和一条 `task_event` 消息，就要两个事件。

**修正**：L1 3.1 明确“一条指令最多一个领域事件、一个 `seq`”。跳数超限只设 `wake_suppressed = 1`，提示由界面根据该标志渲染（模型侧已有工具结果提示）。自动建串时新 Thread 随同一条 `message.posted` 事件下发。任务动态由界面根据 `task.upserted` 事件渲染，`system` / `task_event` / `agent_turn_card` 三种消息类型保留但 P1 不产生。

### H3. 同步与界面依赖的共享类型没有定义

`DomainEvent`、`WakeView`、`LocalRoomSummary`、`CommandAction` 在 L1 和 L2 中都被使用，但都没有定义：

- 没有 `DomainEvent` 枚举，镜像库无法折叠事件，`protocol` 包的 Zod 校验无从写起。
- `LocalRoomSummary` 只定义了 `connection` 一个字段；未读数、`@` 角标、待配对请求都在里面，却没有字段。
- PairingDialog 要求“双方都显示 6 位配对码”，但成员本机算出的配对码没有任何帧能送到浏览器。

**修正**：L1 新增 5.5 节，定义 `DomainEvent`（8 种，每种携带变更后的完整行快照，镜像库直接覆盖写入，不需要重放业务规则）、`WakeView`、`LocalRoomSummary`（含 `pendingPairings` 和成员侧的 `localSas`）、`CommandAction`。

### H4. 浏览器包会把 `node:crypto` 打进去

L2 v2 1.1 写“`client-ui` 构建期内联 `protocol`”，而 `protocol` 同时包含握手、HKDF、AES-GCM 这些依赖 `node:crypto` 的代码。浏览器端只需要帧类型和 Zod 校验。

**修正**：`protocol` 主入口只放浏览器安全的内容（标识、帧类型、Zod 校验、邀请串编解码）；加密原语放 `@dsh-multiplayer/protocol/node` 子路径，浏览器禁止导入。

---

## 三、中优先级

| # | 问题 | 依据 | 修正 |
| :--- | :--- | :--- | :--- |
| M1 | L1 7.8 / L2 用 `ctx.tools.view(undefined)`，但 `view` 是私有方法；交集为空时用 `deny` 全部现有工具，之后才注册的全局工具（如稍后连上的 MCP 工具）仍会对常驻 Agent 可见 | `core/tools/src/index.ts:162-199, 305` | 改用公开的 `ctx.tools.definitions(undefined)` 取名字；交集为空时用 `restrict({ allow: [] })`（白名单为空等于全部隐藏，代码允许空数组），对之后注册的工具同样生效 |
| M2 | Token 用量来源写错（见第一节） | `core/session/src/types.ts:346-367` | 只累加 `assistant/message.usage` |
| M3 | L2 v2 用 `Map<turn, Set>` 记录 `causeSeqs`，但工具执行时拿不到轮次号 | `ToolRunContext` 无轮次字段 | 简化：每次 `agent/inbox/claimed` 的 `turn` 与当前记录不同就清空集合并更新当前轮次，再并入本条消息的 `triggerSeqs`；不需要监听 `turn/end` |
| M4 | 并行工具调用（只读工具可并行）时，一个工具的 `tools/result` 会把状态改回 `thinking`，而其他工具还在跑 | `core/tools/src/pipeline.ts:106-115` | 按进行中的工具计数，计数归零才回 `thinking` |
| M5 | 浏览器的 `room.cmd` 带完整 `CommandFrame`，可以用本机 Agent 的身份发言、伪造 `causeSeqs`、代发 `wake.ack` | L1 5.4 | 浏览器通道只允许本机人类 Actor 身份，丢弃 `causeSeqs`，拒绝 `wake.ack` |
| M6 | 在线状态与 Agent 活动态是瞬态，新连接或重连后看不到当前状态，直到下次变化 | L1 5.1 | 追平后先发一次在线节点与全部 Agent 活动态快照，再重发未确认唤醒 |
| M7 | hub-worker 在打包版桌面中可能无法解析依赖：DSH 只在它自己创建的 Worker 中安装模块解析拦截 | `boot/app-boot/src/profile-resolution/worker-bootstrap.ts` | hub-worker 入口打成单文件（除 `node:*` 外无外部导入），加入 P0 V4 |
| M8 | L1 第六节 `approve` 写“通知因此解除阻塞的下游任务”，但唤醒原因里没有对应值，7.6 的唤醒条件也不包含它 | L1 3.2 `pending_wakes.reason`、7.6 | 明确为不产生唤醒，只在任务板显示为可认领 |

---

## 四、低优先级

1. **离线时的读工具**：L2 v2 规定所有工具离线即报错，但 L1 3.5 的镜像库本来就支持离线浏览。改为：写工具离线报错；读工具从镜像库返回并标注“房间离线，内容可能不是最新”。在线时，镜像库已有的范围直接读本地，更早的历史和搜索走 `history.page` / `search.messages`。
2. **阶段不一致**：L0 把共享记忆和右侧伴随标签页放在 P2，L2 没有标注阶段。已在 L2 标为 P2。
3. **L0 的“已订阅 Thread 的有界摘要”**：L1 / L2 中没有订阅机制。已从 L0 删除，与 L1 7.6 的唤醒条件保持一致。
4. **P0 风险描述**：V2 关注的 `host-authentication-token` 只拦截 `/api/remote.mux`，其他路径直接放行（`host/authentication-token/src/index.ts:80-85`）；V3 的桌面凭据也对所有路径生效。两项风险降级，但仍需实测。

---

## 五、P0 验证项调整

- V4 增加：hub-worker 单文件打包后在桌面版中能启动。
- V5 增加：重启后**先在左侧点开房间会话**（由 DSH 恢复），确认房间工具、`room:identity` 和工具拦截仍然生效。
- P0 报告编号顺延为 `docs/reviews/08-P0-report.md`。
