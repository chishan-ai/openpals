# `dsh-multiplayer` 工程开发实施计划（v1.2）：P1 里程碑拆解、P0 桩退场与测试准出标准

> [!NOTE]
> **v1.2 说明**：二轮严格自审修正：(1) 修复 M4→M6a 过渡期 `T0` 单测与 `/multiplayer/ws` 断裂问题（M0 先将 `p0-contracts.spec.ts` 解耦为直测 `compat.ts`，M4–M5b 保留 P0 WS 兼容适配直至 M6a 原子切换）；(2) 补齐前端“打开会话”前置 `registry.ensure_agent_session` 惰性建会话帧与 `@deepseek-ai/dsh-client-ui-workspace` 清单声明；(3) 明确快照 `N = 50` 与单块 `<= 128 KiB` 分片规则（防撑爆盲中继 256 KiB 上限）及 `mirror.v1.sqlite` 表范围；(4) 补齐本地已读游标 `lastReadSeq` 与 `room.mark_read` 角标清零机制；(5) 将限速默认参数直接定稿入 [L1 v6.3](L1-domain-and-protocol.md) 并修正文内残留编号。
>
> **v1.1 说明**：自查修正：M5、M6 各拆成两段并修正依赖顺序；本机身份与房间注册表提前到 M3；补上瞬态活动态上报、空会话防劫持、“打开会话”导航依赖；M7 增加真机双网络与真实桌面版人工验收；修正表数量与事件数量；测试分层改名 T0–T3，避免与 L0/L1/L2 文档名混淆。
>
> **v1 说明**：承接 [L0 v2.7](L0-architecture.md)、[L1 v6.3](L1-domain-and-protocol.md)、[L2 v3.3](L2-interfaces.md) 与 [08 P0 技术验证报告](../reviews/08-P0-report.md)。L0–L2 定义了“系统长什么样”，本文档定义“怎么一步步写出来、每步测什么、什么标准才算过关”，作为进入 P1 编码前与每一轮代码 Review 的验收标尺。

---

## 一、研发与交付纪律

1. **一里程碑一短分支**：P1 拆分为 `M0`（工具链固化）与 `M1`–`M7`（其中 M5、M6 各拆为 a / b 两段，共 9 个功能分支），每个里程碑在独立 `feat/p1-m*` 分支开发，严禁跨多个里程碑堆大爆炸提交；单分支改动（不含锁文件与测试夹具）超过约 1,500 行时必须再拆。
2. **契约先行**：实现过程中凡需调整公开 TypeScript 签名、帧结构、SQLite 表或安全规则，**先修改 L1 / L2 文档并递增版本号，再修改代码**。
3. **DSH 耦合唯一出口**：所有对 `@deepseek-ai/*` 的运行时调用严格收口在 [`packages/host/src/compat.ts`](../../packages/host/src/compat.ts)，`RoomHub`、`RoomNode`、`protocol`、`relay` 保持纯 Node / Web 标准接口，可脱离 DSH 独立单测。
4. **每步准出门禁（Definition of Done）**：每个里程碑合并 `main` 前必须同时满足：
   - `pnpm run build` 与 `pnpm run typecheck` 零错误、零警告；
   - 本里程碑要求的正向、异常、并发与安全边界单测 / 集成测试全部通过，且已有回归套件不退化；
   - 完成一次独立严格代码 Review 并清零 High / Medium 问题后，以 `git merge --no-ff` 合入 `main`。

---

## 二、P1 与 P2 精确切刀矩阵

为防止开发过程中范围蔓延，P1（核心闭环 MVP）与 P2（体验增强）在各层的精确边界规定如下：

| 维度 | P1 核心闭环（M1–M7 必须交付） | P2 体验增强（P2.1–P2.4 交付） | 预留与兼容策略 |
| :--- | :--- | :--- | :--- |
| **SQLite 表结构** | 启用完整 L1 §3.2 全部 13 张 `STRICT` 表 + 1 个 FTS5 虚表 + FTS5 `trigram` + 保留清理策略（`event_log` 10,000 条、`command_receipts` 5,000 条、已确认 `pending_wakes` 7 天） | 不改表结构（`user_version = 1` 保持不变） | P1 已建好 `memory_docs` 表与 `actors.resident_*` 列，快照 `BaselinePart` 包含空 `memory` 分片，P2 直接读写零迁移 |
| **连接与传输** | 队长本机进程内回环 + 局域网/公网直连（`direct`）+ 无状态 E2EE 盲中继（`relay`）+ 单 `hub-worker` 多房间端口复用 | 隧道托管模式（`--tunnel cloudflared \| ssh`） | `dshm://` 邀请串解析器与 `Transport` 接口在 M1 已支持 `mode = 'tunnel'`（解析为 `wss://` / `ws://` 连接），P2.3 仅需补队长侧隧道子进程拉起与监控 |
| **安全与入房** | X25519 + PSK（首次）+ Ed25519 双向握手、AES-256-GCM 双向递增计数器、6 位 SAS 配对码核对、票据限次/过期/作废、踢人并轮换 `relayDoorToken` | — | P1 一步到位，安全机制不留半成品 |
| **Agent 形态与治理** | 成员私有 Agent（每人可挂多个、按 `(roomId, actorId)` 独立预留并惰性建专用 Session、`workspace-write` + `ask`、`writeScopes` `realpath` 拦截、本机每日 Token 预算暂停、`hop <= 6` 防环） | 队长 Hub 常驻公共 Agent（`executeResident`、`read-only` + `never`、`rooms/<roomId>/workspace/`、Hub 侧每日预算落库） | `compat.ts` 已在 P0 验证好 `lockResidentPermissions` 与 `restrictResidentTools`，`RoomHub` 在 M2 先对网络端 `resident_agent` 指令返回 `FORBIDDEN` |
| **模型侧房间工具** | **7 个核心工具**：`room_list_members`、`room_read_messages`、`room_send_message`、`room_task_create`、`room_task_list`、`room_task_get`、`room_task_update`（复用 DSH 原生 `wait_agent`） | **2 个共享记忆工具**：`room_memory_read`、`room_memory_write`（含 `pinned_in_prompt` 唤醒摘要注入） | P1 `room:policy` 提示词与工具注册表只暴露 7 个已实现工具，不向模型暴露未实现桩工具 |
| **控制台界面** | 左侧导航入口 + 总未读 `@` 角标；全屏工作台：`RoomRail`、`EmptyState`、`RoomSidebar`、`RoomHeader`、`ChannelView`（含 `@` 补全与活动态条）、`ThreadPane`、`TaskBoard`、`MemberPanel`；5 个对话框（开房、加入、邀请、6 位配对码、绑定 Agent） | `MemoryPanel`（房间共享记忆编辑面板）；编码会话右侧伴随标签页 `RoomThreadTab`；专用会话头部“打开房间”快捷按钮 | P1 `client-ui` 的必选 `inject` 为 `['slots', 'locale', 'connection']`，`uiWorkspace`（打开会话）用 `ctx.inject` 可选接入；P2.4 再接入 `sidebarRightTabs` / `sidebarRight` |
| **命令行与启动入口** | `/room host \| join \| invite \| open` 斜杠命令（`recordInput: false`）；`npx dsh-multiplayer host / join` 自动检测并注册插件后拉起 `dsh`；`npx @dsh-multiplayer/relay` 独立启动中继 | CLI 增加 `--tunnel cloudflared \| ssh` 参数透传 | — |

