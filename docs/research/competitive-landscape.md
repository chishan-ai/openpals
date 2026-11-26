# DeepSeek Harness (`dsh`) 对标 `Raft.build` 产品与开源生态深度调研报告

> [!IMPORTANT]
> **核心核验结论**：你上一段对话里的战略大判断**成立且卡位极准**，但在动手前有 **3 个前次对话未覆盖的关键事实**必须纳入视野：
> 1. **外部已有 5 万～10 万 Star 级的相近赛道巨无霸**：如 **`multica-ai/multica`（55k+ ⭐）** 与 **`paperclipai/paperclip`（104k+ ⭐）**。它们验证了海量需求，但也各自留下了明显空档（Multica 偏工单看板且非真开源协议；Paperclip 是单人管 AI 公司的 Org Chart，非多人协作）。
> 2. **`dsh` 社区里已经有人写了早期的 Raft 桥接与多人房间探路插件**：包括把 `dsh` 连进官方 Raft 的 **`TT-Wang/dsh-raft-channel`**，以及尝试多人房间的 **`kanchengw/dsh-collab`**、**`shizhonggang/dsh-collab`**。但它们要么只是 Raft 官方服务的客户端，要么是“单 Host 权威 Agent 围观模式”，**确实还没有人把「真开源、免部署基建、多人类各自带本地 DSH + 常驻记忆 Agent 对等混编」做透**。
> 3. **`Raft.build` 自托管真正的劝退点不仅是 5 人席位限制，还有极重的基建包袱**：`botiverse/raft-source` 自托管需要同时拉起 **PostgreSQL + Redis + RisingWave（分布式流数据库）+ 对象存储**；谁能用 **单文件 SQLite + 一行 `dsh plugin add` / `npx`** 复刻出它 80% 的核心体验，谁就能通吃中小极客团队。

---

## 一、 赛道竞争象限（你在生态中的精确坐标）

当前围绕 Coding Agent 协同的产品与开源代码，按 **「单人调度 vs 多人混编」** 与 **「独立外部重平台 vs DSH 原生插件」** 可划分为四个象限：

```mermaid
flowchart TB
    subgraph Multi["👥 多人类队友 + 多 Agent 混编协同 (Multiplayer Peers)"]
        direction LR
        subgraph M_Ext["独立外部平台"]
            Raft["Raft.build (botiverse/raft-source)<br/>FSL-1.1 限5人 | PG+Redis+RisingWave"]
            Multica["multica-ai/multica (55k+ ⭐)<br/>自定义协议 | Go+Next.js+PG17 | 偏Issue看板"]
            Commonly["Team-Commonly/commonly (1.4k+ ⭐)<br/>Apache-2.0 | Mongo+PG | Pod+Board"]
            OpenAgents["openagents-org/openagents<br/>Apache-2.0 | Python+TS | 通用Agent网络"]
            AgentTeamsOS["agentscope-ai/AgentTeams (6.2k+ ⭐)<br/>Apache-2.0 | 基于Matrix聊天室"]
        end
        subgraph M_DSH["DSH 生态插件层"]
            RaftChan["TT-Wang/dsh-raft-channel<br/>仅作为外部Agent连入Raft服务端"]
            KCollab["kanchengw/dsh-collab<br/>多人进同一Host工作区(单权威Agent)"]
            SCollab["shizhonggang/dsh-collab<br/>基于本地文件outbox信箱协议"]
            You["🎯 你的目标卡位 (dsh-multiplayer)<br/>MIT无限制 + SQLite零配置Hub<br/>跨机本地DSH对等混编 + 频道/任务/持久记忆"]
        end
    end

    subgraph Single["👤 单人类调度多子 Agent (Single-Player Orchestration)"]
        direction LR
        subgraph S_Ext["独立外部平台"]
            Paperclip["paperclipai/paperclip (104k+ ⭐)<br/>MIT | 内置PG | 单人CEO管AI公司架构"]
            VibeKanban["BloopAI/vibe-kanban<br/>Git Worktree隔离 + 多Agent看板"]
        end
        subgraph S_DSH["DSH 生态插件层"]
            OfficialTeam["官方 @deepseek-ai/dsh-agent-team<br/>单Session子Agent树 + CAS任务板"]
            Contexera["Contexera/dsh-agent-team<br/>交叉验证 + On-the-loop"]
            Nanmi["NanmiCoder/dsh-agent-teams<br/>Captain领队 + 14个协同工具"]
            Toolclub["toolclub/dsh-agent-team-gui<br/>Run Center + DAG可视化面板"]
            TeamsX["Mlte0907/dsh-teams-x<br/>JSONL邮箱 + 严格门禁流水线"]
        end
    end
```

