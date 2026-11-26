# `dsh-multiplayer` L2 设计评审报告（含 L0 / L1 一致性复核）

> **评审对象**：`docs/design/L2-interfaces.md`（v1），交叉核对 `docs/design/L1-domain-and-protocol.md`（v6）、`docs/design/L0-architecture.md`（v2.5）及 `deepseek-harness` 源码（`4b399c3`）
>
> **结论**：L2 的模块边界（`RoomManager` / `RoomHub` / `hub-worker` / `RoomNode` / `AgentBridge` / `compat.ts`）、与 DSH `team_task_*` 同构的 `room_*` 工具设计以及 P0 验证矩阵整体扎实；但对照 DSH 源码与 L0/L1 逐条核查后，发现 **4 项 DSH 运行时契约偏差**、**4 处 L1↔L2 协议缺口**、**1 项包命名分裂**与 **5 项细节不一致**。全部修正已在本轮同步合入 L0 v2.6、L1 v6.1 与 L2 v2。

---

## 一、DSH 源码契约问题（L2 内部）

### 1. `[High]` `tools/pre-execute` 字段名错误与 `waiting_local_approval` 状态卡死风险

- **现象**：
  1. L2 v1 §2.9 写了 `broadcastActivity('waiting_local_approval', exec.toolName)`；但 [`packages/core/tools/src/contracts.ts:177`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/contracts.ts#L177) 中 `ToolExecution` 的工具名字段是 `exec.name`，没有 `toolName`。
  2. L2 v1 §2.9 写“`tools/post-execute` 时广播回 `running_tool` 或 `thinking`”。核查 [`packages/core/tools/src/pipeline.ts:200-231`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/pipeline.ts#L200-L231) 与 [`407-494`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/pipeline.ts#L407-L494)：
     - `serviceAsk()` 在 `prepare()` 阶段完成本机审批，随后才进入 `dispatch()` 执行工具主体。若等到 `tools/post-execute` 才更新状态，主人点“允许”后工具执行期间（例如长耗时 `bash`）房间里会一直错误显示“等待审批”；
     - 若调用在 `prepare` / `dispatch` 触发取消或包装异常走 `final-result` 分支，`complete()` 会直接跳过 `tools/post-execute`，导致状态永远卡在 `waiting_local_approval`，而 `tools/result`（`emit`）保证在所有出口触发。
  3. 同时，L0 v2.5 §三 与 L1 v6 §7.8 仍写“在 `tools/pre-execute` 内调用 `ctx.approval.request()`”，与 L2 v1 §2.9 返回 `{ kind: 'ask' }` 交由 `serviceAsk` 原生处理不一致（若手动调 `request()` 再返回 `ask` 会双重弹窗）。
- **修正**：
  - 改为四段状态驱动：`tools/pre-execute`（返回 `{ kind: 'ask' }` 时发 `waiting_local_approval`，参数用 `exec.name`）→ `tools/execute`（进入实际执行时发 `running_tool`）→ `tools/result`（全出口收尾，若 `agent.status === 'running'` 则回 `thinking`）→ `agent/status`（`idle` 时发 `idle`）。
  - 同步把 L0 §三 与 L1 §7.8 的审批描述统一为返回 `PreToolDecision` `{ kind: 'ask' }`。

### 2. `[High]` `causeSeqs` 误用不存在的 Cordis 事件 `turn/end`，且多轮排队唤醒存在串轮次竞态

- **现象**：
  1. L2 v1 §2.7 写“每轮 `causeSeqs` 集合在 `turn/end` 时清空”。核查 [`packages/core/agent/src/runtime-types.ts:275-432`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent/src/runtime-types.ts#L275-L432)：Cordis 上没有 `'turn/end'` 事件，`turn/end` 是持久化 `SessionEvent`（通过 `ctx.on('session/event', ...)` 监听）。
  2. 若在 `deliver()` 入队时就把 `triggerSeq` 放入共享集合、在上一轮 `turn/end` 清空：当两个不同 Thread 的唤醒先后以 `followup` 排入 `next-turn` 时，第一轮结束会误清空第二轮尚未执行的 `causeSeqs`（导致因果跳数 `hop` 归零、熔断失效），或把两轮的 `hop` 混在一起。
- **修正**：
  - 将 `room-message` 与 `room-notice` 的 `MessageSource` 字段升级为 `triggerSeqs: readonly number[]`（覆盖 2 秒窗口合并后的多条唤醒序号，同步更新 L1 §7.4）；
  - 监听 [`agent/inbox/claimed`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent/src/runtime-types.ts#L329)（消息真正被某轮 `turn` 从收件箱认领时触发），按 `turn` 编号记录本轮实际认领的 `triggerSeqs`，在 `session/event` 收到 `turn/end` 时清理该轮记录。人类在专用 Session 直接输入的消息没有 `room-*` 来源，`causeSeqs` 自然为空（`hop = 0`）。

### 3. `[High]` Host 插件漏声明 `sessionPersistence` 依赖，且 `/room join` 默认会把 `#psk` 写入会话日志

- **现象**：
  1. [`packages/core/agent/src/index.ts:209`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent/src/index.ts#L209) 明确规定调用 `ctx.agents.resume()` 的插件必须注入 `sessionPersistence`，而 L2 v1 §2.1 的 `inject.required` 漏掉了 `'sessionPersistence'`；新建 Session 也未注入可选的 `agentDefaultModel`（参考 `experimental/webhook/src/session.ts:58`）。
  2. [`packages/interaction/commands/src/index.ts:74`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/interaction/commands/src/index.ts#L74) 中 `CommandDefinition.recordInput` 默认是 `true`。用户若输入 `/room join dshm://...#<psk>`，原始输入连同 `#psk` 会被明文写入 Session `.jsonl` 日志，违反 L1 §1.3 的密钥剥离原则。
- **修正**：
  - `inject.required` 增加 `'sessionPersistence'`，`inject.optional` 增加 `'agentDefaultModel'`；
  - `/room` 命令注册时显式设置 `recordInput: false`。

### 4. `[High]` 前端插件 `dsh.client` 外部模块规则与跨包 Slot 注册方式偏差

- **现象**：
  1. [`packages/client/AGENTS.md:40, 81-86, 163`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/AGENTS.md#L81-L86) 规定：功能插件严禁将其他客户端功能插件列入 `dsh.client.external`（`PLATFORM_MODULES` 已隐式外部化，跨插件只用 `import type` 与 Cordis 服务注入，如 `ui-schedule/package.json` 完全不写 `dsh.client.external`）。L1 v6 §八 误写了“写入 `dsh.client.inject` 与 `dsh.client.external`”，且漏了 `@deepseek-ai/dsh-client-connection`。
  2. [`packages/client/AGENTS.md:164`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/AGENTS.md#L164) 要求向宿主其他包拥有的 Slot 注册组件时必须通过 `ctx.slots.inject(slotName, () => ctx.slots.register(...))` 等待声明就绪，不能裸调 `ctx.slots.register(...)`；L2 v1 §4 未写出浏览器插件的 `inject` 服务列表与 `slots.inject` 约定。
- **修正**：
  - 修正 L1 §八：移除错误的 `dsh.client.external` 要求，`dsh.client.inject` 补上 `@deepseek-ai/dsh-client-connection`，并写明 `package.json` 必须导出 `./client`；
  - 在 L2 §4.1 明确客户端 Cordis `inject`（`['slots', 'locale', 'connection', 'layout', 'sidebarRightTabs', 'sidebarRight']`）及 `ctx.slots.inject(...)` 包装要求。

---

## 二、L2 与 L1 / L0 的跨层不一致与协议缺口

### 5. `[High]` 跨机协议与本机浏览器通道存在 4 处缺失帧

对照 L2 的模块方法、工具参数与界面操作，核查 L1 §5.2 与 §5.4 发现 4 处闭环缺口：

| 编号 | 缺口 | 影响 | 修正方案（同步写入 L1 v6.1 与 L2 v2） |
| :--- | :--- | :--- | :--- |
| **5a** | 成员节点无上行瞬态帧上报 `agent.activity` | `PushFrame` 只有 Hub→成员方向，`WorkerToMain` 只收 `SyncFrame \| CommandFrame`，成员本机 Agent 的审批等待、工具执行、预算暂停状态无法不落盘同步给房间 | 新增 `ClientEphemeralFrame`（`{ kind: 'ephemeral'; state: { type: 'agent.activity'; ... } }`），`WorkerToMain` 支持转发该帧，Hub 校验 Actor 归属后内存广播，不写 SQLite |
| **5b** | `CommandFrame` 无法创建或结案 `Thread` | L1 有 `threads` 表、L2 有 `ThreadPane`，但 `message.send` 只能传已有 `threadId`，没有任何指令能基于频道根消息创建新 Thread 或切换 `open/resolved` | `message.send` 增加可选 `replyToMessageId?: MessageId`（目标根消息尚无 Thread 时自动建串并在 `ack.data` 返回 `threadId`）；新增 `{ type: 'thread.set_status'; threadId: ThreadId; status: 'open' \| 'resolved' }` |
| **5c** | `history.page` 与 `search.messages` 参数比 `room_read_messages` 窄 | L2 `room_read_messages` 允许省略 `before_seq`（读某 Thread 或频道最新消息），也允许在指定 `thread_id` 内用 `before_seq` 翻页搜索；L1 `history.page.beforeSeq` 却是必填，`search.messages` 无 `threadId?` / `beforeSeq?` | L1 §5.2 将 `history.page.beforeSeq` 改为可选，并为 `search.messages` 补上 `threadId?: ThreadId` 与 `beforeSeq?: number` |
| **5d** | `/multiplayer/ws` 缺少 `registry.result`、房间激活帧与管理动作帧 | 浏览器发 `registry.*` 请求拿不到返回值（如新邀请串）或错误原因；L2 §4.3 要求“只向当前打开的房间推完整流”却没有切换当前房间的上行帧；且缺少解绑 Agent、建/废邀请、踢人的上行帧 | L1 §5.4 下行增加 `registry.result` 与 `bindings.updated`；上行增加 `room.set_active`、`registry.unbind_local_agent`、`registry.invite_create`、`registry.invite_revoke`、`registry.node_kick` |

### 6. `[Medium]` 合并 `cli` 与 `bundle`，消除 `dsh-multiplayer` / `dsh-multiplayer-bundle` 命名分裂

- **现象**：L0 写安装命令是 `dsh plugin --profile web add dsh-multiplayer`，L2 v1 §1.1 为避开 npm 同名冲突把安装包改成了 `dsh-multiplayer-bundle`。
- **源码核实**：检查 [`packages/boot/plugin-manager/src/operations.ts:81-118`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/plugin-manager/src/operations.ts#L81-L118) 与 [`packages/boot/app-boot/src/profile.ts:50-65`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/app-boot/src/profile.ts#L50-L65)，外部插件包只要声明有效的 `dsh.bundle.patch` 即可被 `dsh plugin add` 识别，**完全允许同一个 `package.json` 同时声明 `bin` 与 `dsh.bundle`**（DSH 禁止功能包带 `bin` 的门禁仅针对其仓内 `@deepseek-ai/*` 包）。
- **修正**：将 `packages/cli` 并入 `packages/bundle`（包名统一为 `dsh-multiplayer`），同时提供 `npx dsh-multiplayer host/join` 与 `dsh plugin --profile web add dsh-multiplayer`，仓库精简为 5 个包，L0 与 L2 完全一致。

---

## 三、其余细节修正

1. **每日 Token 预算的数据源（L2 §2.3 / §2.7）**：明确监听 `session/event` 中属于目标专用 Session 的 `assistant/message` 与 `assistant/attempt` 事件，累加 `event.data.usage`（[`packages/core/session/src/types.ts:362`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/session/src/types.ts#L362)），按 UTC 自然日清零。
2. **断线时的工具错误文案（L2 §3.1）**：L2 v1 对所有工具统一返回 `room is offline; your message was not sent`，在调用 `room_task_list` 等非发消息工具时表意错误；改为通用 `room is offline; reconnect before calling <tool>`（仅 `room_send_message` 保留 `your message was not sent`）。
3. **`room_list_members` 活动态映射（L2 §3.2）**：明确协议层的 `thinking` 与 `running_tool` 在模型侧输出时统一映射为 `running`（离线节点映射为 `offline`），与 L1 §7.3 对齐。
4. **桌面版验证（V3）机制核实与限制说明（L2 §5.2）**：核查 [`apps/desktop/src/main.ts:831`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/apps/desktop/src/main.ts#L831) 与 [`apps/desktop/README.md:40-44, 150`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/apps/desktop/README.md#L40-L44)，确认桌面版虽然文档 URL 是 `dsh-app://app/`，但注入了 `__DSH_TRANSPORT__.streamBaseUrl` 且由 Electron 自动附带 `dsh-desktop-session` Cookie，因此 `ctx.connection.openWebSocket('/multiplayer/ws')` 在桌面版原理上完全打通；同时在 V3 注明桌面版 `desktop` profile 必须在退出桌面应用后使用桌面版自带的 `dsh` CLI 安装插件（npm 版 `dsh` 无法修改该 profile）。
5. **报告编号顺延（L2 §5）**：本报告占用 `docs/reviews/06-L2-review.md`，P0 实测报告路径更新为 `docs/reviews/07-P0-report.md`。
