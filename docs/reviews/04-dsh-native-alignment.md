# DeepSeek Harness 原生「身份、发现、协同」机制核查与架构对齐报告

这一刀问在了最关键的命门上。我刚把 `deepseek-harness` 源码中负责智能体身份、发现与协同的 5 个核心包（`subagent`、`tool-subagent-control`、`agent-team`、`tool-agent-team`、`system-prompt`）以及官方内部架构决策笔记 [`2026-10-15-agent-teams-as-subagents.md`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/.agents/notes/implemented/architecture/2026-10-15-agent-teams-as-subagents.md) 全部翻了一遍。

**核心结论**：
1. **为什么不能直接用内置 `subagent / agent-team` 做跨机多人？** 因为官方源码将它们严格限定在 **「单机、单进程、同一棵父子派生树（`rootOf(agent)` 相同）、共享同一份本地工作目录」** 内；官方笔记第 31 行甚至专门写了注释：*“跨独立父树的 Pluggable address books 暂不内置，留待跨父树协作场景扩展”*——这证明我们做跨树/跨机的 Room 层**不是重复造底座，而是精准填补官方留白**。
2. **但是！我们上一版 L1（v4）在每个本地 Agent 的「身份注入、花名册发现、唤醒投递、等待原语、任务工具命名」上，确实与 DSH 原生机制存在 4 处直接冲突或重复建设！** 如果不改，既会打爆 DeepSeek 模型的 KV Cache，还会让模型调错工具、甚至让内置的等待工具死锁。

---

## 一、 DSH 官方源码是怎么做身份、发现与协同的？