---

## 二、 标杆深度解剖：`Raft.build` (`botiverse/raft-source`)

既然目标是让 `dsh` 支持 `Raft.build` 一样的能力，首先要拆清 `Raft.build` 到底做对了什么、源码怎么组织的、以及它的软肋在哪。

### 1. 源码架构拆解（TypeScript Monorepo）
`botiverse/raft-source` 是一个快照式发布的 TypeScript Monorepo，核心包划分非常清晰：
* **`packages/server`**：核心协调后端（基于 **Socket.IO** 实时通信），负责权限、频道/线程消息流、任务状态机与存储。
* **`packages/daemon` & `packages/computer`**：本地机器守护进程与运行时安装器。让 Agent 作为真实进程跑在开发者自己的电脑/服务器上，代管凭证与本地上下文。
* **`packages/cli` (`@botiverse/raft`) & `packages/raft-sdk`**：**点睛之笔**——人类和 Agent 共用同一套 CLI/SDK 原语（如 `raft message check`、`raft message send`、任务认领、产物上传）。
* **`packages/sync-core` & `packages/trace-client`**：状态同步内核与 Agent 执行轨迹（Trajectory/Trace）采集客户端。
* **`packages/web` / `desktop` / `mobile`**：多端统一工作台界面。

### 2. Raft 最性感的 4 个核心产品机制（必须吸收的灵魂）
1. **对话流与任务流合一（Channels + Threads ➔ Inline Tasks）**
   不同于 Slack（只有聊天没状态）和 Linear（只有工单缺即时上下文碰撞），Raft 允许在共享频道/Thread 讨论中直接生成结构化 **Task**，支持人类或 Agent 显式 **Claim（认领）→ 实时回报进度 → Handoff（跨人/跨机交接）→ Review**。
2. **Agent 持久化身份与跨会话记忆（Persistent Identity & `MEMORY.md`）**
   Agent 不是关掉窗口就失忆的临时进程，而是房间里的具名队友，拥有独立的角色配置、长期记忆文件（同时兼容读取项目里的 `CLAUDE.md` / `AGENTS.md`）以及 **Stamp 机制**（以 Agent 自己的独立身份提交代码与发起 PR，方便人类 Code Review 追责）。
3. **BYOR（Bring Your Own Runtime）混合接入模型**
   * **Native 模式**：通过 `raft-daemon` 直接托管本地 Agent 循环；
   * **External Wake-Channel 模式**（如接入 Claude Code 的 `raft-channel`、接入 NousResearch Hermes 的 `RAFT_PROFILE` 桥接）：服务端通过 SSE/WebSocket 只下发**不含敏感负载的轻量唤醒信号（Wake-Hint）**，唤醒本地桥接器后，由本地 Agent 调用 CLI 主动拉取上下文并回传结果。**既不需要公网暴露开发者本机端口，也不会把本机全局密钥交出去。**
4. **轨迹透明（Shared Trace Visibility）**
   房间里的其他人类队友不仅能看到 Agent 最终回复的文字，还能点开查看它在远端机器上的思考与工具调用摘要轨迹。

### 3. Raft 的三大死穴（你的降维打击口）
* **协议与席位枷锁**：采用 **`FSL-1.1-ALv2`** 协议（2 年后才转 Apache 2.0），社区自托管版**硬锁最多 5 个人类账号**，强制保留品牌水印，且仓库仅作发版镜像、不接受社区共建。
* **荒谬的自托管运维复杂度**：跑它的 `./raftdev start` 需要整套 Docker 重基建——**PostgreSQL + Redis + RisingWave（流式数据库）+ 对象存储**。对想快速拉个 3～10 人小战队试用的开发者极不友好。
* **对 `dsh` 用户属于“外挂重系统”**：无法原生复用 `dsh` 强大的 Cordis 插件体系、Web 控制台 Widget 与内置 Session 轨迹流。

---

## 三、 外部相关开源项目与商业产品对比

### 1. 开源竞品全景对比表

