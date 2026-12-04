# OpenPals 工作空间、任务沙箱与 Agent 生命周期架构设计（Workspace & Lifecycle v1.1）

> **状态**：v1.1（基础四层解耦与内嵌审批已合入 `main`；本版补齐房间级本机代码库挂载 UI 与 `BindAgentDialog` 解耦重构规格，并已在 Figma 完成高保真设计稿）  
> **Figma 设计稿**：[06 · 工作空间与生命周期 — 添加本机 Agent（三态）与房间本机代码库挂载 (`45:199`)](https://www.figma.com/design/aH3zy85NBjrETlCFXo6BKF?node-id=45-199)  
> **涉及包**：`openpals-protocol`、`openpals-host`、`openpals-client-ui`  
> **DSH 基线**：`dsh >=0.2.2-0 <0.3.0-0`（参考 `.dsh-commit` `4b399c3`）  
> **关联文档导航**：
> - 上层总览：[L0 顶层架构（`L0-architecture.md` v2.8）](L0-architecture.md) — 对应修订第六节「Agent 模型与安全规则」（后台 Session 不再挂入 DSH 个人工作区、本机内嵌审批、房间级挂载与 Task 级 Worktree 隔离）
> - 领域与协议：[L1 领域模型与协议（`L1-domain-and-protocol.md` v6.10）](L1-domain-and-protocol.md) — 对应修订 §1.1 层级模型（新增 `ProjectRepoSpec` / `LocalRepoMount` / `ExecutionRun`）、§2 本地文件（`bindings.json` v2、`repo-mounts.json`、`executions.json`）、§5.4 `/multiplayer/ws` 本机 Owner 帧（`workspacePath` 可选化、`mount.*` 与审批/执行流帧）、§7.1 Agent 身份绑定与挂载解耦
> - 模块与界面：[L2 模块接口与控制台界面（`L2-interfaces.md` v3.12）](L2-interfaces.md) — 对应修订 §2.2（`BindAgentRequest` / `LocalAgentBinding` 可选 `workspacePath` 与 `RepoMount` 接口）、§2.7–§2.10 与 §4.2 控制台 UI（`BindAgentDialog` 改版、房间级代码库挂载配置与 `ExecutionDrawer`）
> - 开发计划：[开发实施计划（`development-plan.md`）](development-plan.md) — 对应 P2/演进阶段的 Phase 1–3 里程碑与验证准出标准
> - 并行协同设计：[对话流与话题协作（`conversation-and-threading.md`）](conversation-and-threading.md) — 正交互补，详细交叉点对齐见第七节
> - 文档总索引：[docs/README.md](../README.md)

---

## 一、背景与目标

### 1.1 现状问题诊断

在当前 P1 实现中，房间内每个本机私有 Agent 被强绑定为单一映射：

```text
1 (roomId, actorId) ══ 1 永久 DSH SessionId ══ 1 静态本地目录 (挂载进 DSH 个人工作区)
```

这一强耦合带来了三类根本体验与架构问题：

1. **交互视图割裂（“聊着聊着切回 DeepSeek 工作区”）**  
   - 当本机 Agent 在房间里触发工具审批（`waiting_local_approval`）或用户希望查看执行细节时，点击「去审批 ↗ / 打开会话 ↗」会调用 `getUiWorkspace()?.openSession(sid)`（`packages/client-ui/src/client/index.tsx`），直接把主视图从 OpenPals 协作台切回 DSH 原生的单人本地文件夹聊天页。
   - **本质**：混淆了**安全边界（本机主权审批）**与**视图边界（必须跳回单人文件夹 UI）**。
2. **个人工作区列表被反向污染**  
   - `createRoomSession()`（`packages/host/src/compat.ts`）通过 `workspace.attachSession` 把属于多人房间的后台会话（`[Room] @handle`）挂进了用户的 DSH 个人文件夹下，甚至需要 `deferWorkspaceAttach` 补丁来防止 DSH 的「New Chat」误劫持空白房间会话。
3. **四类不同生命周期的对象被压扁，无法安全并发**  
   - **本地 Project 文件夹**（物理资产，寿命以月/年计，各成员本机路径各不相同）；
   - **协同 Room**（团队逻辑项目，可能跨多仓库，寿命以迭代计）；
   - **Agent 身份**（长期同事角色与记忆，寿命跨多任务）；
   - **单次任务执行与分支**（短生命周期，应可并行、隔离、用完即毁）。  
   目前多 Agent 绑同一目录只能弹警告，单个 Agent 连续做多个任务又会导致同一条 DSH Session 上下文不断膨胀腐化。

### 1.2 设计目标与非目标

**目标**：
1. **四层正交解耦**：Room 管人与协作，LocalRepoMount 管本机目录映射，Agent 管持久身份与记忆，ExecutionRun 管单次任务会话与 Git Worktree 沙箱。
2. **协作台零跳转闭环**：移除后台协作 Session 对 DSH 个人工作区的挂载；在 OpenPals 协作台内提供**本机主权审批卡片 + Agent 执行抽屉（Execution Drawer）**，全程无需切回 DSH 个人工作区。
3. **默认安全的读写分离**：无关联 Task 的频道/话题讨论（Lobby Session）默认**只读挂载代码库**，保护主人本地工作区；涉及代码修改的 Task 自动派生独立 **Git Worktree + 独立 Task Session**（默认落盘 `$DSH_HOME/openpals/worktrees/<roomId>/`）。
4. **可控的 Agent 生命周期**：提供 `Stop Turn`、`Reset Session`（保留本机长期记忆 `MEMORY.md`）、`Cleanup Worktree` 等细粒度控制能力。
5. **平滑兼容**：非 Git 文件夹自动降级为 `direct_dir`；旧版 `bindings.json`（v1）自动无感迁移到 v2；本机路径与审批/日志永不泄露到房间 Hub 或中继。

**非目标（本期不做）**：
- 云端远程容器/微虚拟机执行（坚持本机主权 + 本地 daemon/Host 执行）；
- 跨机同步未提交的本地代码（坚持 Git 作为代码唯一同步来源）；
- 替代 IDE 进行深度人工代码编辑（保留“在外部编辑器/独立终端打开 Worktree”的轻量快捷入口）。

---

## 二、核心架构：四层正交模型

```mermaid
flowchart TB
    subgraph L1["L1 · 协作平面 Collaboration Plane（跨机共享 · Hub SQLite）"]
        Room["Room 协同项目"]
        RepoSpec["ProjectRepoSpec<br/>逻辑代码库声明（绝不含本机路径）"]
        Channel["Channel / Thread<br/>讨论、决策与隐式续聊"]
        Task["Task 任务<br/>关联 repoKey / writeScopes / gitRef"]
        Room --> RepoSpec
        Room --> Channel
        Room --> Task
    end

    subgraph L2["L2 · 本机资源层 Local Resource Plane（本机私有 · repo-mounts.json）"]
        Mount["LocalRepoMount<br/>repoKey → 本机物理目录 + Worktree 隔离策略"]
    end

    subgraph L3["L3 · 智能体身份层 Agent Identity Plane（跨任务持久）"]
        Actor["Agent Identity (@handle)<br/>角色预设 · 可访问仓库 · 长期 MEMORY.md · 日预算"]
    end

    subgraph L4["L4 · 执行沙箱层 Execution & Sandbox Plane（短命并发 · 后台托管）"]
        Lobby["Lobby Run (只读)<br/>普通频道/话题讨论 · 随时可 Reset"]
        TaskRun["Task Execution Run (隔离可写)<br/>1 Task = 1 独立 Session + 1 独立 Git Worktree"]
    end

    RepoSpec -. "各成员本机独立映射" .-> Mount
    Room --> Actor
    Actor -->|"无关联 Task 的 @讨论"| Lobby
    Actor -->|"认领/执行/任务话题追问"| TaskRun
    Task -->|"触发创建与路由"| TaskRun
    Mount -->|"git worktree add"| TaskRun
```

---

## 三、核心实体与数据结构

### 3.1 房间级逻辑代码库声明：`ProjectRepoSpec`（跨机共享 · `packages/protocol` & `Hub SQLite`）

一个房间可声明 `0..N` 个逻辑代码库（支持 Monorepo、多仓库协同，也支持无代码的纯产品/文档房间）：

```ts
export const RepoKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
export type RepoKey = z.infer<typeof RepoKeySchema>

export const ProjectRepoSpecSchema = z.object({
  repoKey: RepoKeySchema,                       // 如 'default' / 'web' / 'api'
  displayName: z.string().min(1).max(120),
  remoteUrl: z.string().min(1).max(1024).optional(), // 仅用于新成员识别本地克隆或提示 clone
  defaultBaseBranch: z.string().min(1).max(128).default('main'),
  createdAt: z.number().int().nonnegative(),
})
export type ProjectRepoSpec = z.infer<typeof ProjectRepoSpecSchema>
```

- **`TaskView` 增量字段（向后兼容）**：
  - `repoKey?: RepoKey`：指明该任务关联的逻辑代码库；缺省时若房间仅有 1 个 `ProjectRepoSpec` 则默认关联它，纯文档/讨论任务可为空。
- **Hub 新增指令（增量）**：
  - `repo.upsert` / `repo.remove`（Captain 或授权成员维护，写入 Hub `room_repos` 表并随增量事件广播）。

> [!CAUTION]
> **零路径泄露红线**：`ProjectRepoSpec` 只保存团队共享的逻辑标识和可选远程 URL，**严禁写入任何成员的本机绝对路径**。

### 3.2 本机代码库挂载：`LocalRepoMount`（仅本机私有 · `$DSH_HOME/openpals/repo-mounts.json`）

每个成员在自己电脑上维护房间逻辑仓库到本机目录的映射（权限 `0600`）：

```ts
export const RepoIsolationModeSchema = z.enum(['auto_worktree', 'direct_dir'])
export type RepoIsolationMode = z.infer<typeof RepoIsolationModeSchema>

export const LocalRepoMountSchema = z.object({
  roomId: RoomIdSchema,
  repoKey: RepoKeySchema,
  localPath: z.string().min(1).max(1024),       // 本机绝对路径
  vcsKind: z.enum(['git', 'plain_dir']),        // 挂载时自动探测 .git
  isolationMode: RepoIsolationModeSchema,       // git 默认 'auto_worktree'；plain_dir 强制 'direct_dir'
  worktreeRoot: z.string().min(1).max(1024).optional(), // 默认 $DSH_HOME/openpals/worktrees/<roomId>/
  setupCommand: z.string().max(1024).optional(),        // 可选初始化命令（如 pnpm install --offline）
  copyFiles: z.array(z.string().min(1).max(256)).max(50).optional(), // 可选拷贝清单，另支持仓库内 .worktreeinclude
  updatedAt: z.number().int().nonnegative(),
})
export type LocalRepoMount = z.infer<typeof LocalRepoMountSchema>
```

- 无代码成员（如 PM、设计师）无需配置任何 `LocalRepoMount`，仍可正常发言、建任务、参与评审或挂载纯讨论型 Agent。

### 3.3 Agent 持久化身份：`bindings.json` v2（仅本机私有）

解绑永久单一 Session 和必填目录路径后，本机 Agent 绑定升级为身份档案：

```ts
export const PersistedAgentIdentitySchema = z.object({
  roomId: RoomIdSchema,
  actorId: ActorIdSchema,
  handle: HandleSchema,
  displayName: z.string().min(1).max(80).optional(),
  roleSummary: z.string().max(500),
  agentPreset: z.string().min(1).max(120).optional(),
  allowedRepoKeys: z.array(RepoKeySchema).optional(), // 省略表示允许访问该房间所有已挂载仓库
  lobbySessionId: z.string().min(1).max(200),         // 可通过 Reset 递增 epoch 替换
  lobbyEpoch: z.number().int().positive().default(1),
  memoryFilePath: z.string().min(1).max(1024),        // $DSH_HOME/openpals/agents/<roomId>/<actorId>/MEMORY.md
  dailyTokenLimit: z.number().int().positive().optional(),
  tokensUsedToday: z.number().int().nonnegative().default(0),
  budgetDayUtc: z.string().max(16).default(''),
})
```

- **v1 → v2 无感自动迁移**：启动加载 `bindings.json` 时，若检测到 `v: 1`：
  1. 为每条旧记录的 `workspacePath` 在对应 `roomId` 下自动生成/复用一条 `repoKey: 'default'` 的 `LocalRepoMount`；
  2. 将旧 `sessionId` 迁移为 `lobbySessionId`，并初始化空 `MEMORY.md`；
  3. 原子写回 `v: 2`（备份 `bindings.v1.bak.json`）。

### 3.4 任务与讨论执行实例：`ExecutionRun`（仅本机私有 · `$DSH_HOME/openpals/executions.json`）

```ts
export const ExecutionScopeSchema = z.enum(['lobby', 'task'])
export const ExecutionStatusSchema = z.enum([
  'provisioning',
  'idle',
  'running',
  'waiting_approval',
  'paused',
  'archived',
])

export const ExecutionRunSchema = z.object({
  runId: z.string().min(1).max(120),             // lobby: `${roomId}:${actorId}:lobby`; task: `${roomId}:${actorId}:${taskId}`
  roomId: RoomIdSchema,
  actorId: ActorIdSchema,
  scope: ExecutionScopeSchema,
  taskId: TaskIdSchema.optional(),
  repoKey: RepoKeySchema.optional(),
  sessionId: z.string().min(1).max(200),         // 如 op_<roomId>_<actorId>_<taskId>_e1
  epoch: z.number().int().positive().default(1),
  cwd: z.string().min(1).max(1024).optional(),   // Lobby 只读挂载点或 Task Worktree 路径
  worktreePath: z.string().min(1).max(1024).optional(),
  branchName: z.string().min(1).max(256).optional(),
  isolationMode: RepoIsolationModeSchema.optional(),
  status: ExecutionStatusSchema,
  createdAt: z.number().int().nonnegative(),
  lastActiveAt: z.number().int().nonnegative(),
})
export type ExecutionRun = z.infer<typeof ExecutionRunSchema>
```

---

## 四、核心流程与状态机

### 4.1 唤醒路由规则（Wake → ExecutionRun）

当 `AgentBridge` 收到一条属于本机 Agent 的 `WakeView`（兼容 `conversation-and-threading.md` 新增的 `triggerMessageId` 与 `reason: 'thread_reply'`）：

1. **解析目标 `taskId`**（按优先级）：
   - 优先级 1：`wake.taskId` 已显式存在（`task_assigned` / `handoff` / `review_requested` / `changes_requested`）；
   - 优先级 2：`wake.threadId` 存在，且在房间镜像状态中命中某个**未归档 Task 的 `sourceThreadId`**（例如用户在某任务的关联话题内直接追问，哪怕是无 `@` 的 `thread_reply` 隐式唤醒）；
   - 优先级 3：无关联 Task → 路由至 `Lobby Run`。
2. **Lobby Run（默认只读策略）**：
   - `sandboxMode` 锁定为 `'read-only'`，`approvalPolicy` 锁定为 `'ask'`（禁用文件写入类工具，仅保留读代码、搜索、分析与 `room_*` 房间工具）。
   - 若用户要求修改代码，Agent 在回复中引导创建或认领 `Task`（或由 Agent 调用 `room_task_create` + `room_task_claim`），随即自动切入 Task Run 派生独立 Worktree。
   - **逃生舱**：若房间仅挂载了非 Git 目录（`plain_dir`）或主人显式将该仓库设为 `direct_dir` 且勾选“允许 Lobby 审批后写入”，才放开写入并强制逐次本机审批。
3. **Task Run（隔离可写策略）**：
   - 查找 `(roomId, actorId, taskId)` 对应的 `ExecutionRun`；
   - 若不存在，懒创建 `ExecutionRun`：根据 `task.repoKey` 解析本机 `LocalRepoMount`，若为 `auto_worktree` 则执行 Worktree Provisioning，随后创建独立 DSH Session（`cwd = worktreePath`，锁定 `workspace-write` + `ask`，注入 `MEMORY.md` 与任务/源话题摘要）；
   - 若已存在（如 `changes_requested` 或任务话题续聊），直接复用原 Worktree 与原 Task Session，通过 `steer()` / `followup()` 投递。

### 4.2 Git Worktree 五阶段生命周期

```mermaid
stateDiagram-v2
    [*] --> Provisioning: 认领任务 / 首次任务唤醒
    Provisioning --> Active: git worktree add + bootstrap 成功
    Provisioning --> Failed: 仓库未挂载 / Git 冲突 (回报房间提示主人)
    Active --> WaitingApproval: 命中工具审批守卫
    WaitingApproval --> Active: 主人在协作台内批准/拒绝
    Active --> ReviewFrozen: submit_review / handoff
    ReviewFrozen --> Active: changes_requested / 任务话题追问
    Active --> CleanupPending: 任务 completed / cancelled
    ReviewFrozen --> CleanupPending: 任务 completed / cancelled
    CleanupPending --> Archived: 工作区干净 → git worktree remove & prune
    CleanupPending --> DirtyHold: 存在未提交/未推送改动 → 提示主人处理
    DirtyHold --> Archived: 主人确认提交或强制清理
```

**关键实现约束**：
- **默认路径**：`$DSH_HOME/openpals/worktrees/<roomId>/<taskId>-<sanitizedHandle>/`
- **默认分支名**：`openpals/<taskId>-<sanitizedHandle>`（若同名分支已存在且未合并，复用或追加短后缀避免覆盖）。
- **Bootstrap 引导**：创建 Worktree 后，自动读取仓库根目录 `.worktreeinclude`（与 `LocalRepoMount.copyFiles` 求并集），按相对路径安全拷贝 gitignored 配置文件（如 `.env.local`，拒绝路径穿越 `..`）；若配置了 `setupCommand`，首次执行需经本机主人审批或预授权。
- **安全清理守卫**：执行 `git worktree remove` 前必须运行 `git status --porcelain` 与检查上游未推送提交；**绝不在存在未提交代码时静默强制删除**。

### 4.3 协作台内闭环：消除“跳回 DeepSeek 工作区”

#### 1. 彻底移除 `workspace.attachSession`
- `createRoomSession()` / `ensureRoomSession()`（`packages/host/src/compat.ts`）不再调用 `ctx.workspaceRegistry.create` 与 `workspace.attachSession`，同时删除 `deferWorkspaceAttach` 补丁。
- OpenPals 托管的所有 `Lobby Session` 与 `Task Session` 仅通过 `ctx.agents.create` / `ctx.agents.resume` + `ctx.sessions.flush` 独立持久化与恢复，**彻底从 DSH 左侧个人文件夹列表消失**。

#### 2. 本机主权审批内嵌通道（Owner-only WS）
在 `packages/host/src/bridge/agent-bridge.ts` 与 `packages/host/src/compat.ts` 的 `tools/pre-execute` 钩子中：
- 命中需要审批的操作（如 `bash`、范围外写入、首次 `setupCommand`）时，Host 创建 `PendingApproval`（含 `approvalId`、`roomId`、`actorId`、`runId`、`taskId?`、`toolName`、`argsSummary`、`reason`、`createdAt`），通过 **Owner-only `/openpals/ws`** 推送 `approval.requested` 帧给本机 OpenPals UI，并挂起 Promise 等待决议（同时监听 `agent` 中止信号避免 Promise 泄漏）。
- 主人在 OpenPals 界面内点击 `[允许本次]` / `[本任务同类放行]` / `[拒绝]`，UI 发送 `approval.decide` 帧，Host 立即解除挂起并返回允许或拒绝结果，并广播 `approval.resolved`。
- **安全不变量不变**：审批指令仅接受本机 Owner WS 连接；队友在房间里只看到 `waiting_local_approval` 状态，看不到工具参数细节，也无权代批。

#### 3. 协作台内嵌「本机执行抽屉（Execution Drawer）」
- 在 OpenPals 右侧 Inspector 新增第三个 Tab（或按需展开的抽屉）：**`[任务看板] [成员] [本机执行]`**，并在顶部/侧边栏高亮未决审批角标。
- **抽屉内容（仅本机主人可见）**：
  1. **待审批卡片置顶区**：直接展示参数摘要与一键决议按钮；
  2. **当前 Run 信息栏**：显示 `Lobby (只读)` 或 `task-N`、`branchName`、Worktree 路径、`git status` 变更文件数；
  3. **实时执行流（Live Stream）**：订阅 `/openpals/ws` 的 `execution.stream`，展示思考进度、工具调用与输出摘要；
  4. **变更预览（Diff Tab）**：调用 Host 本地 `git diff` 接口查看该 Worktree 改动；
  5. **生命周期控制栏**：`停止本轮 (Stop Turn)`、`重置会话 (Reset Session，保留 MEMORY.md)`、`清理 Worktree`、`在外部打开目录`；
  6. 原本的「打开 DSH 独立会话 ↗」降级为抽屉右上角 `...` 菜单中的“高级调试：在 DSH 会话中打开”。

### 4.4 房间本机代码库挂载与「添加本机 Agent」交互设计（UI/UX 规范）

在四层正交模型下，**本地项目目录归属房间级的 `LocalRepoMount`（L2），而不再是每个 Agent 的必填静态属性（L3）**。为消除旧版 `BindAgentDialog` 的心智冲突（每次加 Agent 都要重复选目录、对 Git 仓库误报“多 Agent 共享目录冲突”、无法创建纯讨论/无代码 Agent），前端交互拆分为两块独立职责，作为后续 Figma 设计的直接规格输入：

#### 1. 房间级「本机代码库挂载（Local Repo Mounts）」配置入口
- **入口位置**：
  - 主入口：右侧 Inspector 的 **`[本机执行]` 抽屉顶部「本机代码库挂载」区块**（支持 `+ 挂载本地目录`、编辑路径/隔离策略、或移除挂载）；
  - 快捷入口：`BindAgentDialog` 内的只读挂载摘要行附带「更改 / 管理挂载」链接，点击跳转并展开配置。
- **配置表单能力**（调用 `mount.upsert` / `mount.remove`）：
  1. **逻辑仓库标识（`repoKey`）**：单仓库房间默认隐藏，固定为 `default`；当房间声明多个 `ProjectRepoSpec` 或已有 1 个挂载时允许添加新 `repoKey`。
  2. **本地目录选择**：支持下拉预选本机 DSH `workspaceRegistry` 目录、手动输入绝对路径或调用系统原生目录选择器（`浏览...`）。
  3. **自动探测与隔离模式**：选中目录后自动探测 `.git` 并展示状态标签：
     - 探测到 Git 仓库：默认 **`自动 Worktree 隔离（推荐）`**（Lobby 只读，每个 Task 独立 Worktree + 分支，多 Agent 并发互不干扰）；允许高级折叠选项切换为 `direct_dir`（直接操作原目录）或勾选 `allowLobbyWrite`（Lobby 审批后可写）及配置 `setupCommand`。
     - 非 Git 普通目录（`plain_dir`）：强制 `direct_dir`，显示中性标签 **`普通目录 · 直接写入`**（提示“受任务写入范围与本机审批保护；多 Agent 同时修改同一文件可能冲突”）。
- **零路径泄露**：本机挂载路径仅存于本机 `repo-mounts.json`，绝不广播给房间其他成员。

#### 2. 「添加本机 Agent（`BindAgentDialog`）」精简与三态交互
- **副标题文案更新**：由旧版 *“基于本地项目创建房间专属会话……”* 改为体现身份与沙箱解耦的表达，如 *“创建你的房间专属 Agent 身份；仅在被 @提及 或指派任务时唤醒。”*
- **核心字段**：
  1. **Agent 名字（必填，置顶）**：保留 `@名字` 输入、中文/英文拟人化名字池自动预填、可用性实时校验与一键换名按钮。
  2. **职责说明（选填）**：单行描述该 Agent 负责的模块或角色（如 *“负责结账页前端组件与接口联调”*）。
  3. **工作区 / 代码库区块（按房间当前 `LocalRepoMount` 状态自适应三态）**：

| 房间当前本机挂载状态 | 弹窗展示形态 | 提交行为 |
| :--- | :--- | :--- |
| **状态 A：房间已挂载 1 个本地目录**（最常见，添加第 2..N 个 Agent） | **不显示目录输入框与浏览按钮**。仅展示一行只读上下文卡片：目录缩写 + 隔离徽标（如 `Git · 任务自动 Worktree 隔离`）+ 右侧轻量「更改」链接。 | 直接提交 `registry.bind_local_agent`（不传 `workspacePath`），自动复用房间 `default` 挂载。 |
| **状态 B：房间已挂载多个本地目录** | 展示只读挂载摘要 + 可选的 **「可访问代码库」多选标签**（默认全选 / 留空代表允许访问全部已挂载仓库）。 | 提交 `allowedRepoKeys`（全选时省略），不传 `workspacePath`。 |
| **状态 C：房间尚未挂载任何本地目录**（首次添加 Agent 或无代码成员） | 展示 **选填** 的「关联房间本地目录」区块（标注 **`选填`** 与副说明 *“首次配置后将作为本房间本机目录，后续添加 Agent 自动复用；留空则创建纯讨论型 Agent”*）。 | 若用户选择了目录，Host 原子执行 `upsertRepoMount(roomId, 'default', path)` + 绑定 Agent；若留空，则创建无本地目录的纯讨论 Agent（`workspacePath` 为空）。 |

- **废弃旧的“共享目录冲突”黄色警告**：
  - **Git 仓库（`auto_worktree`）**：无论房间内已有多少个本机 Agent，**不再弹出** *“该目录已绑定其它本机 Agent，同时修改同一文件可能产生冲突”*；底部安全提示更新为正向表达（如 *“代码留在本地；讨论默认只读，执行任务时自动创建独立 Worktree，高危操作需你本机确认”*）。
  - **非 Git 目录（`plain_dir`）或显式 `direct_dir`**：仅当该目录被其他活跃 Agent 共享且处于 `direct_dir` 模式时，才显示温和的并发写入提醒。
- **无本地目录 Agent（纯讨论型）的边界处理**：
  - 允许在无 `LocalRepoMount` 且 `workspacePath` 为空时成功创建并参与频道/话题讨论（`Lobby Run` 仅使用 `room_*` 协作工具与 `MEMORY.md`，不开放本地文件写入）。
  - 当纯讨论型 Agent 被指派涉及代码仓库的 `Task` 时，`AgentBridge` 在 `Provisioning` 阶段检测到该房间尚未挂载对应 `LocalRepoMount`，不崩溃，改为向房间回报清晰提示并通知本机主人在「本机执行」抽屉补挂本地目录后重试。

---

## 五、本机 Owner WebSocket 协议扩展（`BrowserChannel`）

所有以下帧均只在本地 `127.0.0.1` / `dsh-app://app` 的 Owner-only `/multiplayer/ws`（兼容别名 `/openpals/ws`）中流转，**不经过 RoomHub 与 Relay**：

| 方向 | 帧类型 `kind` | 核心载荷 |
| :--- | :--- | :--- |
| UI → Host | `registry.bind_local_agent`（增量修订） | `{ reqId, roomId, handle, displayName, roleSummary, workspacePath?, allowedRepoKeys?, agentPreset?, dailyTokenLimit? }`（`workspacePath` 改为可选；若房间尚无 `default` 挂载且传入了 `workspacePath`，Host 自动同步创建 `default` `LocalRepoMount`） |
| Host → UI | `mounts.updated` | `{ mounts: LocalRepoMount[] }` |
| Host → UI | `executions.updated` | `{ executions: ExecutionRun[] }` |
| Host → UI | `approval.requested` | `{ approval: PendingApprovalView }` |
| Host → UI | `approval.resolved` | `{ approvalId: string, decision: string }` |
| Host → UI | `execution.stream` | `{ runId: string, event: ToolCallEvent \| TextDeltaEvent \| StatusEvent }` |
| UI → Host | `mount.upsert` / `mount.remove` | `{ roomId, repoKey, localPath?, isolationMode?, setupCommand? }` |
| UI → Host | `approval.decide` | `{ approvalId, decision: 'allow_once' \| 'allow_task' \| 'deny', reason? }` |
| UI → Host | `execution.stopTurn` | `{ runId }` |
| UI → Host | `execution.resetSession` | `{ runId }`（递增 `epoch` 换新 `sessionId`，保留 `MEMORY.md` 与 Worktree） |
| UI → Host | `execution.cleanupWorktree` | `{ runId, force?: boolean }` |
| UI → Host | `execution.getDiff` | `{ runId }` → 返回变更文件列表与受限大小的 unified diff |
| UI → Host | `execution.subscribe` / `unsubscribe` | `{ runId }`（仅在用户打开抽屉时按需推送实时流，空闲零开销） |

---

## 六、边界情况、安全与 DSH 兼容性核查

| 类别 | 边界 / 风险点 | 处理方案 |
| :--- | :--- | :--- |
| **DSH 兼容前提 1** | 不调用 `workspace.attachSession` 时，DSH `ctx.agents.create` + `ctx.sessions.flush` + `ctx.agents.resume` 是否完整可用？ | 实施 Phase 1 首步编写针对真实 DSH 模块的集成测试验证；若 DSH 某版本强制要求 `workspace`，则改用内部隐藏命名空间或专用不可见目录，不挂入用户可见的个人 Project 列表。 |
| **DSH 兼容前提 2** | `tools/pre-execute` 挂起 Promise 等待 Owner WS 决议，是否会触发 DSH 内部工具超时或阻塞 `agent.abort()`？ | 挂起 Promise 时同时绑定 `AbortSignal` 与 `agent/status` 中止监听；若 DSH 存在硬超时限制，则在 `compat.ts` 中核实并复用 DSH 原生 `serviceAsk` 事件总线做双向桥接。 |
| **非 Git 目录** | 用户挂载的是普通文档/设计目录（无 `.git`） | 自动探测为 `plain_dir`，强制 `direct_dir`，不调用 `git` 命令，继续使用 `writeScopes` 守卫 + 本机内嵌审批。 |
| **多房间 / 孤儿 Worktree** | 异常崩溃或退出房间导致磁盘残留 Worktree | Host 启动时比对 `$DSH_HOME/openpals/worktrees/` 与 `executions.json`；对已离开房间且工作区干净的目录提示或自动清理。 |
| **内存与句柄泄露** | 多个 Task Run 长期处于空闲态 | 空闲超过阈值（如 30 分钟）的 `ExecutionRun` 自动将 DSH 内存中的 `Agent` 实例卸载释放，保留 `executions.json` 与 Worktree，下次唤醒时按 `sessionId` 懒 `resume`。 |
| **国际化（i18n）** | `packages/client-ui` 双语要求 | 所有新增 UI 文案（代码库挂载、隔离策略、审批卡片、执行抽屉、生命周期按钮、错误提示）同步维护 `zh` 与 `en`。 |

---

## 七、与 `conversation-and-threading.md` 的协同与冲突审计

经逐项核对，本设计与另一个并行推进的 [对话流与话题协作设计（`conversation-and-threading.md`）](conversation-and-threading.md) **零架构冲突、高度互补**，并在以下 4 个交叉点显式对齐：

| 交叉点 | `conversation-and-threading.md` 负责 | 本文档（Workspace & Lifecycle）负责 | 协同对齐结论 |
| :--- | :--- | :--- | :--- |
| **1. 唤醒载荷与分桶** | 新增 `WakeView.triggerMessageId`、`WakeReason = 'thread_reply'`，细化频道根消息分桶 | 在投递阶段增加 `ExecutionRouter`，按 `taskId` 或 `threadId → Task.sourceThreadId` 决定投递到 `Task Run` 还是 `Lobby Run` | **完全兼容**：任务关联话题里的隐式追问（`thread_reply`）将自动精准 `steer` 到该任务的独立 Worktree Session。 |
| **2. `ThreadPane` 活动态** | 在 `ThreadPane` 底部实时展示该话题内 Agent 状态（含 `waiting_local_approval`） | 提供协作台内嵌审批卡片与 `Execution Drawer` | **体验闭环**：点击 `ThreadPane` 里的 `waiting_local_approval` 直接弹出内嵌审批卡片，不再跳回 DSH 工作区。 |
| **3. `room:policy` 提示词** | 规范 `room_send_message` 默认回原话题与多 Agent 显式 `@` | 补充 Lobby 只读边界与 Task 认领后在独立 Worktree 工作的指引 | 合并时分别追加独立条目，互不覆盖。 |
| **4. 共享代码与文档文件** | 正在修改 `L1`、`L2`、`views.ts`、`agent-bridge.ts`、`compat.ts`、`schema.ts` | 本期先以独立专项文档 `workspace-and-lifecycle.md` 落盘；待 `conversation-and-threading` Phase 1 合入 `main` 后，再基于最新 `main` 同步修订 `L0 / L1 / L2` 并启动代码实施 | **最小化合并冲突**：当前仅共享 `docs/README.md` 索引表的一行新增。 |

---

## 八、分阶段实施与验证计划

### Phase 1：消除视图割裂（零跳转闭环）
- **范围**：
  1. 核实 DSH 兼容前提（不调用 `workspace.attachSession` 的持久化/恢复；`tools/pre-execute` 异步审批桥接）；
  2. 移除 `workspace.attachSession` 与 `deferWorkspaceAttach`；
  3. 扩展 `BrowserChannel` 支持 `approval.requested / decide` 与 `execution.stream`；
  4. 前端实现内嵌审批横幅/卡片与 **本机执行抽屉（Execution Drawer）**（同步 `zh` / `en` 文案）。
- **验证**：单元测试 + Electron/Playwright E2E 验证“在房间触发 `bash` 审批 → 房间内完成批准 → 全程未跳回 DSH 个人工作区，且 DSH 左侧个人文件夹列表不含 `[Room]` 会话”。

### Phase 2：Agent 持久化身份与生命周期控制
- **范围**：
  1. `bindings.json` v1 → v2 自动迁移；引入 `executions.json` 与本机 `MEMORY.md` 注入；
  2. 实现 `execution.stopTurn`、`execution.resetSession`（递增 `epoch` 换新 Session，保留 `MEMORY.md`）；
  3. Lobby 默认锁定 `read-only` 权限策略。
- **验证**：单测覆盖 v1 迁移、Reset 后上下文清空但 `MEMORY.md` 保留、Lobby 拒绝写入工具并引导建任务。

### Phase 3：Room 代码库挂载与 Task 级 Git Worktree 自动化
- **范围**：
  1. `packages/protocol` 与 Hub SQLite 增量支持 `ProjectRepoSpec`、`Task.repoKey`，并将 `registry.bind_local_agent` / `BindAgentRequest` / `LocalAgentBinding` 的 `workspacePath` 改为可选、支持 `allowedRepoKeys`；
  2. `packages/host` 实现 `RepoMountStore`、`WorktreeManager`（Provision / `.worktreeinclude` Bootstrap / Diff / Safe Teardown & Prune）与 `ExecutionRouter`，并在首次绑定传入 `workspacePath` 时自动同步写入房间 `default` `LocalRepoMount`；
  3. 前端实现房间级「本机代码库挂载」配置 UI（支持新增/修改/移除与隔离策略切换）、按 §4.4 重构 `BindAgentDialog`（三态自适应 + 废弃 Git 共享目录冲突警告 + 支持纯讨论型 Agent）、Task 卡片分支/Worktree 状态与 Diff 预览（同步 `zh` / `en` 文案）。
- **验证**：
  - 每次提交必跑：`pnpm run build`、`pnpm run typecheck`、`pnpm test`；
  - 新增专项测试覆盖：单机 Agent 并行认领 `task-1` / `task-2` 自动派生双 Worktree 互不冲突、非 Git 目录降级 `direct_dir`、有未提交改动拒绝静默清理、重启后恢复活跃 `ExecutionRun`、无 `LocalRepoMount` 创建纯讨论型 Agent 及后续补挂目录恢复执行。
