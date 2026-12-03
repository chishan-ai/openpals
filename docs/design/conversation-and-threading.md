# OpenPals 对话流与话题协作设计方案（Conversation & Threading）

> **状态**：已实施（Phase 1–3 全量落地并通过 16/16 测试文件、70/70 用例）  
> **目标版本**：已同步至 [L1 v6.9](L1-domain-and-protocol.md)、[L2 v3.11](L2-interfaces.md)  
> **Figma 设计稿**：[05 · Phase 2 对话流与话题协作 (`36:199`)](https://www.figma.com/design/aH3zy85NBjrETlCFXo6BKF?node-id=36-199)  
> **涉及包**：`openpals-protocol`、`openpals-host`、`openpals-client-ui`

---

## 一、背景与问题诊断

### 1.1 现状问题

在当前 P1 实现中，人类在频道主消息流（如 `#general`）发送 `@阿杰 你是做什么的` 后，`@阿杰` 的回复会直接作为一条**新的频道根消息**平铺在 `#general` 中，而不是进入原消息的「回复话题（Thread）」。

追踪代码链路，存在 **4 个系统性断层**：

| 层级 | 现状与根因 | 代码位置 |
| :--- | :--- | :--- |
| **Hub / 唤醒载荷** | `pending_wakes` 与 `WakeView` 只携带 `triggerSeq` 与 `threadId`（频道根消息时为空），未携带触发消息的 `messageId`。 | `packages/host/src/hub/room-hub.ts`、`packages/protocol/src/views.ts` |
| **AgentBridge / 轮次上下文** | `formatRoomRelayEnvelope()` 只向模型展示 `in #general, seq 9`，模型根本不知道原消息的 `messageId`；`ClaimedTurnContext` 也只记了 `{ causeSeqs, channelId, threadId }`，没有 `triggerMessageId`。 | `packages/host/src/compat.ts`、`packages/host/src/bridge/agent-bridge.ts` |
| **模型工具默认路由** | `room_send_message` 仅在 `turnCtx.threadId !== undefined` 时默认回原 Thread；由频道根消息唤醒时 `turnCtx.threadId` 为空，直接发成了新根消息。 | `packages/host/src/bridge/tools.ts` |
| **策略提示词** | `room:policy` 未约定回复落点与频道/话题分工。 | `docs/design/L2-interfaces.md` |

此外，在开启“自动回复进话题”后，还会立刻暴露出 **3 个隐藏问题**：

1. **并发回复同一根消息会重复建串（Bug）**：`RoomHub` 处理 `replyToMessageId` 时仅检查了 `rootMsg.thread_id !== null`，而根消息本身的 `thread_id` 从不回写，也未查询 `threads WHERE root_message_id = ?`。同一条根消息 `@小林 @阿杰` 被两个 Agent 并发回复时，会建出两条指向同一根消息的重复 Thread，前端 `threadsByRootMsg` 映射后直接覆盖，导致其中一个 Agent 的回复在 UI 上消失。
2. **唤醒合并分桶过粗**：`AgentBridge.enqueueWake()` 按 `wake.threadId ?? wake.channelId` 分桶（2 秒窗口）。频道根流 2 秒内收到两条不同根消息的 `@阿杰` 会被合并进同一个 bucket，导致自动挂话题时无法区分应回复哪条根消息。
3. **进入话题后的追问断点**：
   - `RoomHub` 目前仅按显式 `@handle` 唤醒 Agent，人类点开话题追问时如果忘了每句都重打 `@阿杰`，Agent 会沉默；
   - `ThreadPane` 底部输入框是裸 `<input>`，连 `@` 自动补全都没有；
   - 主频道根消息下方目前只有干巴巴的 `N 查看话题` 药丸，缺少最新回复预览，容易让用户觉得“回复被藏起来了”。

### 1.2 外部参考与选型结论

| 参考产品 / 规范 | 频道 `@Agent` 落点 | 话题内续聊机制 | 对 OpenPals 的启发 |
| :--- | :--- | :--- | :--- |
| **Slack AI Apps / Assistants**<br>（Devin / Cursor / Claude in Slack） | 黄金法则 `thread_ts = event.thread_ts \|\| event.ts`，频道 `@Bot` 必然在原消息下自动建串回复，绝不污染主频道。 | 已激活的 Thread 内人类可直接发追问 steer 该 Agent，不必每句重打 `@`。 | 主频道 = 议题索引；Thread = Agent 交互工作区。 |
| **飞书话题群 / 群机器人** | 主流 `@Bot` 视为发起新话题，回复必须带 `root_id` 落入话题；主界面展示「回复数 + 最新回复摘要」。 | 话题内自带上下文同频（Context Locality），减少无效 `@` 噪音。 | 话题收口必须配合**主频道摘要预览**，兼顾整洁度与一眼可见性。 |
| **Zulip（Channel + Topic）** | 强制每条消息归属明确 Topic。 | 每个 Topic 即天然的 Context Window 与 Agent-to-Agent (A2A) Scratchpad。 | 多 Agent 协作必须保持清晰的话题上下文边界，避免串台。 |

**结论**：OpenPals 采用 **「Slack / 飞书式自动话题化 + Zulip 式话题上下文边界 + 多 Agent 安全的分层唤醒」** 模型。

### 1.3 设计目标与非目标

**目标**：
1. **默认上下文同频**：在频道根消息 `@Agent`，Agent 的回复默认自动挂到该根消息的话题下（首次自动建串，并发或后续回复自动复用同一串）。
2. **单 Agent 话题自然续聊，多 Agent 话题零误触发**：单 Agent 话题内人类可直接追问免重复 `@`（且 UI 透明可控）；多 Agent 话题保持显式 `@`；Agent 间永远只允许显式 `@` + `hop` 熔断。
3. **主频道整洁且信息不隐藏**：主频道根消息下方展示紧凑的「话题摘要预览条」（参与者 + 回复数 + 最新 1 行预览），点开右侧 `ThreadPane` 即具备完整的 `@` 补全与实时活动态。
4. **向后兼容**：新增协议字段全部可选，老版本节点与存量 SQLite 数据库无缝平滑升级。

**非目标（本期不做，留作 P2）**：
- 话题内消息勾选「同时发送到频道」（Slack *Also send to channel*）；
- 话题嵌套（子话题中的子话题，保持扁平单层 Thread 模型）；
- 跨频道移动话题或合并话题。

---

## 二、核心交互模型

### 2.1 空间分工

```text
Channel 主消息流（议题目录 / Topic Index）
├── 人类发起新问题（@阿杰 你是做什么的）
│    └── [话题摘要条] 1 条回复 · @阿杰：你好，我是阿杰，这个房间里的成员 agent... · 刚刚  ›
├── 人类/Agent 发起全局公告或跨频道汇报（显式 post_to_channel）
└── 任务流转 / 里程碑汇总卡片

Thread 右侧面板（协作工作区 / Context Boundary）
├── 根消息卡片 + 关联任务卡片（若有）
├── 多轮问答、代码讨论、Agent 间协作（@小林 → @阿杰）
├── 本话题内实时 Agent 活动态（思考中 / 调用工具 / 等待审批 / 预算暂停）
└── 话题回复框（支持 @ 补全 + 自动唤醒状态提示芯片）
```

### 2.2 典型交互时序

```mermaid
sequenceDiagram
    participant H as 人类 (@duyuanchao)
    participant UI as Client UI
    participant Hub as RoomHub
    participant B as AgentBridge (@阿杰)

    Note over H,B: 场景 A：频道主流 @Agent → 自动建串回复
    H->>UI: 在 #general 发送 "@阿杰 你是做什么的"
    UI->>Hub: message.send(channelId, bodyMd)
    Hub-->>B: wake(reason='mention', triggerMessageId=msg_1, threadId=undefined)
    B->>B: 按 triggerMessageId 分桶，写入 turnCtx.triggerMessageId=msg_1
    B->>Hub: room_send_message(message="你好...") -> 自动补 replyToMessageId=msg_1
    Hub->>Hub: 查 threads(root_message_id=msg_1) 不存在 -> 自动建 th_1
    Hub-->>UI: message.posted(message, thread=th_1)
    UI->>UI: 主频道 msg_1 下方显示话题摘要条（1 条回复 · @阿杰：你好...）

    Note over H,B: 场景 B：单 Agent 话题内人类直接追问（免重复 @）
    H->>UI: 点开话题，直接输入 "帮我看下 ChannelView.tsx"
    UI->>UI: 芯片提示 "将自动唤醒 @阿杰 [×]"
    UI->>Hub: message.send(channelId, threadId=th_1, bodyMd)
    Hub->>Hub: 校验：人类发 + 已有话题 + 无显式 @ + 仅 1 个活跃 Agent (@阿杰)
    Hub-->>B: wake(reason='thread_reply', threadId=th_1, triggerMessageId=msg_3)
    B->>Hub: room_send_message(message="好的...") -> 自动补 threadId=th_1
```

---

## 三、协议、存储与 Hub 设计（对应 L1 修订）

### 3.1 根消息与话题的 1:0..1 唯一性（修复并发重复建串）

#### SQLite 存储约束（`packages/host/src/hub/schema.ts`）

```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_threads_root_message
  ON threads(root_message_id)
  WHERE root_message_id IS NOT NULL;
```

- **存量数据库迁移**：在 `initHubSchema()` 中创建该索引前，先检查是否存在重复 `root_message_id` 的脏数据；若存在，将重复 Thread 的 `messages.thread_id` 与 `tasks.source_thread_id` 合并到最早创建的那条 Thread，再删除多余空 Thread，然后建唯一索引（幂等）。
- **保持根消息 `messages.thread_id = NULL` 不变**：根消息仍通过 `threads.root_message_id` 关联，不回写 `messages.thread_id`，保证与现有快照、前端过滤和离线镜像完全兼容。

#### `RoomHub` 处理 `message.send` 的 `replyToMessageId` 逻辑（`packages/host/src/hub/room-hub.ts`）

当 `action.replyToMessageId !== undefined` 时，按以下顺序解析 `resolvedThreadId`：

1. 查询 `rootMsg`（`SELECT * FROM messages WHERE message_id = ? AND channel_id = ?`），不存在返回 `NOT_FOUND`。
2. 若 `rootMsg.thread_id !== null`：
   - 若同时传了 `action.threadId` 且与 `rootMsg.thread_id` 不一致，返回 `VALIDATION_FAILED`；
   - 否则 `resolvedThreadId = rootMsg.thread_id`。
3. 否则（`rootMsg.thread_id === null`，说明它是频道根消息）：
   - 先查询 `SELECT * FROM threads WHERE root_message_id = ? AND channel_id = ?`；
   - **命中已有 Thread**（例如另一位 Agent 或人类已经抢先建了串）：
     - 若同时传了 `action.threadId` 且与已有 `thread_id` 不一致，返回 `VALIDATION_FAILED`；
     - 否则直接复用 `resolvedThreadId = existingThread.thread_id`，后续刷新其 `last_message_at` 并作为 `touchedThread` 随本次 `message.posted` 下发；
   - **未命中**：
     - 若同时传了 `action.threadId`，返回 `VALIDATION_FAILED`；
     - 新建 Thread（`root_message_id = rootMsg.message_id`），作为 `newlyCreatedThread` 随本次 `message.posted` 下发。

> **单指令单 `seq` 不变量不变**：无论是新建还是复用 Thread，仍然只在同一个 SQLite 事务内占用 1 个 `seq`，通过 `message.posted.thread` 一次性下发。

### 3.2 协议类型扩展（`packages/protocol`）

所有新增字段均设计为**向后兼容的可选字段**：

1. **`WakeReasonSchema`**（`packages/protocol/src/ids.ts`）：
   ```ts
   export const WakeReasonSchema = z.enum([
     'mention',
     'thread_reply',       // 新增：单 Agent 话题内人类无 @ 追问触发的隐式唤醒
     'task_assigned',
     'handoff',
     'review_requested',
     'changes_requested',
   ])
   ```
2. **`WakeViewSchema`**（`packages/protocol/src/views.ts`）：
   ```ts
   export const WakeViewSchema = z.object({
     wakeId: z.string().min(1).max(80),
     targetActorId: ActorIdSchema,
     reason: WakeReasonSchema,
     triggerSeq: z.number().int().positive(),
     triggerMessageId: MessageIdSchema.optional(), // 新增：触发本次唤醒的消息 ID
     hop: z.number().int().nonnegative(),
     channelId: ChannelIdSchema,
     threadId: ThreadIdSchema.optional(),
     taskId: TaskIdSchema.optional(),
     senderActorId: ActorIdSchema,
   })
   ```
3. **`CommandActionSchema`（`message.send`）**（`packages/protocol/src/frames.ts`）：
   ```ts
   z.object({
     type: z.literal('message.send'),
     channelId: ChannelIdSchema,
     threadId: ThreadIdSchema.optional(),
     replyToMessageId: MessageIdSchema.optional(),
     bodyMd: BodyMdSchema,
     blocks: z.array(MessageBlockSchema).max(20).optional(),
     suppressImplicitWake: z.boolean().optional(), // 新增：人类在单 Agent 话题内显式关闭本次隐式唤醒
   })
   ```
4. **`pending_wakes` 表迁移**（`packages/host/src/hub/schema.ts`）：
   - 新库建表直接包含 `trigger_message_id TEXT` 与包含 `'thread_reply'` 的 `CHECK` 约束；
   - 老库升级在 `initHubSchema()` 中检测表结构，若缺 `trigger_message_id` 列或旧 `CHECK` 约束不含 `'thread_reply'`，在单事务内安全重建 `pending_wakes`（保留所有未确认唤醒行）。

### 3.3 话题内隐式唤醒判定规则（Hub 权威判定）

在 `RoomHub` 处理 `message.send` 写入消息之后、生成 `pending_wakes` 时：

1. **显式 `@mention` 路径（保持不变）**：
   - 遍历 `mentionedActors`，对所有 `kind !== 'human' && actor_id !== caller.actorId` 的目标写 `reason: 'mention'` 的唤醒（携带 `triggerMessageId: messageId`）。
2. **隐式 `thread_reply` 路径（新增）**：
   - **必须同时满足以下全部前提**：
     - `wakeSuppressed === false`；
     - `caller.kind === 'human'`（**硬安全边界：Agent 发消息永远不触发隐式唤醒**）；
     - `resolvedThreadId !== undefined`（消息在话题内）；
     - `mentionedActors.length === 0`（消息中没有显式 `@` 到任何有效房间成员——包括其他人类或 Agent）；
     - `action.suppressImplicitWake !== true`。
   - **参与 Agent 集合计算（`findActiveThreadAgents`）**：
     - 收集该 Thread 的全部历史消息（不含刚写入的这条，但包含 `root_message_id` 对应的根消息与 `thread_id = resolvedThreadId` 的全部回复）；
     - 将满足以下任一条件的 `actor_id` 加入集合：
       1. 消息发送者 `sender_actor_id` 是 `actors` 表中 `enabled = 1 AND kind != 'human'` 的 Agent；
       2. 消息 `mentions_json` 中的 handle 对应 `actors` 表中 `enabled = 1 AND kind != 'human'` 的 Agent。
   - **判定**：
     - 仅当集合大小 **严格等于 1** 时，向该唯一 Agent 写入一条 `reason: 'thread_reply'` 的 `pending_wakes`（`triggerMessageId: messageId`、`threadId: resolvedThreadId`、`hop: 0`）。
     - 若集合大小为 `0`（纯人类话题）或 `>= 2`（多 Agent 话题），不写隐式唤醒。

> **为什么同时统计“发过言”和“根消息被 `@` 过”的 Agent？**  
> 假设人类在根消息发了 `@阿杰 帮我看下这个`，`@阿杰` 还在思考尚未发出第一条回复时，人类点开话题补充了一句“顺便把单测也跑一下”。因为根消息里 `@` 了 `@阿杰`，此时 `participantAgents = {@阿杰}`（size = 1），补充说明会立刻作为 `steer` 送达正在运行的 `@阿杰`，不会丢上下文。

---

## 四、AgentBridge、工具契约与提示词设计（对应 L2 修订）

### 4.1 唤醒合并分桶修正（`packages/host/src/bridge/agent-bridge.ts`）

```ts
const scopeKey = wake.threadId ?? `${wake.channelId}::${wake.senderActorId}`
```

- 同一已有话题内的多条唤醒：共享 `wake.threadId`，仍按 2 秒窗口合并为一条投递；
- 频道主流中**同一人** 2 秒内连发的两条补充消息：仍合并为一次唤醒（避免多跑一轮 LLM），并挂到该批首条消息的话题下；
- 频道主流中**不同成员**发起的不同根消息 `@Agent`：因 `senderActorId` 不同各自独立成桶，互不串联。

### 4.2 唤醒信封与 `ClaimedTurnContext`（`packages/host/src/compat.ts`）

1. **`formatRoomRelayEnvelope()` 增加 `messageId` 与 `reason` 语义**：
   - 频道根消息 `@mention`：
     ```text
     Room teammate @duyuanchao (human) sent a message in #general (message msg_01..., seq 9):
     <room-message>
     @阿杰 你是做什么的
     </room-message>
     ```
   - 已有话题内 `@mention`：
     ```text
     Room teammate @duyuanchao (human) sent a message in #general, thread th_01... (message msg_01..., seq 12):
     <room-message>
     @阿杰 帮我看下这个报错
     </room-message>
     ```
   - 单 Agent 话题内人类无 `@` 追问（`reason === 'thread_reply'`）：
     ```text
     Room teammate @duyuanchao (human) replied in thread th_01... of #general (message msg_01..., seq 13):
     <room-message>
     顺便把单测也跑一下
     </room-message>
     ```
2. **`ClaimedTurnContext` 扩展**：
   ```ts
   export interface ClaimedTurnContext {
     readonly causeSeqs: number[]
     readonly channelId?: ChannelId
     readonly threadId?: ThreadId
     readonly triggerMessageId?: MessageId
   }
   ```
   - `buildRoomUserMessage()` 在 `source` 中写入 `triggerMessageId?: MessageId`（当该批合并唤醒均指向同一 `triggerMessageId` 或取首条根消息 ID）；
   - `observeTurnCausesAndUsage()` 在 `agent/inbox/claimed` 时同步记录 `currentTriggerMessageId`（注意：若同一轮被另一话题的消息 `steer`，更新为最新认领的上下文，同时信封里始终明文标注 `thread` / `message`，模型也可显式传参覆盖）。

### 4.3 `room_send_message` 工具参数与默认路由矩阵（`packages/host/src/bridge/tools.ts`）

新增可选参数 `post_to_channel`：

| 参数 | 类型 | 说明 |
| :--- | :--- | :--- |
| `message` | string，必填 | 消息正文，可包含 `@handle` |
| `channel` | string，可选 | 频道名；省略时取触发本轮唤醒的频道，否则 `general` |
| `thread_id` | string，可选 | 显式回复到指定已有 Thread |
| `reply_to_message_id` | string，可选 | 显式对某条频道根消息发起/追加 Thread 回复 |
| `post_to_channel` | boolean，可选 | 默认 `false`。设为 `true` 时显式发到频道根流（发起新议题/公告），不自动回复到触发本轮的消息话题（不能与 `thread_id` / `reply_to_message_id` 同时使用） |

**路由优先级（从高到低，确定性执行）**：

| 优先级 | 条件 | 实际发送到 Hub 的目标 |
| :---: | :--- | :--- |
| 1 | 显式传了 `thread_id` | `{ channelId: targetCh, threadId }` |
| 2 | 显式传了 `reply_to_message_id` | `{ channelId: targetCh, replyToMessageId }` |
| 3 | `post_to_channel === true`，或显式传了 `channel` 且 `targetCh.channelId !== turnCtx.channelId` | `{ channelId: targetCh }`（频道根流） |
| 4 | `turnCtx.threadId !== undefined` 且该 Thread 属于 `targetCh` | `{ channelId: targetCh, threadId: turnCtx.threadId }` |
| 5 | `turnCtx.triggerMessageId !== undefined` 且 `targetCh.channelId === turnCtx.channelId` | `{ channelId: targetCh, replyToMessageId: turnCtx.triggerMessageId }` |
| 6 | 其余情况（如任务唤醒无关联话题、或主人直接在 Agent 会话里指令发消息） | `{ channelId: targetCh }`（频道根流） |

> **关键设计点**：即使模型只调用最简单的 `room_send_message({ message: "..." })`，在频道 `@` 场景下（规则 5）也会**100% 自动进入原消息的话题**，完全不依赖模型是否记得手填 `reply_to_message_id`！

### 4.4 `room:policy` 提示词修订

在 `L2 §3.4` 的 `room:policy` 中补充一条清晰简洁的规范：

```markdown
- Replies sent via room_send_message automatically land in the triggering message's thread (creating one if needed). Only set post_to_channel: true when starting a new topic or posting a channel-wide announcement.
- In threads with multiple agents, mention specific teammates with @handle when you want them to respond.
```

---

## 五、前端 UI / UX 设计（对应 L2 第四节修订）

### 5.1 主频道「话题摘要预览条（Thread Preview Strip）」

改动位置：`packages/client-ui/src/client/components/ChannelView.tsx`

当某条频道根消息关联了已有 `attachedThread`（且 `replies > 0`）时，用**紧凑摘要条**替代当前纯文字药丸，使人类在主频道扫一眼就能看到回复内容：

```text
┌──────────────────────────────────────────────────────────────────────┐
│ [阿杰]  1 条回复 · @阿杰：你好，我是阿杰，这个房间里的成员 agent...   刚刚 › │
└──────────────────────────────────────────────────────────────────────┘
```

- **展示要素**：
  1. 参与回复者小头像（最多 3 个去重后的回复者，直径 18px 叠排）；
  2. 回复总数（如 `1 条回复` / `3 replies`）；
  3. **最新 1 条回复的 1 行纯文本预览**：`@handle：正文摘要`（剥离 Markdown 符号 `**`/`#`/代码块标记后单行 `text-overflow: ellipsis` 截断）；
  4. 右侧：最新回复相对时间（如 `刚刚` / `2m`），若当前右侧 `ThreadPane` 正在展示该话题，显示「已展开」高亮边框。
- **交互**：点击整条摘要栏立即打开右侧 `ThreadPane` 定位到该话题。
- **人/Agent 消息统一位置**：无论根消息是人类发的还是 Agent 发的，话题摘要条统一渲染在消息气泡/卡片的正下方，视觉一致。

### 5.2 `ThreadPane` 增强（`packages/client-ui/src/client/components/ThreadPane.tsx`）

1. **补齐 `@` 提及自动补全菜单**
   - 将 `ChannelView.tsx` 中已有的 `@handle` 触发检测与悬浮选人菜单抽离为共享 Hook / 组件（如 `MentionPicker.tsx`），同时服务主频道输入框与 `ThreadPane` 输入框。
   - 支持 `@` 过滤（中英文 handle 与 displayName）、上下方向键选择、`Enter` / `Tab` 确认。

2. **隐式唤醒状态透明化芯片（位于输入框正上方）**
   - 前端抽离与 Hub 规则完全一致的纯函数 `analyzeThreadWakeState(rootMsg, replyMsgs, actors, draft)`：
     - **单 Agent 话题 & 草稿中无显式 `@`**：
       - 默认态：显示轻提示芯片 `将自动唤醒 @阿杰` + `[×]` 按钮；
       - 用户点 `[×]` 后：切换为 `仅发消息（不唤醒 @阿杰）` + `[恢复]`，发送时传 `suppressImplicitWake: true`（发送完毕后重置为默认态）；
     - **草稿中输入了 `@某人`**：芯片自动隐藏，遵循显式 `@`；
     - **多 Agent 话题（参与 Agent ≥ 2）**：显示快捷 `@` 胶囊（如 `提及：` `[@阿杰]` `[@小林]`），点击一键插入到输入框。

3. **话题内实时活动态展示**
   - 当本话题参与的 Agent 处于 `thinking` / `running_tool` / `waiting_local_approval` 时，在 `ThreadPane` 消息流底部同步展示该 Agent 的状态条（复用现有活动态样式），避免用户在话题面板里发完追问后看不到 Agent 正在干活。

### 5.3 基础 Markdown 渲染补齐（`packages/client-ui/src/client/components/MessageContent.tsx`）

在不引入重型第三方 Markdown 库的前提下，扩展现有 `tokenizeInline` 与块级解析：
- 行内支持：`**粗体**`、`*斜体*`、`[链接文本](https://...)`（仅允许 `http:` / `https:` 协议，防 `javascript:` XSS）、`` `行内代码` ``、`@handle`、`task-N`；
- 块级支持：代码块（已有）、无序/有序列表行缩进与轻量间距。

### 5.4 国际化（`packages/client-ui/src/client/i18n.ts`）

所有新增文案同步维护 `zh` 与 `en`（英文句首大写）：
- `threadReplyCount`：`条回复` / `replies`
- `threadAutoWakeHint`：`将自动唤醒` / `Will wake`
- `threadAutoWakeMuted`：`本次不自动唤醒` / `Silent reply`
- `threadAutoWakeRestore`：`恢复` / `Restore`
- `threadQuickMentionPrefix`：`提及：` / `Mention:`

---

## 六、边界情况、兼容性与安全考量

| # | 边界场景 | 预期行为 |
| :---: | :--- | :--- |
| 1 | **根消息同时 `@小林 @阿杰`**，两者并发回复 | Hub 先查 `threads WHERE root_message_id = ?`，先到者建串，后到者复用同一 `threadId`；两者回复均落入同一话题，不丢消息。 |
| 2 | **单 Agent 话题中，人类发 `@chishan 你怎么看`**（显式 `@` 另一位人类） | `mentionedActors.length > 0`（含 `@chishan`），因此**不触发**隐式唤醒 Agent，避免打扰 Agent 和浪费 Token。 |
| 3 | **单 Agent 话题中，该 Agent 已被禁用或离线 / 超预算** | 已禁用（`enabled = 0`）不计入活跃参与 Agent，不写唤醒；离线仍按原离线唤醒机制落库等上线；超预算由 `AgentBridge` 拦截并上报 `budget_paused`。 |
| 4 | **话题状态为 `resolved` 时人类继续回复** | 允许继续回复并按相同规则唤醒（不强制静默改 `status`，避免破坏单指令单 `seq` 约束；用户可随时点击「重新打开」）。 |
| 5 | **防无限循环安全边界** | 隐式唤醒（`thread_reply`）**严格仅限 `caller.kind === 'human'`**。Agent 发出消息永远不会触发隐式唤醒，Agent 间协作继续受显式 `@` + `maxAgentHops` 熔断保护。 |
| 6 | **运行中 `steer` 跨话题消息** | `AgentBridge` 仍通过信封明确标注每条消息的 `threadId` 与 `messageId`；模型若需在同一轮回复多个不同话题，可显式传 `thread_id` / `reply_to_message_id`。 |
| 7 | **老版本节点 / 老数据库兼容** | `WakeView.triggerMessageId`、`message.send.suppressImplicitWake`、`room_send_message.post_to_channel` 均为可选字段；老 Hub 数据库在 `initHubSchema()` 自动完成幂等迁移。 |

---

## 七、分阶段实施与测试验证计划

### 实施顺序（3 个独立可验证的阶段）

1. **Phase 1：自动进话题核心闭环（Protocol + Hub + AgentBridge + Tools）**
   - `protocol`：`WakeReasonSchema`、`WakeViewSchema`、`CommandActionSchema` 扩展；
   - `host/hub`：`uq_threads_root_message` 索引与迁移、`replyToMessageId` 复用已有 Thread、`pending_wakes` 存 `trigger_message_id`；
   - `host/bridge` & `compat.ts`：分桶改 `threadId ?? triggerMessageId ?? channelId`、信封加 `messageId`、`ClaimedTurnContext` 加 `triggerMessageId`、`room_send_message` 实现 6 级路由矩阵与 `post_to_channel`、更新 `room:policy`。
2. **Phase 2：话题续聊与 UI 体验闭环（Hub 隐式唤醒 + Client UI）**
   - `host/hub`：实现单 Agent 话题 `thread_reply` 隐式唤醒与 `suppressImplicitWake`；
   - `client-ui`：主频道话题摘要预览条、抽离 `MentionPicker` 接入 `ThreadPane`、隐式唤醒提示芯片与多 Agent 快捷 `@` 胶囊、话题内活动态、双语 i18n。
3. **Phase 3：消息可读性打磨（Client UI）**
   - `client-ui`：`MessageContent.tsx` 补齐 `**粗体**`、`*斜体*`、安全链接与列表渲染。

### 测试与验证计划

- **单元测试（`pnpm test`）**：
  - `packages/protocol`：新增可选字段与 `thread_reply` Schema 校验与向后兼容测试；
  - `packages/host`（Hub）：
    - 两条回复并发使用同一 `replyToMessageId` → 仅建 1 个 Thread，两条回复共享同一 `threadId`；
    - 单 Agent 话题人类无 `@` 回复 → 产生 `thread_reply` 唤醒；
    - 单 Agent 话题人类传 `suppressImplicitWake: true` → 不唤醒；
    - 单 Agent 话题人类显式 `@另一人类` → 不唤醒 Agent；
    - 多 Agent 话题人类无 `@` 回复 → 不隐式唤醒；
    - Agent 在单 Agent 话题内发无 `@` 消息 → 不触发任何隐式唤醒；
    - 存量 SQLite 数据库迁移幂等性测试；
  - `packages/host`（AgentBridge & Tools）：
    - 频道根消息 `@Agent` → `room_send_message({ message })` 自动携带 `replyToMessageId` 并落入话题；
    - 频道根消息 2 秒内两条不同消息 `@同一Agent` → 分成两个独立 bucket，各自回对应话题；
    - 显式 `post_to_channel: true` 或跨频道指定 `channel` → 发到目标频道根流；
  - `packages/client-ui`：
    - `analyzeThreadWakeState` 纯函数覆盖单 Agent / 多 Agent / 草稿含 `@` / 禁用 Agent；
    - `MessageContent` Markdown 渲染与 XSS 链接过滤单测。
- **全量构建与端到端回归**：
  ```sh
  pnpm run build
  pnpm run typecheck
  pnpm test
  ```
  并回归 `scripts/verify-p1-multiplayer-e2e.mjs` 与 `scripts/verify-m6-ui-playwright.mjs`（补充主频道 `@Agent` → 自动进话题摘要条 → 点开 `ThreadPane` 无 `@` 追问的端到端断言）。