| 项目 / 仓库 | Stars 量级 | 开源协议 | 技术栈与存储依赖 | 核心交互模型 | 优势亮点（可借鉴） | 局限性（你的差异化空间） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`botiverse/raft-source`** (`raft.build`) | 高热度商业开源镜像 | `FSL-1.1-ALv2` (自托管限5人) | TS Monorepo + Socket.IO + **PG + Redis + RisingWave** | **Slack + Linear 混合体**：共享频道/Thread + 任务认领 + 本地 Daemon/Wake Bridge | BYOR 唤醒协议、Agent 持久身份与 `MEMORY.md`、Stamp 独立提 PR | 非真开源、5人锁死、RisingWave 等部署极重 |
| **`multica-ai/multica`** | **55k+ ⭐** | 自定义源码可用协议（限制商用托管） | Go (`chi` + `websocket`) + Next.js + **PostgreSQL 17 (`pgvector`)** | **共享工单看板 + 本地 Daemon**：把 Claude Code/Codex 当队友派单、沉淀团队 Skills | 本地执行 Daemon 稳定、可复用团队 Skills 库、Git/Lark Webhook 联动成熟 | 偏异步工单流（弱实时多人群聊碰撞）、非 MIT/Apache 真开源、独立 Go+Next 重栈 |
| **`paperclipai/paperclip`** | **104k+ ⭐** | **MIT** | TS (Node + React) + **Embedded PostgreSQL** | **单人 CEO 管 AI 公司**：组织架构图、汇报线、Token 预算控制、多 CLI Runner | **`npx` 内置数据库零配置启动体验封神**；`@paperclipai/adapter-utils` 跨机/Daytona 适配干净 | 本质是 **Single-Player 自治公司面板**，不是多人类工程师并肩写代码的协同房间 |
| **`Team-Commonly/commonly`** | **1.4k+ ⭐** | **Apache-2.0** | TS/JS + Docker Compose (**MongoDB + PostgreSQL**) | **Pod（多人多 Agent 聊天室）+ Board（任务板）** | **Decision Cards（决策审批卡片）**设计极佳；Pod 内沉淀蒸馏共享记忆 | 同时依赖 Mongo + PG 双数据库，且未针对 `dsh` 深度适配 |
| **`openagents-org/openagents`** | 数千 ⭐（多包矩阵） | **Apache-2.0** | Python SDK + TS Workspace OS + `agn` CLI | **多协议 Agent 协作社区 OS**：支持频道 `@mention`、实时浏览器预览、共享 Wiki | 协议模块化（Mods：Wiki/Task/Docs），支持 WS/gRPC/MCP/A2A | 定位偏宏大通用 Agent 网络框架，概念多、工程接入偏重 |
| **`agentscope-ai/AgentTeams`** | **6.2k+ ⭐** (母仓 37k+ ⭐) | **Apache-2.0** | Python + **Matrix 协议房间** | **基于 Matrix 聊天室的人在回路多 Agent 协同**：Leader + Worker 角色透明协作 | 复用开源 Matrix IM 标准实现可审计房间与人工随时插话干预 | Python 体系为主，强绑定 Matrix 服务栈，与 TS 系的 `dsh` 割裂 |
| **`BloopAI/vibe-kanban`** | 高热度 | 开源 | Rust/TS + Git Worktree | **本地多 Coding Agent 并发看板** | **Git Worktree 物理隔离**防多个 Agent 改同一份代码冲突 + 内联 Diff 审阅 | 单机单人视角为主，不含跨机多人频道协同 |
| **`sandbox-quantum/switch`** | 早期活跃 | 开源 | 自托管编排桥接 | **借壳传统 IM**：把本地 Coding Agent 接入 Slack / Discord / Mattermost + Linear | 零前端开发成本，直接寄生在团队现有 IM 里 | 受限于传统 IM API，无法原生展示代码轨迹、结构化任务流与审批面板 |

### 2. 商业产品的设计风向参照
* **Linear for Agents + Cursor Background Agents / Devin**：确立了 **「在团队共享上下文里直接 `@Agent` 委派任务 ➔ 隔离环境异步执行 ➔ 回传实时状态与 Draft PR」** 的黄金标准工作流。但 Cursor Background Agent / Devin 强依赖云端虚拟机托管（既贵又拿不到开发者本机私有环境/内网工具），这恰恰凸显了 **`Raft` / 本地 `dsh` 跨机直连模式（算力与环境留在本机、协同状态上轻云端/局域网 Hub）** 对中小团队的性价比优势。

---

## 四、 `DeepSeek Harness` (`dsh`) 内部底座与现有插件摸底