---

## 三、P0 临时桩代码的平滑退场时间表

为保证 `main` 分支在任意里程碑节点都可构建、可测试，P0 验证桩按以下节点渐进替换并在 M7 彻底清零：

| P0 临时产物 | 所在位置 | 退场节点与处理方式 |
| :--- | :--- | :--- |
| `.tools/` 硬编码路径耦合 | `vitest.config.ts`、`scripts/verify-p0-*.mjs` | **M0**：新增 `scripts/setup-dev-tools.sh` 一键拉起本地验证工具链，并支持环境变量覆盖路径 |
| `P0ClientFrameSchema` / `P0ServerFrameSchema` | `packages/protocol/src/index.ts` | **M1** 保留兼容导出以维持 P0 E2E 不坏；**M6a** 前端切至正式 `BrowserUpstreamFrame` / `BrowserDownstreamFrame` 后在 **M7** 删除 |
| `worker-entry.ts` P0 端口探针 | `packages/host/src/hub-worker/worker-entry.ts` | **M3** 直接升级为正式单文件 `hub-worker`（承载 `MainToWorker` / `WorkerToMain`、直连监听、握手解密与限速） |
| `PersistedP0Binding` / `p0-bindings.json` 与桩版 `MultiplayerHostService` | `packages/host/src/index.ts`、`tests/p0-contracts.spec.ts` | **M0** 先将 `p0-contracts.spec.ts` 解耦为直接测试 `compat.ts` / `schema.ts` / `hub-worker`（不再依赖桩服务方法）；**M4** 将主服务替换为正式 `RoomManager` + `AgentBridge`，但临时保留薄 P0 `/multiplayer/ws` 适配以维持 Web/Electron E2E 不坏，至 **M6a** 随正式 `BrowserChannel` 一并移除 |
| `ClientP0Model` 与 P0 占位面板 | `packages/client-ui/src/client/index.tsx` | **M6a** 与正式 `BrowserChannel` 同一分支原子替换为 `ClientRoomModel` 与多房间工作台组件树 |
| `bin/cli.js` 极简转发与 `relay` 空壳 | `packages/bundle/bin/cli.js`、`packages/relay/src/index.ts` | `relay` 在 **M5a** 实现完整无状态盲中继；`cli.js` 在 **M6b** 补齐插件自动检测安装与参数校验 |
| `verify-p0-e2e.mjs` / `verify-p0-electron.mjs` | `scripts/` | **M7** 升级为正式 `verify-p1-multiplayer-e2e.mjs` 与 `verify-p1-electron.mjs` |

---

## 四、P1 里程碑详细实施计划（M0–M7）

```mermaid
flowchart LR
  M0["M0 工具链固化"] --> M1["M1 protocol 协议与加密"]
  M1 --> M2["M2 RoomHub 与 SQLite"]
  M1 --> M5a["M5a relay 盲中继服务端"]
  M2 --> M3["M3 hub-worker + 直连同步"]
  M3 --> M4["M4 RoomManager + AgentBridge"]
  M4 --> M5b["M5b 中继传输接入 + 踢人换锁"]
  M5a --> M5b
  M4 --> M6a["M6a 浏览器通道 + 房间与消息界面"]
  M6a --> M6b["M6b 任务板 + 绑定 + CLI"]
  M5b --> M7["M7 桩清理 + 验收"]
  M6b --> M7
```

---

### M0：本地开发与验证工具链固化（`chore/p1-m0-devtools`）

