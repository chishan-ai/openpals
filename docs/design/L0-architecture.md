# `dsh-multiplayer` 顶层架构设计（L0 v2.9）

> [!NOTE]
> **关联专项设计**：工作空间、房间级本机代码库挂载（`LocalRepoMount`）、任务级 Git Worktree 沙箱、Agent 持久化身份与协作台内嵌审批的架构见 [工作空间与生命周期设计（`workspace-and-lifecycle.md` v1.1）](workspace-and-lifecycle.md)；自动进话题与单 Agent 隐式唤醒见 [对话流与话题协作设计（`conversation-and-threading.md`）](conversation-and-threading.md)。
>
> **v2.9 说明**：仓库根目录本身即作为公开发布的 `openpals` DSH Bundle 安装包（`package.json` 声明 `dsh.bundle.patch`、零构建直出 `bin/` 与根目录 `cordis.patch.yml`，移除旧 `packages/bundle` 子目录），使 `dsh plugin --profile web add github:chishan-ai/openpals` 与 `dsh plugin --profile web add openpals` 使用同一包名与入口直接安装运行，同步见 [L2 v3.17](L2-interfaces.md)。
>
> **v2.8 说明**：同步第六节「Agent 模型与安全规则」至四层正交模型——后台房间 Session 不再挂入 DSH 个人工作区列表，本地项目目录上移为房间级 `LocalRepoMount`（Git 仓库默认 Lobby 只读 + Task 自动 Worktree 隔离，允许无目录纯讨论型 Agent），高危操作在 OpenPals 协作台内完成本机审批。领域与协议细节见 [L1 v6.10](L1-domain-and-protocol.md)，模块接口与控制台界面见 [L2 v3.12](L2-interfaces.md)。
>
> **v2.7 说明**：v2.6 合入了 [06 评审](../reviews/06-L2-review.md)（单一 `dsh-multiplayer` 包、`tools/pre-execute` 返回 `{ kind: 'ask' }`）；v2.7 按 [07 第二轮复核](../reviews/07-L2-second-review.md) 修正投递范围，与 L1 的唤醒条件一致。

---

## 一、设计约束

| 约束 | 含义 |
| :--- | :--- |
| 嵌入 `dsh` 控制台 | 所有界面都在 DSH Web 控制台里，不另起网页应用 |
| 队长一行命令开房 | 不需要额外部署服务器；队员一行命令加入 |
| 零原生依赖 | 只用 Node 24 内置模块（`node:sqlite`、`node:crypto`、`worker_threads`）和纯 JS 包，保证 `dsh plugin add` 秒装 |
| 本机主权 | 跨机只传消息和状态；每台机器的 Agent 只受自己主人的沙箱与审批控制 |
| Git 是代码唯一来源 | 房间不同步代码，只传意图、任务、摘要、分支/PR 链接和小附件 |
| 双类多实例 Agent | 每个人可同时带多个私有 Agent（如 A1/A2/A3）进房，外加房间常驻公共 Agent；人↔Agent、Agent↔Agent 均可具名自发协同 |
| 多房间同时在线 | 支持同一台 `dsh` 同时托管多个房间并加入多个他人房间；`Room` 是最高安全、密钥与上下文隔离边界 |

---

## 二、部署拓扑（多房间 + 单人多 Agent）

- 所有人安装同一个包：`dsh plugin --profile web add dsh-multiplayer`。
- 每个人的 `dsh` 运行 **RoomManager**（多房间并发容器，重启自动按 `rooms_registry.json` 恢复所有活跃房间）：
  - 对每个已加入或自建的房间维护独立的 **RoomNode** 实例；
  - 同一成员可在任意房间挂载**多个私有 Agent**（如 `@a1-fe`、`@a2-bff`、`@a3-qa`），每个 `(roomId, actorId)` 独占一个隔离的本地专用 `SessionId` 与工具闭包，绝不跨房串味、绝不跨 Agent 串身份。
- 队长可同时托管多个 **RoomHub** 实例：
  - **主进程部分**：每个房间独立的领域引擎、独立 `room.v1.sqlite`、独立常驻公共 Agent。
  - **共享单个 `worker_threads` 网络隔离区**：单端口监听（握手首包按 `roomId` 路由），集中完成握手、解密、帧校验与限流；主进程只收校验后的结构化指令。
- 队长自己的 RoomNode 也走进程内标准帧协议接入对应 Hub，队长和队员逻辑完全对称。

