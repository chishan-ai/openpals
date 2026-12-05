# OpenPals Agent 详情页与能力体系设计（Agent Detail Page v1.1）

> **状态**：v1.1（Phase 1 跨包实现与全量构建/类型检查/87 项测试已通过验收）  
> **Figma 设计稿**：[07 · Agent 详情页与能力体系 — 主人 5-Tab 治理台 & 队友 3-Tab 只读名片 (`62:199`)](https://www.figma.com/design/aH3zy85NBjrETlCFXo6BKF?node-id=62-199)  
> **涉及包**：`openpals-protocol`、`openpals-host`、`openpals-client-ui`  
> **DSH 基线**：`dsh >=0.2.2-0 <0.3.0-0`（参考 `.dsh-commit` `4b399c3`）  
> **关联文档导航**：
> - 上层总览：[L0 顶层架构（`L0-architecture.md` v2.8）](L0-architecture.md) — 对应第六节「Agent 模型与安全规则」
> - 领域与协议：[L1 领域模型与协议（`L1-domain-and-protocol.md` v6.10）](L1-domain-and-protocol.md) — 对应 §2 本机文件（`bindings.json`）、§3.2 `actors` 表、§5.2 `actor.upsert_agent` 指令、§5.4 本机浏览器通道 `/openpals/ws`、§7.2 提示词注入与 §7.8 权限
> - 模块与界面：[L2 模块接口与控制台界面（`L2-interfaces.md` v3.12）](L2-interfaces.md) — 对应 §2.2 / §2.7 / §2.8 Host 接口与 §4.2 控制台组件树
> - 工作空间与执行：[工作空间与生命周期设计（`workspace-and-lifecycle.md` v1.1）](workspace-and-lifecycle.md) — 承接其四层正交模型（`LocalRepoMount` / `Agent Identity` / `ExecutionRun`）、`MEMORY.md` 与内嵌审批/`ExecutionDrawer`
> - 对话与话题：[对话流与话题协作设计（`conversation-and-threading.md` v1.0）](conversation-and-threading.md) — 承接话题内回复与 `@mention` 唤醒交互
> - 开发计划：[开发实施计划（`development-plan.md` v1.2）](development-plan.md)
> - 文档总索引：[docs/README.md](../README.md)

---

## 一、背景与设计目标

### 1.1 现状问题

目前在 OpenPals 中创建一个本机私有 Agent 后，它只存在于两处极简列表项中：
- 左侧 `RoomSidebar`：「我的本机 AGENT」下的单行卡片（`@handle`、角色简述、状态、`查看执行`、`移除`）；
- 右侧 `MemberPanel`：「本机与队友私有 AGENT」下的只读信息卡片（`@handle of @owner`、空闲状态、本机路径、今日 Token 消耗）。

随着 OpenPals 演进到四层正交模型（`workspace-and-lifecycle.md` v1.1），Agent 已经从“临时挂在目录上的后台会话”升级为**跨任务持久的数字队友（Persistent Digital Teammate）**。当前缺失独立 Agent 详情页导致以下核心问题：

1. **队友缺乏协作锚点**：队友无法了解某个 Agent 的职责边界、已启用的技能（Skills）、适合怎样 `@` 它、以及它最近负责了哪些任务和频道讨论。
2. **主人缺乏统一治理工作台**：Agent 的人设与补充指令（Instructions）、技能（Skills）、工具边界、持久记忆（`MEMORY.md`）、可访问仓库（`allowedRepoKeys`）、安全审批模式、运行实例（`Lobby Run` / `Task Run`）与 Token 预算分散在不同弹窗/抽屉或根本没有 UI 入口。
3. **能力扩展无处承载**：DSH 生态中核心的 **Skills（`SKILL.md`）**、**Tools/MCP 透视**、**结构化指令** 与 **可编辑透明记忆** 尚无法在 OpenPals 内按 Agent 维度进行查看与装配。

### 1.2 设计目标与原则

1. **独立的 Agent 详情页（主工作区视图）**：点击任意 Agent（本机、队友私有或房间常驻）在中间主区域打开结构化详情页，而非挤在窄抽屉或表单弹窗中，提供充裕的空间承载多 Tab 浏览、Markdown 记忆编辑、Skills 管理与执行/Diff 查看。
2. **双视角严格隔离（Owner View vs Teammate View）**：
   - **主人视角**（本机私有 Agent 的主人，或房间常驻 Agent 的队长）：完整拥有配置、Skills 装配、私有 `MEMORY.md` 编辑、执行流/Diff/审批与预算控制权。
   - **队友视角**（查看他人的私有 Agent）：仅展示**经主人显式声明或房间内已产生的协作信息**（名片、对外技能标签、示例提问、任务与发言动态、房间共享记忆），**绝不泄露本机路径、私密 Prompt、本机 `MEMORY.md`、审批参数或 Token 预算**。
3. **复用 DSH 原生能力，克制不做重型平台**：遵循 `L0` 约束，复用 DSH 的 `agentPresets`、默认模型选择、全局/MCP 工具注册与 `SKILL.md` 规范；不另造可视化工作流画布、云端虚拟机或外网 IM 网关。
4. **保持四层正交边界**：本机物理目录仍归属房间级 `LocalRepoMount`（L2），Agent 详情页（L3）只管理 `allowedRepoKeys` 引用与聚合展示名下 `ExecutionRun`（L4）。

---

## 二、Agent 能力全景与 OpenPals 系统化取舍

综合主流协作与个人 Agent 竞品（Hilos、Raft、Devin、Muse、Grok Bot、OpenClaw、Gumloop、Notion Custom Agents、Retool 等）的实践，下面对 Agent 的 **12 个能力域** 进行系统盘点，并结合 OpenPals 架构特点给出明确取舍：

| # | 能力域 | 行业典型能力 | OpenPals 取舍决策 | 归属平面与可见性 | 阶段 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | **身份与在场状态（Identity & Presence）** | 头像/图标、Handle、角色简介、归属人、细粒度状态、快捷 `@` 与启停 | **必做**：升级辨识度头像（预设图标+色板）、职责简介、`capabilities` 标签、6 态实时状态（空闲/思考/执行工具/等主人审批/预算暂停/离线）与快捷操作 | 跨机共享（`actors` + 瞬态 `agent.activity`）；全员可见 | **Phase 1** |
| 2 | **人设与行为指令（Instructions & Persona）** | 角色预设、系统提示词、规则/边界/风格分区、示例提问 | **分层必做**：保留 DSH `agentPreset` 作为底座 + 新增本机私有的 `customInstructions`（支持规则/边界/风格引导）；对外同步精简的 `roleSummary` + `starterPrompts`（最多 6 条，方便队友一键 `@` 调用） | `customInstructions` 仅本机私有；`roleSummary` / `starterPrompts` 跨机共享 | **Phase 1** |
| 3 | **技能（Skills）** | Skill 发现、按 Agent 开关、`SKILL.md` 浏览/新建、团队共享 | **核心必做（轻量原生）**：<br>① 自动发现三类本机 Skills（Agent 专属 / 已挂载仓库 `.agents/skills` & `.claude/skills` / DSH 全局）；<br>② 支持按 Agent 勾选启用/禁用、查看 `SKILL.md` 正文、以及新建/编辑 Agent 专属 Skill；<br>③ 按「元数据索引进上下文 + 按需读全文」的渐进式披露注入，保护 Token 与 KV Cache；<br>④ 对外仅同步**已启用技能的名称与一句话简介**（`publishedSkills`），不传路径与脚本 | Skill 文件与开关仅本机私有；`publishedSkills` 跨机共享 | **Phase 1（发现/开关/预览/对外声明）→ Phase 2（在线新建编辑）** |
| 4 | **工具与 MCP（Tools & MCP）** | 工具白/黑名单、MCP Server 安装与 OAuth | **透视 + 裁剪（不重造 MCP 管理台）**：MCP 的安装、凭据与连接管理统一交给 DSH 宿主；Agent 详情页只读展示「房间协同工具 + 本机编码/MCP 工具」清单，并提供**按 Agent 禁用工具（`disabledTools`）**能力（如给评审 Agent 禁用 `bash`/`write`） | 仅本机主人可见与配置 | **Phase 1（只读透视 + 禁用列表）** |
| 5 | **记忆（Memory）** | 私有长期记忆、共享团队记忆、反思沉淀 | **双层透明记忆（必做）**：<br>① **本机私有记忆（`MEMORY.md`）**：在线查看/编辑/重置，跨 `Reset Session` 持久保留；<br>② **房间共享记忆引用**：展示本房间 `memory_docs` 中 `pinnedInPrompt = true` 的共享文档（全员可见，点击跳转） | 私有 `MEMORY.md` 仅主人可见可改；房间共享记忆全员可见 | **Phase 1** |
| 6 | **代码库与工作空间（Repos & Sandbox）** | 目录绑定、Worktree 隔离、文件读写边界 | **只做引用，不倒退耦合**：严格遵循 `workspace-and-lifecycle.md`，不把本地路径绑回 Agent；仅勾选 `allowedRepoKeys`（允许访问本房间哪些已挂载代码库，或设为「无代码纯讨论型」），附快捷入口跳转房间级「管理本机代码库挂载」 | 仅本机主人可见（队友不可见本机路径与目录结构） | **Phase 1** |
| 7 | **安全、自主度与审批（Autonomy & Guardrails）** | 自主度滑块、审批模式、写入保护 | **主权三档控制（必做）**：严守房间降权红线（永不允许 `danger-full-access` / 自动放行危险命令），提供清晰三档：<br>- `read_only`（纯只读：即使有任务也不可写文件/跑 bash）<br>- `standard`（推荐：Lobby 只读 + Task Worktree `writeScopes` 内可写，范围外写入与 `bash` 需主人审批）<br>- `strict`（严格：Task 内所有写入与 `bash` 均需主人审批） | 仅本机主人可见与配置 | **Phase 1** |
| 8 | **执行、产物与用量（Activity, Runs & Budget）** | 实时执行流、Diff、任务产出、Token 统计与预算、生命周期控制 | **聚合闭环（必做）**：<br>① 全员可见：名下任务卡片、关联 Git 分支/PR 链接、最近频道发言；<br>② 主人专属：复用 `ExecutionDrawer` 引擎聚合该 Agent 的 `Lobby Run` + 所有 `Task Run`（待审批置顶条、Live Stream、Git Diff、`Stop Turn`、`Reset Session`、`Cleanup Worktree`）+ 每日 Token 预算上限与今日进度条 | 协作动态全员可见；Run/Diff/审批/预算仅主人可见 | **Phase 1** |
| 9 | **模型与推理覆盖（Model & Reasoning）** | 按 Agent 指定模型与思考深度 | **轻量覆盖（延后至 Phase 2）**：Phase 1 默认继承 DSH 全局模型，详情页只读展示当前生效模型；Phase 2 支持按 Agent 覆盖 `provider / model / reasoningEffort` | 仅本机主人可见与配置 | **Phase 2** |
| 10 | **并发消息策略（Wake & Queueing）** | 运行中收到新 `@` 时打断还是排队 | **精细控制（延后至 Phase 2）**：Phase 1 沿用现有 `steer()` 策略；Phase 2 提供 `steer`（立即引导）vs `queue`（排队等待本轮结束）开关 | 仅本机主人可见与配置 | **Phase 2** |
| 11 | **1:1 调试入口（Sandbox Test）** | 独立 DM 私聊频道 | **克制取舍**：不在房间协议中引入第二套 DM 消息表；Phase 1 提供「在当前频道 `@它`」，Phase 2 可选提供「本机 Lobby 静默调试输入（仅本地可见，不发往房间）」 | 主人专属 | **Phase 2（可选）** |
| 12 | **定时触发 / 外网网关 / 离线评测（Routines / External Channels / Evals）** | Cron、Email/Slack/Telegram 网关、批量评测数据集 | **明确不做（Out of Scope）**：定时自动化由 DSH 左侧原生「自动化任务」承担；外网多通道网关与企业 BI 评测偏离 OpenPals 多人本地协作定位 | — | **Out of Scope** |

---

## 三、核心架构与双视角可见性模型

### 3.1 导航与视图拓扑

Agent 详情页嵌入在 `RoomWorkspacePage` 的**中间主工作区**，与 `ChannelView` 互斥切换，形成统一的三栏心智：

```mermaid
flowchart LR
    subgraph Sidebar["左侧栏 RoomSidebar"]
        Ch["频道列表 (#general, #api)"]
        MyAgents["我的本机 AGENT (@阿杰)"]
        Members["在线成员 (@小林2, ...)"]
    end

    subgraph Main["中间主区域 Main Pane（二选一）"]
        ChannelView["ChannelView (+ ThreadPane)"]
        AgentDetail["AgentDetailPage (详情页)<br/>Header + 5-Tab"]
    end

    subgraph Inspector["右侧 Inspector"]
        Tasks["任务看板"]
        MemberTab["成员（点击卡片跳详情页）"]
        ExecTab["本机执行（全局审批与 Run）"]
    end

    Ch -->|"切换频道"| ChannelView
    MyAgents -->|"点击 Agent"| AgentDetail
    Members -->|"点击 Agent"| AgentDetail
    MemberTab -->|"点击 Agent 卡片"| AgentDetail
    ChannelView -->|"点击消息中 @Agent 头像/名称"| AgentDetail
    AgentDetail -->|"点击 ← 返回 #频道 / 切频道"| ChannelView
```

- **状态保持**：进入 `AgentDetailPage` 仅更新前端视图态 `activeAgentId: ActorId | null`（不清空 `activeChannelId` 与 `activeThreadId`）；点击顶部 `← 返回 #频道` 或点击左侧任意频道即可无损回到原讨论位置。
- **与右侧 `ExecutionDrawer` 的关系**：
  - 右侧「本机执行」Tab 继续作为**跨 Agent 的房间级全局执行与审批汇总入口**（方便主人在频道聊天时同时盯多个 Agent 的待审批卡片）；
  - Agent 详情页内的「执行与审批」Tab 则**聚焦当前单个 Agent**，共享同一套底层组件（待审批卡片、Live Stream、Git Diff、Run 生命周期操作），避免重复实现。

### 3.2 双视角信息可见性矩阵（安全边界）

| 信息项 | 本机私有 Agent（主人） | 本机私有 Agent（队友） | 常驻公共 Agent（队长） | 常驻公共 Agent（普通队员） |
| :--- | :---: | :---: | :---: | :---: |
| 头像 / `@handle` / 显示名 / 状态 / 归属 | 读写 | 只读 | 读写 | 只读 |
| `roleSummary` / `capabilities` / `starterPrompts` | 读写 | 只读（可点击一键 `@`） | 读写 | 只读 |
| `publishedSkills`（对外声明的技能名与简介） | 勾选同步 | 只读 | 勾选同步 | 只读 |
| 协作动态（关联任务、GitRef、近期频道发言） | 只读 | 只读 | 只读 | 只读 |
| 房间共享记忆引用（`pinnedInPrompt`） | 只读跳转 | 只读跳转 | 只读跳转 | 只读跳转 |
| 本机 Skills 完整列表、`SKILL.md` 正文与开关 | 读写 | **不可见** | 读写（隔离目录） | **不可见** |
| `customInstructions`（完整私有补充指令） | 读写 | **不可见** | 读写 | **不可见** |
| `MEMORY.md`（本机私有长期记忆） | 读写 | **不可见** | 读写 | **不可见** |
| `allowedRepoKeys` / 本地路径 / 工具禁用列表 | 读写 | **不可见（仅显示沙盒隔离说明）** | 只读（受限目录） | **不可见** |
| 安全模式（`read_only / standard / strict`） | 读写 | **不可见** | 锁定 `read_only` | **不可见** |
| `ExecutionRun` / 实时流 / Diff / 审批 / 停机重置 | 读写 | **不可见** | 读写（无高危审批） | **不可见** |
| 每日 Token 预算上限与今日消耗 | 读写 | **不可见** | 读写 | 只读状态（超限时见 `budget_paused`） |

---

## 四、协议、数据模型与本机存储扩展

所有增量字段均设计为**可选（optional）并带默认值**，严格保持向后兼容，不破坏旧版节点握手与增量事件同步。

### 4.1 跨机共享名片扩展（`openpals-protocol` & Hub SQLite）

#### 1. `ActorView` 与 `actor.upsert_agent` 增量字段
在 `packages/protocol/src/views.ts` 与 `packages/protocol/src/frames.ts` 扩展：

```ts
export const AgentAvatarSpecSchema = z.object({
  kind: z.enum(['initials', 'icon']),
  icon: z.string().min(1).max(32).optional(),   // 预置内置 SVG 图标键，如 'code' | 'search' | 'shield' | 'bot' | 'spark'
  color: z.string().min(1).max(24).optional(),  // 预置语义色板键，如 'indigo' | 'emerald' | 'amber' | 'rose' | 'slate'
})
export type AgentAvatarSpec = z.infer<typeof AgentAvatarSpecSchema>

export const PublishedSkillSummarySchema = z.object({
  id: z.string().min(1).max(64),                // 技能标识 slug，如 'react-review'（绝不含本机绝对路径）
  name: z.string().min(1).max(80),
  description: z.string().max(200),
})
export type PublishedSkillSummary = z.infer<typeof PublishedSkillSummarySchema>

export const AgentPublicProfileSchema = z.object({
  avatar: AgentAvatarSpecSchema.optional(),
  starterPrompts: z.array(z.string().min(1).max(200)).max(6).default([]),
  publishedSkills: z.array(PublishedSkillSummarySchema).max(20).default([]),
})
export type AgentPublicProfile = z.infer<typeof AgentPublicProfileSchema>
```

- **`ActorView` 新增可选字段**：`profile?: AgentPublicProfile`（存储在 Hub SQLite 与成员端镜像库 `mirror.v1.sqlite` 的 `actors.profile_json TEXT NOT NULL DEFAULT '{}'`；两库均通过 `PRAGMA user_version` 升级至 `2` 并幂等执行 `ALTER TABLE actors ADD COLUMN profile_json TEXT NOT NULL DEFAULT '{}'`）。
- **`actor.upsert_agent` 新增可选字段**：`profile?: AgentPublicProfile`（校验总序列化字节数 <= 8 KiB，远低于 `112 KiB` 单事件上限）。**更新语义保护**：对既有 `member_agent` 执行 `UPDATE` 时，若请求未传 `profile`（`undefined`），Hub 必须保留原 `profile_json` 而不覆盖为空对象，兼容旧版客户端与 `BindAgentDialog`；若请求仅更新资料且不涉及重新启用，保留原 `enabled` 状态（或显式通过 `actor.set_enabled` 启停）。
- **零泄露约束**：`AgentPublicProfile` Schema 仅允许上述脱敏字段；`PublishedSkillSummary.id` 通过正则 `/^[a-z0-9][a-z0-9._-]{0,63}$/` 校验，**严禁携带路径分隔符 `/`、`\` 或盘符**。

### 4.2 本机私有身份档案扩展（`bindings.json` v2）

在 `packages/host/src/storage/bindings.ts`（`PersistedAgentBinding`）与 `packages/protocol/src/views.ts`（`LocalAgentBinding`）增量补充：

```ts
export const AgentSecurityModeSchema = z.enum(['read_only', 'standard', 'strict'])
export type AgentSecurityMode = z.infer<typeof AgentSecurityModeSchema>

export const AgentWakeStrategySchema = z.enum(['steer', 'queue'])
export type AgentWakeStrategy = z.infer<typeof AgentWakeStrategySchema>

// 增量加入 PersistedAgentBinding & LocalAgentBinding（全部可选，兼容旧文件）
{
  avatar?: AgentAvatarSpec
  starterPrompts?: string[]                // 与远端 profile 保持同步
  customInstructions?: string              // 本机私有补充指令，上限 4,000 字符
  securityMode?: AgentSecurityMode         // 默认 'standard'
  wakeStrategy?: AgentWakeStrategy         // 默认 'steer'（Phase 2 生效）
  enabledSkillIds?: string[]               // 显式启用的本机 Skill ID 列表；省略表示启用默认发现集（仓库+专属）
  publishedSkillIds?: string[]             // 从 enabledSkillIds 中勾选同步到房间名片的子集
  disabledTools?: string[]                 // 按 Agent 禁用的本机全局/MCP 工具名列表
  modelOverride?: {                        // Phase 2：省略表示继承 DSH 全局模型
    provider?: string
    model?: string
    reasoningEffort?: string
  }
}
```

### 4.3 本机 Skills 发现、存储与注入机制（`openpals-host`）

#### 1. 三级本机 Skill 发现源（只读扫描 + Agent 专属可写）
新增模块 `packages/host/src/storage/skills.ts`（`AgentSkillManager`），按以下优先级发现并解析符合 `SKILL.md` Frontmatter（`name`、`description`）规范的技能：

| 优先级 | 来源类型 (`source`) | 扫描路径 | 可编辑性 |
| :--- | :--- | :--- | :--- |
| 1（最高） | `agent_local` | `$DSH_HOME/openpals/agents/<roomId>/<actorId>/skills/<slug>/SKILL.md` | **本机主人可在线新建/编辑/删除** |
| 2 | `repo` | 该 Agent `allowedRepoKeys` 对应 `LocalRepoMount.localPath` 下的 `.agents/skills/*/SKILL.md` 与 `.claude/skills/*/SKILL.md` | 只读浏览（归属代码仓库 Git 管理） |
| 3 | `global` | `$DSH_HOME/skills/*/SKILL.md` 与 `~/.agents/skills/*/SKILL.md` | 只读浏览（归属用户全局配置） |

> 同名 `slug` 按优先级 `agent_local > repo > global` 覆盖，UI 上标注覆盖来源。解析 Frontmatter 仅用轻量纯 JS 解析器（零原生依赖），读取单文件上限 `64 KiB`，拒绝符号链接逃逸和 `..` 路径穿越。

#### 2. 提示词注入与渐进式披露（保护 KV Cache）
为避免把所有 Skill 全文硬塞进 System Prompt 导致 Token 爆炸，采用与行业主流（Claude Code / Antigravity / Devin）一致的**两阶段渐进式披露**：
- 在 `compat.ts` 的 `registerRoomPrompt()` 中，固定顺序注册静态/准静态上下文：
  - `order: 125`：`room:identity`（自身 handle、房间、主人、职责）
  - `order: 127`：`room:instructions`（**新增**：本机私有 `customInstructions`，无则不注册）
  - `order: 128`：`room:skills_index`（**新增**：仅注入已启用 Skills 的「名称 + 一句话描述 + 调用说明」索引列表，不含正文）
  - `order: 130`：`room:memory`（本机 `MEMORY.md`）
  - `order: 610`：`room:policy`（静态房间协作规则）
- 同时在 `agent.ctx` 作用域内注册一个并发安全只读工具 **`room_read_skill(skillId)`**（仅能读取当前 Agent 已启用的 Skill 的 `SKILL.md` 正文，不暴露宿主机绝对路径，避免模型越权读任意文件）。

#### 3. 安全模式与工具裁剪映射（`compat.ts` & `agent-bridge.ts`）
在 `agent/created` 与 `tools/pre-execute` 中结合 `securityMode` 与 `disabledTools` 生效：
- **`disabledTools`（单次合并防覆盖）**：在 `agent/created` 中将 `LOCAL_TEAM_TOOL_NAMES`（`team_task_*`）与用户配置的 `disabledTools` 合并（强制剔除所有 `room_*` 房间协同工具与 `wait_agent`），再与 `ctx.tools.definitions(undefined)` 求交集后执行**单次** `agent.ctx.tools.restrict({ deny: mergedDeny })`，避免多次 `restrict` 调用互相覆盖。
- **`securityMode`（覆盖 Task 默认可写逻辑）**：
  - `read_only`：无论 Lobby 还是 Task Run，均锁定 `lockLobbyReadOnlyPermissions(session)`（`read-only` + `ask`）且**不派生可写 Git Worktree**；`installToolGuard` 的 `isReadOnly()` 必须优先判断 `latestBinding.securityMode === 'read_only' || Boolean(run?.readOnly && !hasOwnedInProgressTask())`，防止认领任务后意外解除只读限制；
  - `standard`（默认，保持与 `workspace-and-lifecycle.md` 完全一致）：Lobby 只读；Task Worktree 中 `writeScopes` 内写入放行，范围外写入与 `bash` 返回 `{ kind: 'ask' }` 走本机内嵌审批；
  - `strict`：Lobby 只读；Task Worktree 内**所有**文件写入（`edit`/`write`）与 `bash` 均返回 `{ kind: 'ask' }` 交由本机主人审批。

### 4.4 本机浏览器通道增量帧（`/openpals/ws`，Owner-only）

所有涉及本机私有配置的读写**仅走本机 Owner-only `/openpals/ws`**，绝不经过 Hub 广播帧：

```ts
// 上行 BrowserUpstreamFrame 新增（均需 isOwnerPeer 校验）
| { kind: 'agent.get_detail'; reqId: string; roomId: RoomId; actorId: ActorId }
  // 返回完整本机详情：{ binding, memoryContent, memoryPath, skills: LocalSkillItem[], tools: LocalToolItem[], activeModel }
| { kind: 'agent.update_config'; reqId: string; roomId: RoomId; actorId: ActorId;
    patch: {
      displayName?: string
      roleSummary?: string
      capabilities?: string[]
      avatar?: AgentAvatarSpec
      starterPrompts?: string[]
      customInstructions?: string
      agentPreset?: string
      allowedRepoKeys?: RepoKey[] | null   // null 表示清除限制（允许全部已挂载）；[] 表示纯讨论无代码
      securityMode?: AgentSecurityMode
      wakeStrategy?: AgentWakeStrategy
      dailyTokenLimit?: number | null      // null 表示取消每日上限
      enabledSkillIds?: string[]
      publishedSkillIds?: string[]
      disabledTools?: string[]
    } }
  // Host 双写一致性规则：
  // 1. 若 patch 包含远端可见字段（displayName/roleSummary/capabilities/avatar/starterPrompts/publishedSkills），先向 Hub 发送 actor.upsert_agent，待 ack 后再原子更新 bindings.json（房间离线时拒绝远端字段修改，避免本机/远端裂脑）；
  // 2. 若 patch 仅含本机私有字段（customInstructions/allowedRepoKeys/securityMode/dailyTokenLimit/enabledSkillIds/disabledTools），即使房间离线也直接原子落盘 bindings.json；
  // 3. 若调高或清空 dailyTokenLimit 后已不再超限，立即广播 agent.activity = 'idle' 解除 budget_paused 状态。
| { kind: 'agent.memory_write'; reqId: string; roomId: RoomId; actorId: ActorId; contentMd: string }
  // 校验 <= 16 KiB，原子写回 MEMORY.md（0600）
| { kind: 'agent.skill_upsert'; reqId: string; roomId: RoomId; actorId: ActorId;
    slug: string; name: string; description: string; bodyMd: string } // Phase 2：写入 agent_local Skill
| { kind: 'agent.skill_delete'; reqId: string; roomId: RoomId; actorId: ActorId; slug: string } // Phase 2
```

---

## 五、Agent 详情页信息架构与交互规格（UI/UX）

### 5.1 触发入口与创建态分工（4 处统一汇聚）
1. 左侧 `RoomSidebar` →「我的本机 AGENT」点击 Agent 行（原「查看执行」按钮可直接跳转并默认定位到详情页的「执行与审批」Tab）；
2. 左侧 `RoomSidebar` →「在线成员」点击任意 Agent；
3. 右侧 `MemberPanel` →「本机与队友私有 AGENT」点击任意 Agent 卡片；
4. `ChannelView` / `ThreadPane` → 点击消息发送者的 Agent 头像或 `@Agent` 名称。

> **与 `BindAgentDialog` 的职责边界**：`BindAgentDialog` 保持 5 秒极速创建（仅填 `@handle`、职责简介、可选预设与仓库摘要），不膨胀为重型向导；创建成功后在轻量 Toast 或卡片上提供「配置技能与记忆 →」直达 `AgentDetailPage`。

### 5.2 页面骨架与布局

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  ← 返回 #general                                  [在频道 @它] [停止本轮] [···] │
├──────────────────────────────────────────────────────────────────────────────┤
│  [头像]  @阿杰  (前端开发助手)   [我的本机 Agent]   ● 空闲                       │
│          负责 React 组件、样式与交互联调 · 归属 @chishan                        │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │ ⚠ 待本机审批 (1)：bash — `pnpm test`           [允许本次] [本任务放行] [拒绝] │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
│                                                                              │
│  [ 概览 ]   [ 能力与技能 (4) ]   [ 记忆 ]   [ 执行与审批 (2) ]   [ 配置 ]        │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│                           （当前 Tab 主内容区）                                │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
```
> 队友视角下，仅显示 **`[ 概览 ]`、`[ 能力与技能 ]`、`[ 记忆 ]`** 三个 Tab（且隐去待审批横幅与主人操作按钮），界面简洁无冗余。

### 5.3 五个 Tab 详细规格

#### Tab 1：概览（Overview · 全员可见）
- **顶部双栏卡片（宽屏 2 列 / 窄屏 1 列）**：
  - **左卡：协作名片与快捷提问**
    - 完整 `roleSummary` 职责描述
    - 能力标签（`capabilities`）+ 已对外声明的技能徽章（`publishedSkills`，最多展示 6 个，点击可跳「能力与技能」Tab）
    - **常用示例提问（`starterPrompts`）**：以可点击的轻质胶囊/卡片列表呈现，点击直接切回当前频道并在输入框填入 `@阿杰 <prompt>`。
  - **右卡：运行状态与主权边界**
    - *主人视角*：展示当前生效模型（只读，如 `继承 DSH 默认`）、安全模式徽章（`标准受控`）、可访问代码库标签（`openpals (auto_worktree)` 或 `纯讨论型 · 无代码库`）、今日 Token 用量进度条（`12.4k / 100k` 或 `未设上限 · 已用 12.4k`）、快捷入口「去配置 →」。
    - *队友视角*：脱敏安全卡片——展示归属人 `@owner`、节点在线状态、当前活动态（如 `正在执行工具` / `等待主人本机审批`）以及主权隔离说明文案。
- **下方协作动态区（全员可见）**：
  - **名下任务（Assigned / Reviewing Tasks）**：按状态筛选展示未删除任务卡片（`taskId`、标题、状态徽章、关联 `gitRef.branch` / PR 链接），点击定位到右侧任务看板对应任务。
  - **近期频道发言（Recent Messages）**：从房间本地镜像按 `senderActorId` 检索最新 5 条消息，展示 `#频道名`、时间与 Markdown 摘要，点击直达对应频道/Thread。

#### Tab 2：能力与技能（Capabilities & Skills）
- **分区 A：Skills 技能**
  - *主人视角*：
    - 顶部筛选条（全部 / Agent 专属 / 仓库内置 / 全局）+ 搜索框 + `+ 新建专属技能`（Phase 2）
    - 技能列表：每行展示技能名称、来源标签（`专属` / `仓库` / `全局`）、一句话描述、**启用开关**、**对外展示勾选框**（控制是否写入 `publishedSkills` 展示给队友），点击行可在右侧/下方折叠面板预览 `SKILL.md` 正文。
  - *队友视角*：只读卡片网格展示该 Agent 对外声明的 `publishedSkills`（名称 + 简介）；若主人未对外声明任何技能，显示温和空态。
- **分区 B：工具与权限透视（仅主人可见）**
  - **房间协同工具（固定启用，只读）**：展示 `room_list_members`、`room_read_messages`、`room_send_message`、`room_task_*`、`room_memory_*`、`room_read_skill`。
  - **本机编码与 MCP 工具**：实时列出 DSH 已注册工具，标注只读/写入/命令类别，支持按工具勾选禁用（写入 `disabledTools`）；当安全模式为 `read_only` 时，写入与命令类工具自动灰显并标注「受只读模式限制」。

#### Tab 3：记忆（Memory）
- **分区 A：本机私有记忆 `MEMORY.md`（仅主人可见可编辑）**
  - 头部栏：安全徽章「仅存本机 · 不跨网广播 · Reset Session 时保留」、字节计数（如 `1.8 / 16 KiB`）、`预览 / 编辑` 切换按钮、`保存` 按钮（有未保存修改时高亮）。
  - 内容区：预览态复用 `MessageContent` Markdown 渲染；编辑态提供等宽字体多行文本框与「清空记忆（需二次确认）」。
- **分区 B：房间共享记忆（全员可见）**
  - 列出当前房间 `memory_docs` 中所有文档（置顶标注 `pinnedInPrompt` 徽章，说明该 Agent 每次唤醒均会自动读取），展示标题、最后更新人与更新时间，点击展开只读全文预览。

#### Tab 4：执行与审批（Activity & Runs · 仅主人可见）
- 复用 `ExecutionDrawer` 底层能力，但在主工作区拥有更宽敞的阅读与 Diff 空间：
  - **Run 选择器**：顶部横向胶囊列出 `Lobby (只读讨论)` 与各 `Task Run (task-N · 分支名)`，带状态灯与待审批角标。
  - **待审批卡片置顶区**：展示完整工具名、参数摘要与原因，提供 `[允许本次]`、`[本任务同类放行]`、`[拒绝]`。
  - **双栏/分段视图**：`实时执行流 (Live Stream)` | `代码变更 (Git Diff)`。
  - **Run 生命周期操作栏**：`停止本轮`、`重置会话（保留 MEMORY.md）`、`清理 Worktree`、`在外部打开目录`、`高级：在 DSH 会话中打开`。
  - **Token 预算控制卡**：今日已消耗、每日上限快捷调整；当处于 `budget_paused` 时提供「提升今日上限并恢复唤醒」快捷操作。

#### Tab 5：配置（Settings · 仅主人可见）
采用分组表单 + 底部粘性保存条（有变更时浮现「放弃修改 / 保存配置」）：
1. **身份与对外名片**：头像选择器（内置图标 + 5 色板）、显示名、职责简介（`roleSummary`）、能力标签（逗号/回车添加）、示例提问（`starterPrompts`，最多 6 条）。
2. **人设与行为指令**：
   - DSH 角色预设（`agentPreset` 下拉选择）
   - 补充行为指令（`customInstructions`，多行输入，带「角色目标 / 行为边界 / 输出格式」引导占位符与字符计数 `0 / 4,000`）。
3. **代码库访问范围**：
   - 列出当前房间已挂载的所有 `LocalRepoMount`，支持切换「访问房间全部已挂载仓库 / 仅限勾选仓库 / 纯讨论型（不挂载代码库）」；附「管理房间代码库挂载」按钮（打开现有 `MountRepoDialog`）。
4. **安全与运行策略**：
   - 三档安全模式单选卡（`只读讨论` / `标准受控（推荐）` / `严格逐次审批`），每档清晰说明 Lobby 与 Task 下的读写/审批行为。
   - 每日 Token 预算上限（数字输入，留空不限）。
   - （Phase 2）模型覆盖选择器与运行中消息策略（`立即引导 steer` / `排队等待 queue`）。
5. **危险操作区（Danger Zone）**：
   - `停用 / 启用此 Agent`（暂停接收房间唤醒，保留身份与记忆）
   - `从房间移除此 Agent`（二次确认弹窗，明确告知将解绑并停用远端 Actor，保留或清理本机 `MEMORY.md`）。

### 5.4 国际化（i18n）约束
`packages/client-ui/src/client/i18n.ts` 必须同步新增 `zh` 与 `en` 两套完整文案，覆盖所有 Tab 标题、安全模式说明、Skills 来源标签、记忆提示、错误态与二次确认弹窗。

---

## 六、边界情况、兼容性与安全考量

1. **零路径与零凭据泄露（最高红线）**：
   - `agent.get_detail` / `agent.update_config` / `agent.memory_write` 严格校验 `isOwnerPeer(peer)`；
   - 同步到 Hub 的 `actor.upsert_agent` 仅允许携带 `displayName`、`roleSummary`、`capabilities` 与 `profile`（`avatar`、`starterPrompts`、`publishedSkills`），且经 Zod 严格校验；`customInstructions`、`MEMORY.md`、`workspacePath`、`allowedRepoKeys`、`disabledTools`、Skill 物理路径与 Token 预算**绝不进入跨机帧或 Hub SQLite**。
2. **热更新生效与运行中保护**：
   - 修改 `roleSummary`、`avatar`、`starterPrompts`、`publishedSkills` 时立即同步 Hub 并刷新 UI；
   - 修改 `customInstructions`、`enabledSkillIds`、`disabledTools`、`securityMode`、`agentPreset` 时，写入 `bindings.json` 并立即影响后续新建的 `Task Run`；对于已存活的 `Lobby Run` / `Task Run`，在详情页顶部给出非阻塞提示条：「配置已保存，点击『重置会话』立即在当前对话生效（保留 `MEMORY.md`）」，避免在 Agent 正在执行任务中途强行销毁上下文。
3. **Skill 注入与读取安全**：
   - `room_read_skill(skillId)` 只允许读取该 Agent `enabledSkillIds` 白名单内已解析的合法 `SKILL.md`，路径规范化后校验位于对应发现根目录内（防止 symlink 逃逸）；
   - 单份 `SKILL.md` 读取截断上限 `32 KiB`，`room:skills_index` 最多索引 30 条技能，防止恶意大文件撑爆上下文窗口。
4. **向后兼容旧版节点与存量数据**：
   - Hub 侧 `actors.profile_json` 默认 `'{}'`；旧版客户端忽略未知可选字段 `ActorView.profile`，新版客户端在 `profile` 缺失时自动回退为首字母头像与空列表；
   - 存量 `bindings.json` 缺少新可选字段时，Host 默认赋予 `securityMode: 'standard'`、`wakeStrategy: 'steer'`、自动发现仓库与专属 Skills，无需手工迁移。
5. **房间离线与只读降级**：
   - 当房间处于 `host_offline` 时，详情页仍可正常浏览本地镜像中的概览、近期发言、任务与本机 `MEMORY.md` / Skills；涉及 Hub 同步的字段编辑（`displayName` / `roleSummary` / 对外名片）置灰并提示「房间离线，重连后可同步修改」，纯本机字段（如 `MEMORY.md` 编辑、清理本地 Worktree）仍允许执行。
6. **常驻公共 Agent（Resident Agent）特例**：
   - 常驻 Agent 运行在队长 Hub 隔离目录，其 `securityMode` 永久锁定 `read_only`（UI 不可切为可写），工具集维持 `restrictResidentTools` 白名单（`web_search` / `web_fetch` + 房间工具），不允许挂载本机业务代码库。

---

## 七、分阶段实施与测试验证计划

### 7.1 分阶段拆分

| 阶段 | 范围 | 涉及包 |
| :--- | :--- | :--- |
| **Phase 1（核心闭环）** | 1. `protocol`：`AgentPublicProfile` / `AgentSecurityMode` Schema、`ActorView.profile`、`/openpals/ws` 本机详情与配置/记忆读写帧；<br>2. `host`：Hub `actors.profile_json` 迁移、`AgentSkillManager`（三级扫描+`room_read_skill`）、`customInstructions` & `skills_index` 注入、`securityMode` & `disabledTools` 生效、`agent.get_detail / update_config / memory_write` 路由；<br>3. `client-ui`：`AgentDetailPage` 5-Tab 完整视图、4 处入口接入、双视角隔离、`MEMORY.md` 在线编辑、Skills 开关与对外声明、中英双语 i18n | `protocol`、`host`、`client-ui` |
| **Phase 2（进阶体验）** | 1. Agent 专属 Skill 在线新建/编辑/删除（`agent.skill_upsert/delete`）；<br>2. 按 Agent 模型与推理深度覆盖（`modelOverride`）；<br>3. 运行中消息排队策略（`wakeStrategy: 'steer' \| 'queue'`）；<br>4. 角色模板库（从模板一键预填指令与推荐技能） | `protocol`、`host`、`client-ui` |

### 7.2 测试与验证计划

1. **协议与存储单元测试（`packages/protocol`、`packages/host`）**：
   - Zod Schema 校验：`PublishedSkillSummary.id` 拒绝路径字符、`customInstructions` 超长拒绝、`ActorView.profile` 缺省兼容；
   - Hub SQLite 迁移测试：旧版 `room.v1.sqlite` 打开后自动补齐 `actors.profile_json` 且历史数据无损；
   - `AgentSkillManager` 测试：三级来源优先级覆盖、Frontmatter 解析、越界路径/符号链接逃逸拦截、`room_read_skill` 未启用技能拒绝读取；
   - 权限守卫测试：`securityMode = 'read_only'` 拦截写入、`securityMode = 'strict'` 对 `writeScopes` 内写入也触发审批、`disabledTools` 生效且无法禁用 `room_*` 工具；
   - 安全审计测试：验证 Hub `event_log` 与跨机快照中不包含 `customInstructions`、`MEMORY.md`、`localPath`、`dailyTokenLimit`、`disabledTools`。
2. **UI 与端到端验证（`packages/client-ui`、`scripts/`）**：
   - 必跑全仓验证：`pnpm run build`、`pnpm run typecheck`、`pnpm test`；
   - Playwright UI 验证（扩展 `verify-m6-ui-playwright.mjs`）：覆盖 4 处入口进入 `AgentDetailPage`、返回原频道无损恢复、主人 5-Tab 完整流（改名片 → 开关 Skill → 编辑保存 `MEMORY.md` → 切安全模式）、队友 3-Tab 只读流（断言不可见本机路径/预算/私有记忆/配置 Tab）；
   - 双人多机 E2E 验证（扩展 `verify-p1-multiplayer-e2e.mjs`）：主人更新 `avatar`、`starterPrompts` 与 `publishedSkills` 后，队友侧实时收到 `actor.upserted` 并在详情页看到最新名片与技能清单。