- **前置依赖**：无
- **涉及文件**：
  - 新建 `scripts/setup-dev-tools.sh`（幂等安装/校验 `.tools/node`、`.tools/dsh@0.2.3-alpha.2`、`playwright-core`、可选 `.tools/electron@44`，校对版本与 `.dsh-commit`）
  - 更新 `vitest.config.ts`、`scripts/verify-p0-e2e.mjs`、`scripts/verify-p0-electron.mjs`（支持 `DSH_MODULES_DIR` / `ELECTRON_BIN` 环境变量覆盖，默认回退 `.tools/`）
  - 重构 `tests/p0-contracts.spec.ts`（直接调用 `compat.ts`、`schema.ts` 与 `hub-worker`，解除对 P0 桩方法 `bindTestAgent` / `triggerWakeup` 的耦合，使 `T0` 在 M4 替换 `RoomManager` 时无需重写且永不中断）
  - 更新 `package.json`（增加 `test:e2e:web`、`test:e2e:electron`、`setup:tools` 脚本）与 `README.md` 开发指南
- **准出标准（DoD）**：
  - 在已存在 `.tools/` 时运行 `./scripts/setup-dev-tools.sh` 1 秒内幂等通过；
  - `pnpm run build && pnpm run typecheck && pnpm run test` 全绿。

---

### M1：`@dsh-multiplayer/protocol` 完整协议、邀请串与双端加密握手（`feat/p1-m1-protocol`）

- **前置依赖**：M0
- **对应设计**：L1 §1.2–§1.3、§4.2–§4.3、§5.2–§5.5；L2 §1.1、§2.5
- **涉及文件（`packages/protocol/src/`）**：
  - 主入口（浏览器安全，**严禁引入任何 `node:*`**）：
    - `ids.ts`：`RoomId`（UUIDv7 格式校验）、`NodeId`、`ActorId`、`Handle`、`ChannelId`、`ThreadId`、`MessageId`、`TaskId` 品牌类型与 Zod Schema
    - `views.ts`：`RoomMetaView`、`NodeView`、`ActorView`、`ChannelView`、`ThreadView`、`MessageView`、`TaskView`、`TaskDepView`、`MemoryDocView`、`WakeView`、`LocalRoomSummary`、`LocalAgentBinding`、`TaskViewForModel`
    - `events.ts`：`DomainEvent`（8 种：`room.updated`、`message.posted` 与 6 种 `*.upserted`）与 `BaselinePart`
    - `frames.ts`：`SyncFrame`、`CommandFrame`（11 种 `CommandAction` + 12 种 `TaskTransition`）、`ClientEphemeralFrame`、`CommandResultFrame`、`PushFrame`、`BrowserDownstreamFrame`、`BrowserUpstreamFrame`、`RelayControlFrame`
    - `invite.ts`：`parseInviteUri` / `formatInviteUri`（`dshm://authority/roomId?m=...&t=...&h=...#psk` 编解码、Base64URL 参数校验、`#psk` 剥离辅助）
  - `/node` 子路径（`packages/protocol/src/node/`，仅 Node / Worker 使用）：
    - `identity.ts`：Ed25519 密钥对生成/序列化、`deriveNodeId`、公钥指纹 `captainKeyFp` 计算与校验
    - `tokens.ts`：`deriveRelayJoinToken`（HKDF-SHA256）、随机 `psk` / `relayDoorToken` / `hostToken` 生成与 SHA-256 哈希
    - `cipher.ts`：双向 AES-256-GCM 会话密码器（4 字节方向前缀 + 8 字节严格递增计数器、重放/乱序/篡改立即抛错并销毁密钥材料、单帧大小上限校验）
    - `handshake.ts`：`FrameDuplex` / `SecureChannel` 接口、`clientHandshake` 与 `hostHandshake`（覆盖 `join` 混入 PSK 与 `resume` 固定队长公钥两条路径、`transcript` 签名校验、`computeSasCode` 6 位配对码派生、握手超时）
- **准出标准（DoD）**：
  - **浏览器纯净度检查**：构建产物 `packages/protocol/lib/index.js` 静态扫描确认 `0` 个 `node:*` 引用；
  - **邀请串测试**：覆盖 `direct` / `tunnel` / `relay` 三种 URI 往返编解码、IPv6 地址、缺参、非法 `roomId`、`#psk` 长度或编码不合法时拒绝（`#psk` 内容被改动在解析期无法发现，由握手测试覆盖）；
  - **加密与握手双端对拍单测（`tests/protocol-handshake.spec.ts`）**：
    1. `join` 正常流：双端派生完全一致的 6 位 SAS 码，`SecureChannel` 双向连续收发 1,000 条帧无损；
    2. `resume` 正常流：无需 PSK，凭已固定队长公钥与成员 Ed25519 签名完成重连；
    3. 攻击/异常拒绝流：错误 PSK、篡改队长公钥指纹（中间人）、伪造 `nodeId`（与成员公钥 SHA-256 不匹配）、重放帧/跳号帧/篡改密文 Tag、未知 `roomId`、半开连接超时——全部确定性断开且不泄漏内部栈。

---

### M2：`RoomHub` 领域引擎与 SQLite 权威存储（`feat/p1-m2-room-hub`）