| 维度 | DSH 官方源码实现位置 | 官方核心设计策略（精髓） |
| :--- | :--- | :--- |
| **1. 自我身份** | [`tool-subagent-control/src/index.ts:86-123`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent-control/src/index.ts#L86-L123) | 用 **`ctx.systemPrompt.context({ name: 'subagent:identity', required: true })`**（而非 `section`！）注入极短静态身份（根固定叫 `"lead"`，子节点叫 `"reviewer"`）。只有文本变化才在历史末尾追加快照，**绝不污染 System Prompt 头**。 |
| **2. 同伴发现** | [`tool-subagent-control/src/list-agents.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent-control/README.md#L60-L63) | **严禁把同伴列表和运行状态塞进提示词！** 统一通过并发安全只读工具 `list_agents({})` 按需拉取 `<name> [<status>] — <description>`，结果追加在对话尾部，**100% 保护 KV Cache 前缀**。 |
| **3. 发信与唤醒** | [`subagent/src/continuation-messages.ts:49-76`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/continuation-messages.ts#L49-L76) | **运行中走 `steer`（进 `next-step` 收件箱），空闲时才启动新 Turn（`followup` / 冷恢复 `resume`）**。消息源严格区分：同侪来信用 **`form: 'relay'`**（前缀 `Agent <name> sent a message:`），系统结算状态才用 **`form: 'notice'`**。 |
| **4. 协同等待** | [`tool-subagent-control/src/wait-agent.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent-control/README.md#L54-L57) | 内置 **`wait_agent({ timeout_ms })`** 工具，专门阻塞监听调用者自己的 **`next-step` 收件箱**。一旦同伴回信经 `steer` 入箱，`wait_agent` 立即解除等待，在同一轮 Turn 下一步直接拿到回复继续干活！ |
| **5. 共享任务板** | [`tool-agent-team/src/index.ts:112-235`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/team/tool-agent-team/src/index.ts#L112-L235) | 静态规则放 `ctx.systemPrompt.section({ name: 'team:policy' })`（全员一字不差）；工具拆为 **`team_task_create / list / get / update`** 四个 `snake_case` 工具；**底层存 `SessionId`，但给模型看的入参出参全部替换成可读名字 `owner`**，并自动派生 `ready` 与 `writeScopeWarnings`。 |
| **6. 角色预设** | [`preset/agent-preset-registry`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/subsystems/core.md#L577-L680) + [`persona`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/preset/persona/README.md) | 通过 `ctx.agentPresets.mount(agentCtx, presetId)` 直接复用用户已配置好的角色人设、技能与工具组合。 |

---

## 二、 检视我们上一版 L1（v4）：抓出的 4 处冲突与重复建设

### ❌ 冲突 1：把动态花名册（含 `online/offline`）塞进系统提示词 —— 彻底击穿 KV Cache！
* **问题**：v4 第 7.1 节把全房间成员及 `[online]` 在线状态拼进了系统提示词。只要房间里任何同事合上笔记本或新挂一个 Agent，所有 Agent 的提示词前缀立刻失效重算，Token 成本暴涨且首字延迟变慢。
* **对齐修正**：完全照搬 DSH 原生三层分离——
  1. **静态协作规范** ➔ `ctx.systemPrompt.section({ name: 'room:policy' })`（常量字符串，全房间所有 Agent 完全一致，永不变更）；
  2. **自身房间身份** ➔ `ctx.systemPrompt.context({ name: 'room:identity', required: true, interpolate: false })`（只写本 Agent 自己的 `@handle`、所属房间名与人类主人 `@owner`，静态稳定）；
  3. **动态花名册与在线状态** ➔ 移出提示词，改为对齐 `list_agents` 的只读并发安全工具 **`room_list_members({})`**（`isConcurrencySafe: () => true`），按需拉取最新成员、职责简介、归属主人与在线/忙碌状态！

### ❌ 冲突 2：原生 `subagent:identity`（“你叫 `lead`，用 `send_message`”）与房间身份打架，还会出现双任务板撞车！
* **问题**：每个绑定到房间的本地专用 Session 本身是一棵根 Session，DSH 默认会注入 `Your name is "lead"... To message other agents, use send_message / list_agents`。
  * 如果不明确消歧，`@a1-fe` 想呼叫房间里的 `@b1-api` 时，极易顺手调用内置的 `send_message({ agent: "b1-api" })`，直接撞上 `AGENT_NAME_NOT_FOUND` 报错！
  * 同时，如果用户在该 Session 误开了内置单机 `Use Agent Teams`，模型会同时看到 `team_task_*` 和 `room_task_*` 两套任务工具，彻底混乱。
  * 反过来，我们又**应该保留** `@a1-fe` 在本机内部调用 `subagent` 派生自己的本地子工兵（如 `explorer`、`test-runner`）的能力！
* **对齐修正**：
  1. **两层作用域显式消歧**：在 `room:identity` 中明确告知模型：
     * **对内（本机子工兵树）**：你是本机工作区的 `"lead"`，`subagent / list_agents / send_message` 仅用于调度你**本机内部派生的一次性/辅助子 Agent**；
     * **对外（跨机多人房间）**：你在房间 `<roomName>` 中的唯一对外身份是 `"@a1-fe"`（主人 `"@alice"`），寻找和联系房间内其他人类或队友 Agent（如 `@b1-api`）**必须使用 `room_list_members` 与 `room_send_message`**。
  2. **自动关闭单机重复任务板**：在房间专用 Session 上强制保持单机 `agentTeams` 关闭（`ctx.agentTeams?.setEnabled(agent, false)`），确保模型只看到唯一的房间共享看板 `room_task_*`。

### ❌ 冲突 3（最大白嫖机会！）：一律用 `followup` 唤醒导致内置 `wait_agent` 死锁，且用错了 `form: 'notice'`！
* **问题**：
  1. v4 在目标 Agent 运行时把新唤醒拦在外面排队，等 `idle` 再调 `agent.followup()`（进 `next-turn` 队列）。但如果 `@a1-fe` 在房间问了 `@b1-api` 一个接口问题后调用 DSH 内置的 **`wait_agent`** 等待回信——因为 `wait_agent` 只监听 `next-step` 收件箱（`steer`），`@a1-fe` 会硬生生卡死到超时！
  2. v4 把所有房间消息都标成了 `form: 'notice'`（在 DSH 控制台里会被折叠成一行灰色小字系统日志，而不是正常的对话消息）。
* **对齐修正（零重复建设直接复用 `wait_agent`！）**：
  1. **对齐 `ctx.subagents.sendMessage` 的双态投递**：
     * 目标专用 Session 处于 **`running`** 时 ➔ 直接调用 **`agent.steer(message)`** 投入 `next-step` 收件箱！这样 `@a1-fe` 发出 `@b1-api` 消息后，**直接调用 DSH 内置的 `wait_agent({ timeout_ms: 60000 })` 就能原地等跨机队友回信**，对方一回信毫秒级唤醒下一步，我们连 `room_wait` 工具都不用重复造！
     * 目标专用 Session 处于 **`idle`（或未加载）** 时 ➔ `ctx.agents.resume(...)` + **`agent.followup(message)`** 开启新 Turn。
  2. **对齐 `ContextFormed` 消息形态**：
     * 人类或队友 Agent 发来的房间消息使用 **`form: 'relay'`**（文本前缀对齐官方 `continuation-messages.ts`：`Room teammate @a1-fe (agent of @alice) sent a message in #api [thread th_12]: ...`）；
     * 纯任务状态/系统提醒使用 **`form: 'notice'`** + `boundContextSummary(summary)`。

### ❌ 重复建设 4：任务工具与角色预设未复用官方同构设计
* **对齐修正**：
  1. **复用 `ctx.agentPresets`**：绑定本地 Agent 进房时，直接支持选择本机已有的任意 DSH `agentPreset`（复用 `@deepseek-ai/dsh-persona`、模型选择与技能配置），无需重造一套 Agent 人设配置器。
  2. **任务工具 1:1 镜像 `tool-agent-team`**：将原本自创的 `task.transition` 拆解对齐为 DeepSeek 模型最熟悉的 **4 工具标准签名**：`room_task_create`、`room_task_list`、`room_task_get`、`room_task_update`（统一 `snake_case` 参数、紧凑 JSON 输出、自动计算 `ready` 与 `writeScopeWarnings`；模型侧入参出参全部用可读 `handle` 如 `"b1-api"` 隐藏内部 `ActorId`，与官方 `withOwnerName` 完全同构！）。

---

## 三、 重构后的「DSH 原生能力 vs `dsh-multiplayer` 扩展层」分工总表

| 能力模块 | 直接复用 DSH 原生（零重复建设） | `dsh-multiplayer` 仅做的跨机薄扩展 |
| :--- | :--- | :--- |
| **Agent 实例生命周期与模型路由** | `ctx.agents.create / resume`、`agent.model`、`ctx.workspaceRegistry` | `bindings.json` 维护 `(roomId, actorId) -> sessionId` 映射 |
| **Agent 人设与技能装配** | `ctx.agentPresets` + `@deepseek-ai/dsh-persona` | 额外补充一句 `roleSummary` 供房间通讯录展示 |
| **本机内部子工兵拆解** | `@deepseek-ai/dsh-subagent` (`subagent` / `list_agents` / `send_message`) | 不拦截、不重造，`A1` 内部仍可派本地子 Agent 干活 |
| **跨机同步等待回信** | **直接复用 `@deepseek-ai/dsh-tool-subagent-control` 的 `wait_agent`！** | 运行中来信走 `agent.steer()` 喂入 `next-step` 触发唤醒 |
| **提示词与 KV Cache 管理** | `ctx.systemPrompt.section`（静态规则）+ `ctx.systemPrompt.context`（自身身份） | 注册 `room:policy` 与 `room:identity`，绝不塞动态在线列表 |
| **跨机成员发现与群聊** | 复用 `form: 'relay'` / `form: 'notice'` 日志投影规范 | 提供 `room_list_members`、`room_read_messages`、`room_send_message` |
| **共享任务看板** | 复刻 `dsh-tool-agent-team` 的 4 工具 Schema、`handle` 映射与 `writeScopeWarnings`（并关闭该 Session 本地 `agentTeams` 防重） | 升维到底层跨机 SQLite Hub，扩充 `handoff` 与 `review` 动作 |
| **安全沙箱与人工审批** | `setSandboxMode`、`setApprovalPolicy`、`tools.restrict`、`ctx.approval.request` | `tools/pre-execute` 拦截跨范围写与命令，同步房间等待状态条 |