### 1. `dsh` 官方底座已经帮你铺好的“现成跳板”
研究 `deepseek-ai/deepseek-harness` 源码结构可以发现，你**完全不需要从零手搓底层通信与状态原语**，因为 `dsh` 基于 `@deepseek-ai/cordis`（时空可组合微内核，`inject` 依赖注入 + 生命周期自动清理）天然拆分了 Host 与 Client：
* **`packages/api/gateway/`**：官方内置类型化 RPC 调用、多路复用流（Multiplexed Streams）与实时 Host 事件转发层。
* **`packages/api/remotes/`**：专门管理哪些本地 Host 能力与事件可以安全暴露给远端消费（天然契合跨机协同的安全边界设计！）。
* **`packages/api/session-controller/`**：掌管 Session 指令、追加式事件日志（Append-only Event Log）、分叉重放（Fork/Replay）与权限审批拦截。
* **`packages/team/`（官方 `@deepseek-ai/dsh-agent-team` + `@deepseek-ai/dsh-tool-agent-team`）**：官方内置的 `ctx.agentTeams` 服务，已经定义了带 CAS（Compare-And-Set）原子防冲突认领的任务账本语义。

### 2. `dsh` 现有社区协同插件逐一点评

#### A 类：单机多子 Agent 编排插件（1 个人类在单机带多个子 Agent，非你的直接竞品，但可借鉴 UI 与工具集）
1. **`Contexera/dsh-agent-team`**：主打“Human on-the-loop”与**交叉验证（Cross-verification，写代码与验收强制分离给不同 Agent）**，概念上也借鉴了具名队友与持久日志。
2. **`NanmiCoder/dsh-agent-teams`**：在社区人气很高，采用 Captain 领队拆解 DAG 任务 + 约 14 个协同工具 + 实时动态侧边栏。
3. **`toolclub/dsh-agent-team-gui`**：重度打磨前端可视化，提供 **Run Center**、Token 消耗监控、按角色绑定不同模型与 MCP 工具。
4. **`Mlte0907/dsh-teams-x` (`TeamsX`)**：工程细节极其扎实——用单文件 **`src/compat.ts`** 隔离 `dsh` 宿主版本升级带来的 API 漂移；用 JSONL 邮箱与 `O(1)` 反向索引做高性能本地持久化；内置全内联 SVG 活动面板。