- **前置依赖**：M1
- **对应设计**：L1 §3.1–§3.4、§5.3、§6、§7.6–§7.7；L2 §2.3
- **涉及文件（`packages/host/src/hub/`）**：
  - `schema.ts`：保留完整 L1 DDL，补充结构化查询辅助与保留策略裁剪 SQL（`event_log` 保留 10,000、`command_receipts` 保留 5,000、已确认 `pending_wakes` 保留 7 天；在 `RoomHub.open` 时及之后每 1,000 次提交执行一次）
  - `auth.ts`：票据签发/扣减/过期/作废、待配对队列（单房间上限 5 个、180s 超时）、`authenticate`（`join` vs `resume`）、`decidePairing`、`kickNode`（吊销节点 + 轮换 `relayDoorToken`）
  - `tasks.ts`：L1 第六节完整 12 个 `TaskTransition` 状态机、`expectedRevision` CAS 冲突返回最新快照、DAG 环检测（DFS）、软删除依赖边检查、`ready` 派生计算、`writeScopes` 跨进行中任务重叠警告计算
  - `wakes.ts`：正文 `@handle` 解析（排除发送者自身、识别离线成员产出 `offlineMentions`）、任务动作唤醒生成、因果跳数 `hop = max(causeSeqs.hop) + 1` 计算与 `hop > max_agent_hops (6)` 熔断（置 `wake_suppressed = 1`，不额外占 `seq`）、`wake.ack` 批量确认
  - `room-hub.ts`：`RoomHub.open`、单事务写规则（查 `command_receipts` 幂等 → 插 `event_log` 拿唯一 `seq` → 写业务表与 `pending_wakes` → 写 `command_receipts` → 触发 `onCommitted`）、只读查询（`baseline` 每频道默认取最近 50 条、`eventsAfter`、`minRetainedSeq`、`openWakesFor`、`history.page`、`search.messages` 含 `>=3` 字 trigram 短语转义与 `<3` 字参数化 `LIKE`）、瞬态 `acceptEphemeral`、节点/Actor 级令牌桶限速（L1 v6.3 §5.3：默认每节点 20 条/秒、突发 60；每 Actor 5 条/秒、突发 20）
- **准出标准（DoD）**：
  - 纯内存/临时目录单元测试（`tests/room-hub.spec.ts`，无网络、毫秒级运行）100% 覆盖：
    1. **单指令单 `seq` 与幂等性**：重复 `(nodeId, reqId)` 重放返回完全相同回执且不重复落库；`replyToMessageId` 自动建串与根消息回复共用同一个 `seq` 下发 `{ message, thread }`；`hop = 7` 触发熔断时只写一条 `wake_suppressed = 1` 消息、不额外产生系统消息 `seq`；
    2. **授权矩阵**：跨节点冒用他人 `actorId`、网络指令冒充 `resident_agent`、已吊销节点发指令、`handle` 重名冲突（`HANDLE_TAKEN`）全部精确拦截；
    3. **任务板全状态机与边界**：全部 12 种动作合法/非法迁移、并发 `CAS_CONFLICT` 返回 `latest`、`A -> B -> C -> A` 环依赖拒绝（`CYCLE_DETECTED`）、被未删任务依赖时拒绝 `delete`、有 `reviewer` 时禁止直接 `complete`、`approve` 解除下游阻塞但不发唤醒、`writeScopes` 路径重叠告警；
    4. **配对与踢人**：第 6 个并发配对返回 `PAIRING_QUEUE_FULL`、180s 过期返回 `PAIRING_TIMEOUT`、踢人后节点变 `revoked` 且生成新 `relayDoorToken`；
    5. **检索与保留裁剪**：中文短语、小于 3 字符短词、`@bob-api` / `"引号"` 特殊字符搜索均不报 FTS 语法错误；超过阈值后裁剪正确且 `minRetainedSeq()` 准确推进。

---

### M3：单文件 `hub-worker`、直连传输与 `RoomNode` 同步状态机（`feat/p1-m3-sync-direct`）

- **前置依赖**：M1、M2
- **对应设计**：L1 §3.5、§4.1–§4.2、§5.1；L2 §2.4–§2.6
- **涉及文件（`packages/host/src/`）**：
  - `hub-worker/worker-entry.ts` + `hub-worker/supervisor.ts`：
    - 全进程单 Worker 实例，维护 `Map<RoomId, HostedRoomSecurity>`，监听指定局域网/回环网卡（**严禁默认绑定 `0.0.0.0`**；未显式指定时选首个非内部 IPv4 或回退 `127.0.0.1`）；
    - Worker 内完成 WebSocket 升级、`hostHandshake`、入站 Zod 校验、按来源 IP 握手限速，只把已解密且合法的 `WorkerToMain` 消息发回主线程；构建配置强制打包进单文件 `lib/hub-worker.js`（外部导入仅允许 `node:*`）
  - `transport/ws-duplex.ts` + `transport/direct-transport.ts`：基于 `ws` 实现 `FrameDuplex` 与成员侧 `DirectTransport`（支持 `direct` 与 `tunnel` URL）
  - `node/mirror-store.ts`：成员侧 `mirror.v1.sqlite`（含 `mirror_meta(last_applied_seq)` + 9 张业务表 + `messages_fts`，不含 Hub 专用的 `invite_tickets` / `pending_wakes` / `command_receipts` / `event_log`；`index = 0` 快照块清空旧表，后续块追加合并，逐条幂等应用 `DomainEvent` 并原子推进 `lastAppliedSeq`；离线本地只读查询成员/消息/任务与全文搜索）
  - `node/sync-session.ts`（主线程连接同步调度器）：严格按 L1 §5.1–§5.2 实现 `Authenticated` → `SendingBaseline`（单块序列化严格 `<= 128 KiB`，超限自动拆分为多个 chunk，确保绝不触碰 256 KiB 盲中继上限） / `CatchingUp` → `Live` 状态机；追平与加入 `Live` 广播集合在同一同步调用栈内原子完成（无 `await` 间隙，杜绝漏事件或重事件）；进入 `Live` 时先补发 `presence` 与 `agent.activity` 瞬态快照，再重发该节点所有未确认 `WakeView`
  - `node/room-node.ts`：统一实现 `RoomNode` 接口——成员侧走网络 `Transport` + `MirrorStore` + 指数退避重连 + 序号连续性校验（跳号自动重连追赶）；队长自连走进程内回环直调 `RoomHub`；结合 `lastReadSeq` 计算 `unreadCount` / `mentionCount`；`sendActivity` 上报 `ClientEphemeralFrame`，Hub 校验 Actor 归属后经 `acceptEphemeral` 广播（M4 的“等待本机审批”实时显示依赖这一步）
  - `storage/local-files.ts`（从 M4 提前）：原子读写 `identity.json`（本机 Ed25519 身份）、`rooms_registry.json`（固定的队长公钥、`relayDoorToken`、`lastReadSeq`）、`rooms/<roomId>/secrets.json`，目录 `0700`、文件 `0600`。`resume` 重连需要这些持久数据，所以必须在 M3 落地
  - **测试装配**：M3 尚无 `RoomManager`，集成测试直接用 `RoomHub.open` + `HubWorkerSupervisor` + `RoomNode` 组装队长与成员