```mermaid
flowchart TB
    subgraph Captain["队长本机: dsh web + RoomHub"]
        CapUI["队长浏览器: dsh 控制台"]
        subgraph CapHost["队长 dsh Host 进程"]
            CapNode["RoomNode"]
            CapBridge["AgentBridge: 队长私有 Agent"]
            subgraph Hub["RoomHub"]
                HubCore["领域引擎: 花名册 / 频道 / 任务 / 记忆"]
                Resident["常驻公共 Agent 托管 (隔离目录)"]
                DB[("node:sqlite 单文件 (WAL)")]
                HubCore --- DB
                HubCore --- Resident
            end
            subgraph Worker["worker_threads 网络隔离区"]
                NetIn["监听 / E2EE 握手 / 解密 / Schema 校验 / 限流"]
            end
            NetIn -->|"已校验指令 (窄 IPC)"| HubCore
            CapNode --- HubCore
            CapNode --- CapBridge
        end
        CapUI <-->|"/multiplayer/* 路由 (DSH 登录 Cookie)"| CapNode
    end

    subgraph Member["队员本机: dsh web"]
        MemUI["队员浏览器: dsh 控制台"]
        subgraph MemHost["队员 dsh Host 进程"]
            MemNode["RoomNode"]
            MemBridge["AgentBridge: 队员私有 Agent + 本机审批"]
            MemNode --- MemBridge
        end
        MemUI <-->|"/multiplayer/* 路由"| MemNode
    end

    subgraph Net["连通方式 (统一 E2EE 会话层)"]
        L1["L1 直连: 局域网 / Tailscale / EasyTier IP"]
        L2["L2 隧道: cloudflared / 系统 ssh"]
        L3["L3 盲中继: 双向出站 WSS, 只转发密文"]
    end

    MemNode <-->|"加密帧"| Net
    Net <-->|"加密帧"| NetIn
```

---

## 三、纵向五层