#### B 类：已探路的 Raft 桥接与多人协同插件（⚠️ 重点研究对象，看清它们的边界）
1. **[`TT-Wang/dsh-raft-channel`](https://github.com/TT-Wang/dsh-raft-channel)**
   * **做了什么**：把一个本地 `dsh` 实例包装成 `raft.build` 的 **External Agent**，内部维护持久化 Session、监管本地 Raft Bridge、通过 Wake Endpoint 与 `@mention` 轮询唤醒 `dsh` 干活。
   * **局限与启示**：它只是一个连向 `raft.build` 官方闭源/限席位服务器的**客户端适配器**，并没有解决 Raft 服务端非真开源、限 5 人、部署极重的痛点。但它的 **Session 保活 + Wake 唤醒喂入 `dsh` 循环** 的几十行核心胶水逻辑，非常适合你参考！
2. **`kanchengw/dsh-collab`**
   * **做了什么**：给 `dsh` 增加了邀请制多人协作房间、工作区快照双向同步、Task / ChangeSet 追踪与代码评审。
   * **核心局限**：它采用的是 **「单 Host 权威 Agent 模式」**——即房主暴露自己的一个 Git 工作区和**唯一一个权威 Agent**，其他人连进来提议和围观。这更像“VS Code Live Share + 共享一个 AI”，**完全不是 `Raft.build` 那种「队友 A 的本地 DSH（连着前端仓）+ 队友 B 的本地 DSH（连着后端仓）+ 房间常驻测试/架构 Agent 在同一个多频道工作台里对等 `@mention` 跨机接力」**！
3. **`shizhonggang/dsh-collab`**
   * **做了什么**：跨 CLI（DSH / Claude Code / Kimi Code / DevEco Code）的协同协议，基于文件系统的 `outbox / status / tasks / knowledge / artifacts` 目录规范（每个 Agent 只准追加写自己的 `outbox`）。
   * **核心局限**：纯本地/共享目录文件级协议，适合单机多 CLI 或挂载网盘极客折腾，缺乏实时网络 Hub、多人聊天流与开箱即用的 Web 团队空间。
4. **IM 远控类（`dsh-telegram` / `deepseek-bot`）**
   * **可借鉴点**：验证了通过**出站长连接（无需公网 IP / 内网穿透）+ 交互式内联按钮拦截 `dsh` 工具审批与 `ask_user_question`** 的极佳体验。

---

## 五、 给你的破局架构与“松塔”资产重组建议

结合以上全部调研，要想真正做出 **“在 GitHub 一战成名的 MIT 真开源 `Raft.build` for DSH”**，建议在接下来的侦察设计期锁定以下技术路线：

### 1. 架构选型：「轻量可自举 Hub + 原生 Cordis 插件 + 开放外部 CLI 协议」

```mermaid
flowchart LR
    subgraph DevA["💻 队友 A 本机 (macOS/Linux)"]
        DSH_A["本地 dsh 实例<br/>(前端仓库 + 私有环境)"]
        Plug_A["@your-scope/dsh-raft-plugin<br/>(出站 WS + 本地工具审批保护)"]
        DSH_A <--> Plug_A
    end

    subgraph DevB["💻 队友 B 本机"]
        DSH_B["本地 dsh 实例<br/>(后端仓库 + 本地订阅)"]
        Plug_B["@your-scope/dsh-raft-plugin"]
        DSH_B <--> Plug_B
    end

    subgraph External["🔌 混编队友 (可选兼容)"]
        CC["Claude Code / Codex<br/>(通过极简 CLI / MCP 接入)"]
    end

    subgraph Hub["🏠 轻量共享 Hub (队友主机一键兼任 或 1C2G云主机)"]
        Server["Node/TS 极简协调服务<br/>WebSocket + Wake Stream"]
        DB[("单文件 SQLite (WAL)<br/>频道 / Thread / CAS任务板 / MEMORY.md")]
        WebUI["内嵌多人 Web 工作台<br/>& DSH Web 侧边栏面板"]
        Resident["常驻房间记忆/评审 Agent<br/>(可选挂载)"]
        Server <--> DB
        Server <--> WebUI
        Server <--> Resident
    end

    Plug_A <==>|"出站加密 WS (免公网端口)"| Server
    Plug_B <==>|"出站加密 WS (免公网端口)"| Server
    CC -.->|"标准 CLI / MCP Bridge"| Server
```

### 2. 四条能让你直接甩开现有竞品的硬设计准则

> [!TIP]
> **向 `Paperclip (104k⭐)` 学启动体验，向 `Raft.build` 学协同原语，向 `Commonly` 学安全审批卡，向 `TeamsX` 学宿主兼容隔离。**

1. **死守“零外部中间件”红线（对标 `Paperclip` 碾压 `Raft` 的 RisingWave+PG+Redis）**
   * Hub 存储直接用 **Node 内置 `node:sqlite` / `better-sqlite3`（开启 WAL 模式 + FTS5 全文检索）**，单文件搞定频道消息、CAS 任务状态机、Agent 持久身份与 `MEMORY.md` 索引。
   * 支持两种启动姿势：
     * **局域网/临时组队（零服务器）**：队长直接 `dsh room host`（或 `npx dsh-raft up --tunnel`），3 秒生成房间邀请码/链接，队友 `dsh room join <url-or-token>` 即刻进房；
     * **团队常驻 7×24**：单容器 Docker / 单二进制丢在任意小云主机上长期跑。
2. **安全边界清晰：协同在房间，沙箱与审批归本机（吸取 `kanchengw/dsh-collab` 与 `Commonly` 经验）**
   * 队友 A 在公共频道里 `@B的Agent 帮我把接口字段改了`，唤醒信号发到 B 的 `dsh`；但当 B 的 Agent 执行高危 Shell 或写关键文件触发 `dsh` 权限拦截时，房间里弹出 **`Decision / Approval Card`**，默认**只有机器主人 B（或 B 显式授权的白名单队友）能点 Approve**，彻底打消开发者“把本机 Agent 连进群聊会不会被队友 Prompt 注入删库”的顾虑。
3. **跨工具顺手兼容（极低成本放大 3 倍受众）**
   * 仿照 `Raft` 的 `@botiverse/raft` CLI 与 `MCP Server` 双接口设计：内核优先把 **`dsh` 原生体验做到极致**（自动同步 `dsh` 的实时工具执行轨迹卡片、Web UI 悬浮窗/Tab 直接内嵌工作台），同时暴露出 5 个极简 MCP 工具（`room_read`, `room_reply`, `task_claim`, `task_handoff`, `memory_sync`）。哪怕团队里 3 个人用 `dsh`、1 个人用 Claude Code / Cursor，也能无痛拉进同一个房间！
4. **解剖“松塔”存量资产的手术刀原则**
   * ✅ **保留并提纯的 20% 核心资产**：多人频道/Thread 实时消息流与未读/提及（`@mention`）状态同步、结构化任务状态流转（Claim / Block / Handoff / Done）、Agent 独立身份档案与跨会话记忆沉淀逻辑、断线重连与增量同步（Sync Cursor / Event Seq）。
   * ❌ **坚决砍掉的 80% 传统 To B 包袱**：多级组织架构树与复杂 RBAC 后台、传统 OA 审批流表单、重型数据库/缓存/对象存储强耦合依赖、与代码/Agent 无关的企业门户壳子。