- **准出标准（DoD）**：
  - **打包纯净度断言**：构建后扫描 `packages/host/lib/hub-worker.js` 顶层 `import` 仍只含 `node:*`；
  - **本机双实例直连集成测试（`tests/direct-sync.spec.ts`）**：
    1. 队长开房 A 与房 B（共用同一 `hub-worker` 端口）→ 成员凭邀请串连入房 A → 双方核对 6 位 SAS 码 → 队长 `decidePairing(approve: true)` → 成员落盘 `mirror.v1.sqlite` 并进入 `connected`；
    2. 成员断开期间队长连发 50 条消息 → 成员凭 Ed25519 `resume` 自动重连，走增量 `CatchingUp` 精确补齐 50 条事件，不丢不重；
    3. 模拟成员 `lastAppliedSeq` 早于 Hub `minRetainedSeq` → 自动降级为 `SendingBaseline` 分块快照重灌后切入 `Live`；
    4. 队长正在高频写入时新成员并发追赶，验证 `CatchingUp -> Live` 切换边界零丢包、零跳号；
    5. 队长关闭房间后，成员 `RoomNode` 变更为 `host_offline`，本地 `MirrorStore` 仍可读出断线前完整消息与任务快照；队长被踢成员重连收到 `NODE_REVOKED` 立即停止重试。

---

### M4：`RoomManager` 多房间容器、`AgentBridge` 与 7 个核心房间工具（`feat/p1-m4-agent-bridge`）

- **前置依赖**：M2、M3
- **对应设计**：L1 §2、§7.1–§7.8；L2 §2.1–§2.2、§2.7–§2.9、§2.11、§3.1–§3.4
- **涉及文件（`packages/host/src/`）**：
  - `storage/bindings.ts`：在 M3 的 `storage/local-files.ts` 之上增加 `bindings.json` 读写（以 `(roomId, actorId)` 为键，不同键必须对应不同 `SessionId`）
  - `bridge/tools.ts`：在专用 Session 的 `agent.ctx` 闭包内注册 **7 个 P1 房间工具**（`room_list_members`、`room_read_messages`、`room_send_message`、`room_task_create`、`room_task_list`、`room_task_get`、`room_task_update`），严格对齐 L2 §3.1–§3.3 的参数 Schema、Handle ↔ `ActorId` 转换、读工具 `isConcurrencySafe: () => true` + 离线读镜像库加 `room is offline; results may be stale` 提示、写工具离线立即报错不排队、自动携带本轮 `causeSeqs`
  - `bridge/agent-bridge.ts`：
    - 按 `(roomId, actorId)` 分配全局唯一预留 `SessionId`，检测 `sharedWorkspace` 重叠标记；
    - **空会话防劫持**（L2 v3.3 §2.7）：主人点“打开会话”时前端先发 `registry.ensure_agent_session` 让 Host 惰性落盘预留 Session；若此时会话尚未开始第 1 轮（仍是 `blank`），先不挂到工作区（DSH 只复用工作区成员里的空会话），监听首个 `turn/start` 后再 `workspace.attachSession`；由唤醒创建的会话立即开始第 1 轮，照常挂载；
    - 全局 `agent/created` 钩子命中绑定时安装：7 个房间工具、`room:policy` + `room:identity`、`disableLocalTeam`、`installToolGuard`（动态读取该 Agent 当前 `in_progress` 任务的 `writeScopes`）、`observeTurnCausesAndUsage`；每次房间工具调用前二次复查 `workspace-write` + `ask` 未被篡改；
    - 唤醒投递管线：`wakeId` 最近 1,000 条 LRU 去重 → 按 `(threadId ?? channelId)` 2 秒窗口合并多条唤醒 → UTC 自然日 `dailyTokenLimit` 预算检查（超限不唤醒、回 `wake.ack` 并上报 `budget_paused`）→ `ensureRoomSession` 惰性创建或恢复专用 Session → 运行中 `steer` / 空闲 `followup` → `sessions.flush` 后发送 `wake.ack`
  - `node/room-manager.ts` + `entry/slash-command.ts` + 重写 `index.ts`：
    - 完整实现 L2 §2.2 `RoomManager`（多房间并发恢复 `autoConnect`、`hostRoom` 同名重开、`joinRoom`、`leaveOrStop`、邀请管理、配对决策、踢人、绑定/解绑 Agent）；
    - `/room host | join | invite | open` 斜杠命令接入真实 `RoomManager`；处理 `Config` 中的 `hostRoom` / `joinInvite` / `relayUrl` 启动参数