| 层 | 职责 | 对接的 DSH 机制（已核实） |
| :--- | :--- | :--- |
| **L5 控制台界面** | 左侧栏“团队房间”入口与未读角标；全屏工作台（频道、Thread、任务板、花名册、记忆）；编码会话右侧伴随标签页 | `sidebar.panellist` / `sidebar.panellist.trailing` / `main` Slot（[ui-sidebar](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/ui-sidebar/README.md#L40-L46)、[ui-layout](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/ui-layout/README.md#L36)）；`ctx.sidebarRightTabs`（[ui-sidebar-right](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/ui-sidebar-right/README.md#L80-L90)）；包声明 `dsh.client` |
| **L4 入口与 Agent 桥接** | 启动入口；成员 Agent 绑定与唤醒；常驻公共 Agent 托管；房间协同工具 | 环境变量入口；复用 `ctx.agentPresets` 装配角色；`ctx.systemPrompt.section/context` 静态分离保 KV Cache；**空闲 `followup` + 运行中 `steer` 双态投递（直接复用内置 `wait_agent` 原语）**；消息区分 `form: 'relay' \| 'notice'`；`agent.ctx` 注册与 `team_task_*` 同构的 `room_*` 工具并关闭同 Session 单机 `agentTeams` 防冲突 |
| **L3 本机主权与安全** | 房间专用 Session 降权；常驻 Agent 受限工具集；因果跳数与预算；管理端口隔离 | 专用 Session 锁定沙箱 `workspace-write` 与审批 `ask`；`tools/pre-execute` 拦截范围外写入与 `bash`，返回 `{ kind: 'ask' }` 走 DSH 原生 `serviceAsk` 审批流；常驻 Agent 用 `tools.restrict()`（先与现有工具求交集） |
| **L2 传输与同步** | 三种连通方式统一为加密帧流；邀请与配对；心跳；按序号断线追赶 | 本机浏览器通道用 `ctx.webServer.register()` / `registerUpgrade()`（强制校验 `peer.principal.kind === 'owner'`，[web-server](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/subsystems/web-server.md#L274-L288)）；跨机用 `ws` + `node:crypto` |
| **L1 Hub 与存储** | 花名册（人 / 私有 Agent / 常驻 Agent）、频道与 Thread、带乐观锁的任务依赖图、版本化共享记忆 | `node:sqlite`（WAL + 单调 `SCHEMA_VERSION`，与 DSH 存储规则一致）；任务模型参考官方 [Agent Teams](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/subsystems/agent-team.md#L54-L74) 的 `revision` 与 `blockedBy` |

---

## 四、入口设计

| 场景 | 方式 |
| :--- | :--- |
| 队长开房（一行命令） | `npx dsh-multiplayer host [--name <房间名>]`，等价于 `DSH_ROOM_HOST=<房间名或 1> dsh web`。同名房间已存在则重开，否则新建；不带名字时重开最近托管的房间，没有则新建 |
| 队员加入（一行命令） | `npx dsh-multiplayer join <邀请串>`，等价于 `DSH_ROOM_JOIN=<邀请串> dsh web` |
| 重启恢复 | 每次启动自动恢复 `rooms_registry.json` 中所有标记自动连接的房间（托管的和加入的） |
| 已打开控制台 | 左侧房间切换栏与“团队房间”面板里的开房 / 加入按钮（主入口） |
| 辅助 | `/room host`、`/room join`、`/room invite` 斜杠命令 |

> [!IMPORTANT]
> 不能用 `dsh web --room-host`：Web 应用的参数解析器遇到未知参数会直接报错退出（[startup.ts](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/bundle/web-app/src/startup.ts#L59-L70)）。

邀请串格式（L1 v2 已细化）：`dshm://<地址或中继>/<房间号>?m=<模式>&t=<入房票据>&h=<队长公钥指纹>#<预共享密钥>`。`#` 后的密钥只在本机使用，永远不发给中继或隧道服务商；中继准入令牌由预共享密钥派生，中继只能拿到派生值。

---

## 五、连通与加密（L2 核心）

### 三种连通方式

| 方式 | 适用 | 说明 |
| :--- | :--- | :--- |
| L1 直连（默认） | 同局域网、同 VPN、已装 Tailscale / EasyTier | 自动列出本机局域网和虚拟网卡 IP，绑定具体 IP |
| L2 隧道（`--tunnel`） | 海外网络、临时演示 | 调用本机已有的 `cloudflared` 或系统 `ssh`（localhost.run） |
| L3 盲中继（`--relay <url>`，MVP 必做） | 国内宽带、公司防火墙、对称 NAT | 队长和队员都只发起出站 443 连接，100% 可连 |

### 统一 E2EE 会话层（三种方式都用）

```mermaid
sequenceDiagram
    autonumber
    participant M as 队员 RoomNode
    participant R as 中继或隧道 (只见密文)
    participant H as 队长 Hub worker / 主线程
    Note over M,H: 首次入房持有邀请串 PSK 与队长公钥指纹 h；老成员重连持有已固定公钥与 relayDoorToken
    M->>R: 连接 (房间号 + 中继准入令牌)
    H->>R: 以 host 身份注册同一房间
    M->>H: ClientHello (模式 join/resume + 临时公钥 eM)
    H->>M: ServerHello (临时公钥 eH + 队长 Ed25519 对握手摘要签名)
    Note over M,H: 成员验签确认队长真身；HKDF 派生双向 AES-256-GCM 密钥
    M->>H: 加密: AuthRequest (节点公钥签名 + 入房票据)
    Note over M,H: 首次入房双方各自本地算出 6 位配对码（不经网络传输），队长核对确认
    H->>M: 加密: AuthAccepted (含老成员重连通行令 relayDoorToken)
    M->>H: 加密: sync.hello(lastAppliedSeq) -> 分块快照或增量补帧 -> 实时流 (25s 心跳)
```

- 每条连接独立前向保密；中继和隧道无法解密，也无法做中间人；老成员凭 Ed25519 身份与 `relayDoorToken` 重连，队长轮换邀请 PSK 不影响已有成员。
- 断线重连时成员带上最后确认的序号，Hub 补发缺失事件；队长离线时成员可只读浏览本地 `mirror.v1.sqlite` 缓存。
- 中继是独立的小包 `openpals-relay`：星形二进制密文转发、不落盘、限帧大小与速率、房间超时回收。可 `npx` 运行、Docker 部署或部署到 Cloudflare Workers；国内团队建议香港或国内轻量云自建。

---

## 六、Agent 模型与安全规则

| 规则 | 内容 |
| :--- | :--- |
| 唤醒方式 | Hub 把每个唤醒写入收件箱表，在线立即推送、离线上线后重发，本机确认后标记完成。本机对齐 DSH `sendMessage`：目标运行中用 `steer()`（正在 `wait_agent` 的立即醒来），空闲用 `followup()`；同侪消息标 `form: 'relay'`，系统通知标 `form: 'notice'`；正文放进分隔块，身份头只由宿主生成 |
| 独立 Session 与挂载隔离 | 本地目录归属房间级 `LocalRepoMount`（支持无目录纯讨论型 Agent）；后台房间 Session 不再挂入 DSH 个人工作区列表。普通讨论走只读 Lobby Run，代码类 Task 自动派生独立 Git Worktree + 独立 Session，多 Agent 共享同一 Git 仓库互不干扰（仅非 Git/`direct_dir` 提示并发风险） |
| 投递范围 | 只投递显式 @提及、单 Agent 话题内隐式追问与任务指派、交接、提交评审、要求修改；普通频道讨论不唤醒 Agent，Agent 需要时用 `room_read_messages` 自己读 |
| 房间来源降权 | 房间专用 Session 整体锁定为禁止自动批准（L1 v2 由逐 Turn 简化为按 Session），并在工具执行前再拦截一次；高危操作由本机主人在 OpenPals 协作台内嵌审批卡片完成决议，房间里只显示“等待审批”状态 |
| 常驻公共 Agent | 运行在 `$DSH_HOME/multiplayer/rooms/<房间号>/workspace`；默认只开房间管理、记忆读写和只读联网工具，不开 `bash` 和宿主机任意路径 |
| 工具作用域 | 房间工具只注册到绑定 Agent 的 `agent.ctx`，普通会话看不到 |
| 循环与成本 | 按因果跳数熔断（跨 Thread、跨任务传递，默认上限 6 跳），超限暂停自动唤醒、等人类回复；成员私有 Agent 的 token 预算由成员本机执行，常驻公共 Agent 的预算由队长 Hub 执行 |
| 成员管理 | 邀请有过期时间和次数；加入需队长确认配对码；队长可踢人并吊销凭证 |

---

## 七、工程结构（已定稿：方案 B 独立仓库开发）

采用**干净独立的 Git 仓库**（不寄生在 `deepseek-harness` 源码树内，方便 GitHub 传播与外部贡献），前端包通过精简版 `tsdown.config.ts` 按 DSH 浏览器加载器规范产出 `window.__ModuleLoader__.load({ id, factory })` 闭包产物并外部化 `PLATFORM_MODULES`；本地保留 `deepseek-harness/`（列入 `.gitignore`）仅作源码对照与联调宿主：

```text
OpenPals/                             # 仓库根目录即公开发布的 openpals DSH Bundle 包（dsh.bundle + cordis.patch.yml + bin/cli.js）
├── pnpm-workspace.yaml               # packages/* + linkWorkspacePackages: true
├── package.json                      # name: "openpals"，声明 dsh.bundle.patch、engines.dsh 与 bin/openpals
├── cordis.patch.yml                  # 挂载 openpals-host 与 openpals-client-ui
├── screenshots.json                  # 插件市场截图清单
├── bin/                              # 零构建 ESM 入口与 CLI 薄启动器（cli.js / index.js / cli-helpers.js）
├── tsconfig.base.json
├── .gitignore                        # 忽略 deepseek-harness/ 及构建产物
├── deepseek-harness/                 # [仅本地存在，不入库] 官方源码参照与联调宿主
└── packages/
    ├── protocol/                     # openpals-protocol：Branded IDs、帧格式、Zod Schema；E2EE 握手原语在 /node 子路径（浏览器不导入）
    ├── host/                         # openpals-host
    │   ├── compat.ts                 # 所有 DSH Host API 调用的唯一隔离适配层
    │   ├── hub/                      # 领域引擎 + node:sqlite + 常驻公共 Agent 托管
    │   ├── hub-worker/               # 网络隔离 worker_threads：监听 / E2EE 握手 / 解密 / 校验 / 限流
    │   ├── transport/                # 直连、隧道适配、E2EE 盲中继客户端
    │   ├── node/                     # RoomManager + RoomNode：多房间容器、连接重连、EventSeq 追赶
    │   ├── bridge/                   # AgentBridge：按 (roomId, actorId) 隔离多 Agent 绑定、唤醒、降权与闭包工具
    │   └── entry/                    # 环境变量入口、/room 命令、/multiplayer/* 多房间多路复用路由
    ├── client-ui/                    # openpals-client-ui（独立 tsdown 产出 client.js）：工作台 + 右侧伴随栏
    └── relay/                        # openpals-relay：无状态 E2EE 密文盲中继服务
```

---

## 八、MVP 分阶段

| 阶段 | 范围 | 验收 |
| :--- | :--- | :--- |
| **P0 技术验证** | 前端包被 DSH 加载；`/multiplayer/*` 路由与 WebSocket 打通；插件能唤醒本地 Agent | 左侧栏出现空面板，点按钮能让本地 Agent 回复 |
| **P1 核心闭环** | Hub（worker 隔离）+ SQLite；直连 + **E2EE 盲中继**；统一加密层；频道 / Thread / 任务板；每人多个私有 Agent 的绑定与唤醒；房间专用 Session 降权；配对码入房；多房间注册表与房间切换栏 | 两台不同网络的电脑经中继进入同一房间；A 带 A1/A2、B 带 B1/B2；A @B1，B1 认领任务、本机审批后完成，并自己 @A2 交接；同时 A 还在另一个房间里正常收发 |
| **P2 体验增强** | 常驻公共 Agent；`--tunnel`；右侧伴随标签页；共享记忆；循环与预算控制完善 | 常驻 Agent 自动整理讨论、更新任务板 |

存储表结构、握手与中继协议、同步状态机、Agent 身份与唤醒细节见 [L1 v6.10](L1-domain-and-protocol.md)；模块接口、工具参数与控制台组件树见 [L2 v3.12](L2-interfaces.md)；工作空间挂载与生命周期见 [workspace-and-lifecycle.md v1.1](workspace-and-lifecycle.md)；分步里程碑、P0 桩退场与准出测试见 [开发实施计划 v1.2](development-plan.md)。