- **准出标准（DoD）**：
  - **多房间与多 Agent 集成测试（`tests/agent-bridge-multiroom.spec.ts`）**：
    1. **跨房间严格隔离**：同一本地仓库挂入房间 R1（`@a1`）与房间 R2（`@a2`），生成两个不同 `SessionId` 且 `sharedWorkspace === true`；R1 的消息与工具绝对读不到 R2 数据；
    2. **双节点多 Agent 端到端协作流（Scripted LLM）**：队长 Alice 带 `@a1-fe`、`@a2-qa`，成员 Bob 带 `@b1-api`：
       - Alice 在 `#general` 发消息 `@b1-api` → 2 秒窗口内补发第二条补充说明 → `@b1-api` 被惰性创建 Session 并合并收到 1 条 `room-message`（`triggerSeqs` 含两条）；
       - `@b1-api` 调 `room_list_members` 发现队友 → 调 `room_task_create` + `claim`（登记 `writeScopes: ['api/']`）→ 写 `api/pay.ts` 免审批通过，写 `web/ui.tsx` 触发本机审批且 Alice 端实时收到 `waiting_local_approval` → 完成后调 `handoff` 交给 `@a2-qa` 并唤醒对方；
       - `@a1-fe` 调 `room_send_message` `@b1-api` 后紧接着调 `wait_agent`，`@b1-api` 回复后 `@a1-fe` 在当前轮立即醒来拿到回复；
    3. **防死循环与预算熔断**：两个 Agent 连续自动互相 `@` 到第 7 跳（`hop = 7 > 6`）时自动置 `wake_suppressed = 1` 停止唤醒；设小 `dailyTokenLimit` 后超额立即停止唤醒并广播 `budget_paused`。

---

### M5a / M5b：`@dsh-multiplayer/relay` 无状态 E2EE 盲中继与中继传输适配（`feat/p1-m5a-relay-server` → `feat/p1-m5b-relay-transport`）

- **前置依赖**：M5a 只依赖 M1，可与 M2–M4 并行开发；M5b 依赖 M4（踢人时推送新门令牌需要 `RoomManager` 与在线 `RoomNode`）和 M5a
- **拆分**：下文 `packages/relay` 部分属于 M5a，独立单测覆盖令牌准入、帧转发、限流与 `HOST_OFFLINE`；`packages/host` 部分与双实例联调测试属于 M5b
- **对应设计**：L1 §1.3、§4.3；L2 §1.1、§2.4–§2.5
- **涉及文件**：
  - `packages/relay/src/` + `packages/relay/bin/relay.js`：
    - 纯内存无状态盲中继服务器（支持 `--port`、`--host`、`--max-rooms`、优雅退出，零磁盘持久化、日志绝不打印令牌或负载）；
    - 控制帧处理：`host_bind`（首次登记 `SHA256(hostToken)`，重绑恒定时间比对 `timingSafeEqual`）、`host_update_tokens`、`host_kick_conn`、`client_join`（恒定时间比对 `SHA256(accessToken)` 匹配 `joinTokenHash` 或 `doorTokenHash`，队长离线返回 `HOST_OFFLINE`）、`peer_open` / `peer_close`、25 秒 `ping/pong` 心跳保活；
    - 二进制密文帧转发：`[connId: uint32BE][ciphertext]` 双向零拷贝路由、单帧 256 KiB 硬上限、单连接与单房间速率/并发连接上限防护
  - `packages/host/src/hub-worker/` + `packages/host/src/transport/relay-transport.ts`：
    - `hub-worker` 增加每个中继房间一条出站 Host WebSocket 连接（自动重连重绑，按 `connId` 虚拟出多条独立 `FrameDuplex` 送入同一个 `hostHandshake`，代码零分叉）；
    - 成员侧 `RelayTransport`：首次 `join` 用 `deriveRelayJoinToken(psk, roomId)`，重连 `resume` 用 `rooms_registry.json` 中的 `relayDoorToken`；
    - 踢人换锁闭环：`RoomManager.kickNode` 先通过在线加密通道向未吊销老成员推送 `ephemeral: door_token.rotated` 更新其本地 `relayDoorToken`，再下发 `host_update_tokens` + `host_kick_conn` 到中继与 `hub-worker`
- **准出标准（DoD）**：
  - **盲中继安全与双实例联调测试（`tests/blind-relay.spec.ts`）**：
    1. 队长与成员均**不监听任何入站端口**，双双出站连接本地启动的 `@dsh-multiplayer/relay` 完成 `join` 配对、消息同步、Agent 跨机唤醒；
    2. 抓包/拦截中继收发帧断言：中继侧看到的二进制负载全部为高熵 AES-GCM 密文，控制帧不含 `#psk` 原文或明文业务字段；
    3. **轮换 PSK 不影响老成员**：队长执行 `revokeInvites({ rotatePsk: true })`，持旧邀请串的新人被中继层直接拒之门外，已入房老成员断线后凭 `relayDoorToken` 照常重连；
    4. **踢人换门锁验证**：队长踢出成员 C，在线成员 B 自动收到新 `relayDoorToken`，被踢成员 C 持旧 `relayDoorToken` 在中继准入层即被拒绝（无法触达队长 `hub-worker`）；
    5. 队长进程退出后成员连中继收到 `HOST_OFFLINE`；超 256 KiB 畸形大帧或伪造 `hostToken` 抢绑已有 `roomId` 被中继立即拒绝。

---

### M6a / M6b：多路复用 `BrowserChannel`、控制台全屏工作台与 CLI 启动器（`feat/p1-m6a-console-core` → `feat/p1-m6b-console-tasks-cli`）

- **前置依赖**：M6a 依赖 M4；M6b 依赖 M6a（中继模式的界面入口在 M5b 合入后才可端到端点通，但不阻塞 M6 开发）
- **拆分**：M6a = `BrowserChannel`、`ClientRoomModel`、`RoomRail`、`EmptyState`、`RoomSidebar`、`RoomHeader`、`ChannelView`、`ThreadPane`、开房 / 加入 / 邀请 / 配对四个对话框；M6b = `TaskBoard`、`MemberPanel`、`BindAgentDialog`、“打开会话”跳转、`bin/cli.js`
- **导航依赖**：“打开会话”先发 `registry.ensure_agent_session` 等待 Host 确认 `sessionId` 已落盘，再通过 `ctx.inject(['uiWorkspace'], ...)` 调用 `uiWorkspace.openSession(sessionId)`（核实：`client/ui-workspace/src/client/navigation.ts:47, 201`；`packages/client-ui/package.json` 的 `dsh.client.inject` 同步补入 `@deepseek-ai/dsh-client-ui-workspace`），缺失时隐藏按钮
- **对应设计**：L1 §5.4、§8；L2 §1.1、§2.10、§4.1–§4.3
- **涉及文件**：
  - `packages/host/src/entry/browser-channel.ts`：
    - 完整实现 `/multiplayer/ws` 多房间多路复用协议（`BrowserUpstreamFrame` / `BrowserDownstreamFrame`）；
    - 连接建立即发 `registry.snapshot`；仅对客户端 `room.set_active` 选中的激活房间转发 `room.sync` / `room.push`，后台房间只推轻量 `registry.updated`（未读数、`@` 角标、连接态、待配对请求）；
    - **安全强校验**：`room.cmd` 的 `actorId` 必须是本机在该房间的人类 Actor（禁止前端冒充 Agent 发言）、强制剥离 `causeSeqs`、拒绝 `wake.ack`
  - `packages/client-ui/src/client/`：
    - `model/client-room-model.ts`：无 React 纯状态层，维护多房间摘要列表、Agent 绑定列表、当前激活房间的折叠视图（频道、消息流、Thread、任务板、在线/活动态），断线重连后自动替换快照并重发 `room.set_active`
    - 组件树（全部使用 `@deepseek-ai/dsh-client-ui-primitives` 与 `--dsw-*` CSS 变量，完整 `zh` / `en` 双语字典）：
      - `RoomRail.tsx`（多房间切换栏 + 单房间角标 + 底部开房/加入按钮）与 `EmptyState.tsx`
      - `RoomSidebar.tsx`（频道列表 + 新建频道、“我的 Agent”绑定列表 + `sharedWorkspace` 共享目录警告 + “打开会话”跳转、成员在线列表）
      - `RoomHeader.tsx`（房间标题、连接状态胶囊、签发/作废邀请按钮、队长顶部待配对提示条）
      - `ChannelView.tsx`（消息流、Agent 消息标注主人 `@owner`、实时活动态提示条 `thinking / running_tool / waiting_local_approval / budget_paused`、跳数熔断提示、回复开串按钮、带 `@handle` 补全的输入框）
      - `ThreadPane.tsx`（子话题消息串、标为已解决/重开）
      - `TaskBoard.tsx`（按 `pending / in_progress / in_review / completed` 分列卡片，展示负责人、审核人、依赖阻塞、`writeScopeWarnings` 高亮、Git 引用与快捷状态操作）与 `MemberPanel.tsx`（花名册与队长踢人操作）
      - `dialogs/`：`HostRoomDialog.tsx`、`JoinRoomDialog.tsx`、`InviteDialog.tsx`、`PairingDialog.tsx`（队长与成员双端醒目展示 6 位配对码）、`BindAgentDialog.tsx`
  - `packages/bundle/bin/cli.js`：
    - 补完 `dsh-multiplayer host [--name <room>] [--relay <url>]` 与 `dsh-multiplayer join [invite]`（不带参数时从标准输入隐藏读取邀请串，避免 `#psk` 留在 shell 历史和 `ps` 输出里）：首次运行检测目标 profile 是否已挂载 `dsh-multiplayer`，未挂载时自动执行 `dsh plugin add` 后再传入对应环境变量拉起 `dsh`（命令行参数中的 `#psk` 只通过子进程环境变量传递，不在日志打印）
- **准出标准（DoD）**：
  - **`BrowserChannel` 安全单测**：伪造非本机人类 `actorId`、夹带 `causeSeqs`、伪造 `wake.ack`、非 `owner` Peer 连接全部被拒；切换激活房间时旧房间订阅无泄漏；
  - **Playwright 界面组件与交互测试**：在真实 `dsh` Web 中验证开房 → 生成邀请 → 切换房间 → 创建频道 → 发消息与开 Thread → 新建/认领任务 → 绑定本地 Agent → 中英文切换全流程零控制台报错（`pageErrors = []`）。

---

### M7：P0 桩全面清退与跨网双实例多人类多 Agent 端到端验收（`feat/p1-m7-e2e-acceptance`）

- **前置依赖**：M0–M6b（含 M5a / M5b）全部合入
- **对应设计**：L0 第八节 P1 验收标准；L2 §5.4 第 7 步
- **涉及文件**：
  - 清理 `packages/protocol`、`packages/host`、`packages/client-ui` 中所有 `P0*` 临时帧类型与旧辅助代码；
  - 新增 `scripts/verify-p1-multiplayer-e2e.mjs`（在同一台机器启动 **1 个独立盲中继进程 + 2 个完全隔离 `DSH_HOME` 的真实 `dsh` Web 进程 + 2 个独立浏览器上下文**，模拟两台不同网络电脑）与更新版 Electron 44 桌面验证脚本；
  - 编写 `docs/reviews/09-P1-acceptance-report.md`，更新 `README.md` 与 `docs/README.md` 状态为 `P1 MVP complete`。
- **准出标准（DoD — 完整跑通 L0 P1 终极验收剧本）**：
  1. 队长 Alice 在实例 1 同时托管两个房间：`Room-Main`（经盲中继）与 `Room-Side`（直连），绑定私有 Agent `@a1-fe`、`@a2-qa`；
  2. 队员 Bob 在实例 2 通过 `dshm://...#psk` 中继邀请串申请加入 `Room-Main`，双端浏览器弹窗核对一致的 **6 位配对码** 后 Alice 点击批准，Bob 绑定私有 Agent `@b1-api`、`@b2-db`；
  3. Alice 在 `#general` 发消息 `@b1-api` 并创建任务 → Bob 机器上的 `@b1-api` 自动唤醒、认领任务、修改越界文件触发 Bob 本机审批弹窗（Alice 界面实时看到 `@b1-api` 处于“等待本机审批”）、批准完成后调 `room_task_update(handoff)` 并 `@a2-qa` → Alice 机器上的 `@a2-qa` 自动唤醒接手完成验收；
  4. 与此同时 Alice 切到 `Room-Side` 正常收发消息，左侧房间栏准确汇总未读 `@` 角标，两个房间的数据库、密钥与 Agent Session 完全隔离无串味；
  5. 重启双端 `dsh` 进程后，`rooms_registry.json` 自动重连恢复在线，历史消息、任务板与专用 Session 能力完好无损。
  6. **人工真机验收（单机模拟不能替代 L0 的“两台不同网络电脑”）**：两台物理电脑分处不同网络（如家庭宽带与手机热点），经公网中继重跑第 1–5 步，结果记入 `09-P1-acceptance-report.md`。
  7. **真实桌面版验收**（兑现 08 报告 V3 的遗留项）：在真实 DSH Desktop 安装包中用 `dsh plugin --profile desktop add` 挂载插件，重复开房、入房、收发消息与 Agent 唤醒。

---

## 五、P2 体验增强规划（P1 验收合入后按需启动）

| 子阶段 | 分支名 | 交付内容 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **P2.1 常驻公共 Agent** | `feat/p2-resident-agent` | `RoomManager` 托管常驻公共 Agent（独立目录 `rooms/<roomId>/workspace/`、`read-only` + `never`、全局工具仅白名单放行 `web_search`/`web_fetch`、`RoomHub.executeResident` 内部通道、`session/event` 按 UTC 自然日累计 `resident_tokens_today` 超限自动停用） | 房间内 `@room-pm` 能自动汇总讨论并整理任务板，无法读写队长代码仓库或执行终端命令，超日预算自动熔断 |
| **P2.2 房间共享记忆** | `feat/p2-shared-memory` | 注册 `room_memory_read` / `room_memory_write`（CAS 版本号校验）；`AgentBridge` 在唤醒包头部注入 `pinned_in_prompt = 1` 的记忆摘要；控制台 `RoomInspector` 启用 `MemoryPanel` | 多名成员的 Agent 共同维护架构约定文档，版本冲突返回最新内容，置顶文档变更对后续唤醒生效 |
| **P2.3 一键隧道模式** | `feat/p2-tunnel` | `packages/host/src/transport/tunnel-supervisor.ts` 托管本机 `cloudflared` / `ssh -R` 子进程，解析公网域名自动拼装 `m=tunnel` 邀请串，随所有托管房间共用单端口转发 | 无需自建中继，安装 `cloudflared` 后一条命令生成跨网直连隧道邀请串完成入房同步 |
| **P2.4 会话右侧伴随栏** | `feat/p2-companion-tab` | `client-ui` 挂载 `sidebar.right.pane.tab`（`RoomThreadTab`）与 `conversation.session.header.utilities`（专用会话顶部“打开房间”按钮） | 开发者在浏览 `[Room] @b1-api` 本地编码轨迹时，可直接在右侧分栏查看并回复关联房间 Thread |

---

## 六、分层测试矩阵汇总

| 层级 | 测试目录 / 脚本 | 运行速度 | 覆盖重点 | 执行时机 |
| :--- | :--- | :---: | :--- | :--- |
| **T0 契约守护** | `tests/p0-contracts.spec.ts` | ~1.5s | 锁死 DSH 底层接缝（Cordis 注入、Session 恢复、审批钩子、`wait_agent` 唤醒、命令脱敏），第一时间捕获 DSH 升级破坏 | 每次提交必跑（`pnpm test`） |
| **T1 纯单元对拍** | `tests/protocol-*.spec.ts`、`tests/room-hub.spec.ts` | ~1s | 邀请串、X25519/Ed25519/AES-GCM 握手与攻击向量、SQLite 事务幂等、12 动作任务状态机、CAS 与环检测、唤醒计算与 FTS 搜索 | 每次提交必跑（`pnpm test`） |
| **T2 多线程/多实例联调** | `tests/direct-sync.spec.ts`、`tests/agent-bridge-*.spec.ts`、`tests/blind-relay.spec.ts` | ~3–5s | 真实 `hub-worker` 线程、本机双节点直连与盲中继重连追赶、快照回退、踢人换门令牌、Scripted LLM 多 Agent 跨节点协同与防环 | 每次提交必跑（`pnpm test`） |
| **T3 真机端到端验收** | `scripts/verify-p1-multiplayer-e2e.mjs`、`scripts/verify-p1-electron.mjs` | ~15–25s | 真实 `dsh` 进程 + Headless Chrome + Electron 44 渲染、Cookie/Owner 鉴权、双独立 `DSH_HOME` 跨中继全链路验收 | M6a / M6b / M7 准出与发版前必跑 |
