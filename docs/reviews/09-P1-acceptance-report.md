# `dsh-multiplayer` P1 MVP 端到端验收报告（M0–M7）

- **日期**：2026-11-28
- **基线版本**：`@deepseek-ai/dsh@0.2.3-alpha.2`（源码基线提交 [`4b399c3`](../../.dsh-commit)）、Node `v26.13.1`（Host / Web）与 Electron `44.11.6`（内置 Node `v24.22.3`）
- **设计契约版本**：[L0 v2.7](../design/L0-architecture.md)、[L1 v6.6](../design/L1-domain-and-protocol.md)、[L2 v3.7](../design/L2-interfaces.md)、[开发计划 v1.2](../design/development-plan.md)
- **结论**：**P1 MVP 全部里程碑（`M0`–`M7`）开发与自动化真机联调通过**；所有 P0 临时兼容桩已清退，分层测试矩阵（`T0` + `T1` + `T2` + `T3`）全绿通过。

---

## 一、里程碑交付总览（`M0`–`M7`）

| 里程碑 | 核心交付内容 | 对应测试文件 / 脚本 | 状态 |
| :--- | :--- | :--- | :---: |
| **M0** | 自动化开发环境脚本 `scripts/setup-dev-tools.sh`；`T0` 契约守护套件解耦独立 `ContractHarnessService` | `tests/p0-contracts.spec.ts` | 已合入 |
| **M1** | `@dsh-multiplayer/protocol`（双入口：浏览器安全主入口 + `/node` 密码学子入口；`dshm://` 邀请串编解码与 `#psk` 脱敏；Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM 双向握手与 `16,384` 早期帧缓冲） | `tests/protocol-schemas-and-invite.spec.ts`<br>`tests/protocol-handshake.spec.ts` | 已合入 |
| **M2** | `RoomHub` 权威 SQLite 状态机（13 张 `STRICT` 表、中文 `trigram` FTS5、双层令牌桶限速、6 位 SAS 配对队列、踢人旋转 `relayDoorToken`、12 动作任务状态机 + CAS + DFS 环检测、`hop = 7 > 6` 唤醒熔断、`<= 128 KiB` 快照分片、`112 KiB` 单事件上限） | `tests/room-hub.spec.ts`<br>`tests/room-hub-review.spec.ts` | 已合入 |
| **M3** | 本地私有目录与原子写入（`0o700` / `0o600`）、`MirrorStore` 离线只读镜像（`finishBaseline` 单事务原子替换）、零外部依赖单文件 `lib/hub-worker.js`、`DirectTransport`、`HubSyncCoordinator`、`CaptainRoomNode` / `MemberRoomNode` | `tests/mirror-store.spec.ts`<br>`tests/direct-sync.spec.ts` | 已合入 |
| **M4a / M4b** | `AgentBindingsStore`、`compat.ts`（唯一 DSH 接口隔离层 + 空会话延迟挂载防劫持 + 禁用单机 `team_task_*`）、7 个 P1 房间工具、`AgentBridge`（2s 按 Thread 合并唤醒、`causeSeqs` 轮次因果追踪、UTC 日预算熔断）、`RoomManager` 多房间容器、`/room` 斜杠命令 | `tests/room-tools.spec.ts`<br>`tests/agent-bridge-multiroom.spec.ts` | 已合入 |
| **M5a / M5b** | `@dsh-multiplayer/relay` 无状态零落盘 E2EE 盲中继服务（常数时间令牌校验、`peer_open` 严格早于 `client_joined`、256 KiB 载荷上限、8 MiB 慢消费者保护）与 `RelayTransport` / `RelayRoomHostClient`（纯出站零入站端口 `workerPort === 0`、PSK 轮换在线保活、踢人同步旋转 `doorTokenHash`） | `tests/relay-server.spec.ts`<br>`tests/blind-relay.spec.ts` | 已合入 |
| **M6a / M6b** | `/multiplayer/ws` 多路复用 `BrowserChannel`（`isOwnerPeer`、强校验本机人类 `actorId`、剥离 `causeSeqs`、拦截 `wake.ack`）、`ClientRoomModel`、完整 React 房间工作台（多房间切换栏、频道与 Thread、任务看板、成员面板、配对弹窗、“打开会话”跳转、中英双语）与 `dsh-multiplayer` CLI 启动器（stdin 隐藏读取邀请串） | `tests/browser-channel-and-model.spec.ts`<br>`tests/cli-helpers.spec.ts`<br>`scripts/verify-m6-ui-playwright.mjs` | 已合入 |
| **M7** | 清退全部 `P0*` 临时帧与遗留字段；补齐真实 Web/Desktop `'standard'` 预设兼容修正（`L2 v3.6`）；完成单机多进程双 `DSH_HOME` + 独立盲中继 + 双浏览器上下文全链路验收与 Electron 44 `dsh-app://app` P1 工作台验收 | `scripts/verify-p1-multiplayer-e2e.mjs`<br>`scripts/verify-p1-electron.mjs` | 本次合入 |

---

## 二、M7 真实宿主联调与复审闭环的关键修正（已合入 `L2 v3.7`）

在 M7 启动两个完全隔离 `DSH_HOME` 的真实 `@deepseek-ai/dsh@0.2.3-alpha.2` Web 进程联调及随后的全栈代码复审中，捕获并闭环了以下关键宿主接缝与边界问题：

1. **缺省角色预设解析、恢复期预设保持与模型动态绑定（`compat.ts: createRoomSession / resumeRoomSession`）**：
   - **现象**：真实 `dsh` Web / Desktop 的本地编码工具（`read`、`write`、`edit`、`bash`、`glob`、`grep` 等）均注册在默认角色预设 `'standard'` 内，而非根 `ctx`。当用户绑定 Agent 未显式填写 `agentPreset` 时需自动解析 `'standard'`；同时若主人在会话中手动切换过角色预设，重启恢复时不可被默认预设覆盖。
   - **修复**：对齐 DSH `api/session-controller/src/agent.ts:242, 262-275, 468-476`，新建会话调用 `await agentPresets.resolve(requested)`，恢复会话优先读取 `presetForSession(session) ?? header.agentPreset`，在 `setup` 中安装 `installModelSelection(agentCtx)` 并挂载预设，同时将 `agentOptions` 改为读取 `agentDefaultModel.currentSelection()` 的动态 getter，并在 `ensureRoomSession` 中增加按 `(ctx, sessionId)` 的并发单飞合并锁。
2. **PTC 模式 `run_code` 强制本机审批防越界（`compat.ts: installToolGuard`）**：
   - **现象**：DSH 的 `NodePtcRuntime` 在 `workspace-write` 会话下拉起真实 Node.js 子进程；若将 `run_code` 放入免审白名单，切换到 `'ptc'` 预设的模型可通过 `node:fs` 直接修改工作区内越界文件而绕过 `writeScopes`。
   - **修复**：保持 `run_code` 不进入 `READ_ONLY_GLOBAL_TOOLS`，使其视同 `bash` 必须经过本机主人审批（`{ kind: 'ask' }`）。
3. **上游根 `ctx` 沙箱审批事件同步广播与去重回收（`compat.ts: installToolGuard`）**：
   - **现象**：在真实 `dsh` Web 中，挂载在根 `ctx` 的 `sandbox-policy` / `fs-sandbox` 在 Cordis `tools/pre-execute` 瀑布流中先于子作用域 `agent.ctx` 运行；当上游直接返回 `{ kind: 'ask' }` 短路瀑布流时，`agent.ctx` 上的 `tools/pre-execute` 监听器不会被触发。
   - **修复**：在 `installToolGuard` 中同时监听 `session/event` 的 `approval/asked` 事件，按 `callId` 去重并在 `tools/result` 后及时回收（附加 1024 上限淘汰）。
4. **生命周期、断线瞬态清理与体验加固（`RoomManager` / `BrowserChannel` / `ClientRoomModel` / `cli.js`）**：
   - 带持久环境变量 `DSH_ROOM_JOIN` 重启时，若目标房间已配对重连则跳过重复 `joinRoom`，防止误消费已失效一次性票据；
   - 队长“停止托管”后点选 `'idle'` 房间支持只读浏览本机保留的 `room.v1.sqlite` 历史与任务，并在顶部提供一键“恢复托管”（中继模式自动从注册表回填地址）；
   - 前端在房间离线、`sync.baseline_end` 与 `sync.catchup_done` 时清空旧 `onlineNodeIds` / `agentActivities`，消除断线期间已结束的幽灵活动状态；点击“回复串”进入草稿态 `ThreadPane`，不再自动发出硬编码英文占位消息；`cli.js` 对缺失 `dsh` 可执行文件显式捕获 `ENOENT`。

---

## 三、分层测试矩阵执行结果

### 3.1 `T0` / `T1` / `T2` 自动化测试套件（`pnpm test`）

- **测试文件数**：13 个测试文件全部通过
- **测试用例数**：58+ 项用例全部通过（总耗时 ~3.7s）
- **覆盖层级**：
  - **`T0` 契约守护**（`tests/p0-contracts.spec.ts`）：`V2` Owner 鉴权、`V4` SQLite + 中文 FTS5 + 零外部依赖 `hub-worker.js`、`V5` 内外部双路径 Session 恢复与本地 Team 屏蔽、`V6` `followup`/`steer`/`wait_agent` 即时唤醒与 `causeSeqs` 归因、`V7` 提示词顺序与常驻工具白名单、`V8` `workspace-write` + 越界/软链逃逸拦截与并行工具计数、`V9` `<room-message>` 转义与 `/room join` 密钥脱敏。
  - **`T1` 协议与领域单测**：`protocol-schemas-and-invite`、`protocol-handshake`、`room-hub`、`room-hub-review`、`mirror-store`、`room-tools`、`browser-channel-and-model`、`cli-helpers`。
  - **`T2` 多线程与双节点联调**：`direct-sync`、`agent-bridge-multiroom`、`relay-server`、`blind-relay`（含密文香农熵 `> 7.0 bits/byte` 零明文泄漏断言）。

### 3.2 `T3` 真机多进程 / 浏览器 / Electron 端到端验收

1. **`scripts/verify-p1-multiplayer-e2e.mjs`（L0 / M7 DoD 第 1–5 步完整剧本）**：
   - **拓扑**：单机启动 **1 个独立 `@dsh-multiplayer/relay` 盲中继进程** + **2 个完全隔离 `DSH_HOME` 的真实 `dsh` Web 进程（Alice 与 Bob）** + **2 个隔离 Headless Chrome 上下文** + **本地受控 OpenAI SSE 模型服务**。
   - **实测结果（`ok: true`，`pageErrors: []`）**：
     - **DoD #1**：Alice 同时托管 `Room-Main`（`relay` 盲中继模式）与 `Room-Side`（`direct` 直连模式），并在 `Room-Main` 绑定 `@a1-fe`、`@a2-qa`；
     - **DoD #2**：Bob 通过 `dshm://...#<psk>` 中继邀请串申请入房，Alice 与 Bob 浏览器界面核对一致的 **6 位配对码**（如 `581504`）后批准入房，Bob 绑定 `@b1-api`、`@b2-db`；
     - **DoD #3**：Alice 新建 `task-1`（`writeScopes: ["api/"]`）并在 `#general` 发送 `@b1-api` → Bob 端 `@b1-api` 自动唤醒认领 `task-1`（`rev=2`），尝试越界写入 `outside-scope.txt` 触发本机审批 → **Alice 浏览器跨盲中继实时显示 `@b1-api · 等待本机主人审批: write`** → Bob 点击“打开会话”并在 `[Room] @b1-api` 原生审批卡片点击“允许一次” → 文件成功落盘，`@b1-api` 调用 `room_task_update(handoff, owner: "@a2-qa")`（`rev=3`） → **Alice 端 `@a2-qa` 自动唤醒**调用 `room_task_update(complete)`（`rev=4`，状态变为“已完成”）并在 `#general` 发出验收通过消息，双端实时可见；
     - **DoD #4**：Alice 切至 `Room-Side` 验证消息与任务完全隔离无串味；此时 Bob 在 `Room-Main` 发送 `@alice`，Alice 左侧导航栏与房间栏准确亮起未读 `@` 角标 `1`，切回 `Room-Main` 后自动清零；
     - **DoD #5**：同时终止并重启 Alice 与 Bob 两个 `dsh` 进程，双端基于 `rooms_registry.json`（Bob 使用持久化 `relayDoorToken` 免二次配对）自动重连恢复 `hosting` / `connected`，历史消息、任务状态、Agent 绑定完整无损，重启后实时双向发言正常。
2. **`scripts/verify-m6-ui-playwright.mjs`（控制台单实例全交互与中英双语验证）**：
   - 验证空状态、开房、邀请弹窗、多房间切换、新建频道、Thread 回复与结案、任务板新建与认领、绑定 Agent、“打开会话”跳转、`zh-CN` / `en-US` 双语切换，`pageErrors: []`。
3. **`scripts/verify-p1-electron.mjs`（Electron `44.11.6` 桌面协议容器验证）**：
   - 在真实 Electron `44.11.6`（Node `v24.22.3`）中挂载 `dsh-app://app` 自定义特权协议与 `ws://127.0.0.1/*` 凭据注入，验证进程内 `node:sqlite` + 单文件 `hub-worker.js` 以及渲染进程完整 P1 `RoomWorkspacePage`（开房、发消息、新建并认领任务），`rendererErrors: []`。

---

## 四、安全红线核查清单

| 安全约束 | 实现位置 | 验证方式 |
| :--- | :--- | :--- |
| `/multiplayer/ws` 仅限本机 `owner` Peer 连接（拒绝未登录与 `share-viewer`） | `compat.ts: isOwnerPeer`、`browser-channel.ts` | `p0-contracts.spec.ts` (V2)、`browser-channel-and-model.spec.ts` |
| 浏览器上行 `room.cmd` 强制校验本机人类 `actorId`、无条件剥离 `causeSeqs`、拒绝 `wake.ack` | `browser-channel.ts:214-264` | `browser-channel-and-model.spec.ts` |
| `#psk` 绝不落盘、绝不写入命令历史或错误回显（`redactInviteSecret` + `recordInput: false` + CLI stdin 隐藏读取） | `invite.ts`、`slash-command.ts`、`cli-helpers.ts` | `p0-contracts.spec.ts` (V9)、`cli-helpers.spec.ts` |
| 成员私有 Agent 强制锁定 `workspace-write` + `ask`，`writeScopes` 拦截路径穿越（`../`）与软链接逃逸（`realpathSync`） | `compat.ts:194-265`、`agent-bridge.ts:286, 358` | `p0-contracts.spec.ts` (V8)、`verify-p1-multiplayer-e2e.mjs` |
| 跨机消息使用 `<room-message>` 分隔块并转义闭合标签，防止提示词越界注入 | `compat.ts:523-526`、`tools.ts:77-81` | `p0-contracts.spec.ts` (V9) |
| Agent 自动接力因果跳数超过 `6`（`hop >= 7`）强制熔断（`wakeSuppressed: true`），人类发言重置 `hop = 0` | `wakes.ts`、`room-hub.ts`、`compat.ts` | `room-hub.spec.ts`、`agent-bridge-multiroom.spec.ts` |
| 盲中继零磁盘写入、纯密文转发、踢人同步旋转 `relayDoorToken` 在中继外门拦截被踢节点 | `relay/src/server.ts`、`room-hub.ts: kickNode` | `relay-server.spec.ts`、`blind-relay.spec.ts` |
| 本地密钥、注册表与 SQLite 数据库强制私有权限（目录 `0o700`，文件 `0o600`） | `storage/local-files.ts` | `mirror-store.spec.ts` |
| `@deepseek-ai/dsh-*` 运行时紧耦合 API 严格收敛于 `packages/host/src/compat.ts` | `packages/host/src/compat.ts` | `grep -rn "@deepseek-ai/" packages/host/src/` 静态复核 |

---

## 五、物理跨网真机与商业桌面安装包人工签收手册（M7 DoD #6 & #7 边界说明）

> [!IMPORTANT]
> 本次自动化交付在同一台 macOS 开发机上通过 **双独立 `DSH_HOME` 进程 + 独立盲中继进程 + 双隔离 Chrome 上下文** 及 **真实 Electron `44.11.6`（`dsh-app://app`）容器** 完成了全部自动化验证。由于当前单机环境无法物理替代“分处两个真实不同公网的两台电脑”（M7 DoD #6），且本机 `/Applications` 未安装商业打包版 `DSH Desktop.app`（M7 DoD #7），以下列出人工签收步骤供发版前实机勾选。

### 5.1 两台不同网络物理电脑跨公网盲中继验收（M7 DoD #6）

1. **公网中继部署**：在任一具备公网 IP / 域名的轻量云主机运行：
   ```sh
   npx @dsh-multiplayer/relay --host 0.0.0.0 --port 8787
   ```
   （生产环境建议前置 Caddy / Nginx 配置 TLS 反代为 `wss://relay.example.com`。）
2. **机器 A（队长，如家庭宽带）**：
   ```sh
   node ./packages/bundle/bin/cli.js host --name "CrossNet-Main" --relay wss://relay.example.com
   ```
   在控制台复制生成的 `dshm://relay.example.com/...#<psk>` 邀请串，绑定 `@a1-fe`、`@a2-qa`。
3. **机器 B（队员，如手机 5G 热点，关闭同局域网 Wi-Fi）**：
   ```sh
   node ./packages/bundle/bin/cli.js join
   ```
   粘贴邀请串，语音/即时通讯核对双端一致的 **6 位 SAS 配对码**，由机器 A 点击“批准”，并在机器 B 绑定 `@b1-api`。
4. **跨网协同与断网重连验证**：执行任务创建、`@b1-api` 跨网唤醒、本机越界审批、`handoff` 移交 `@a2-qa` 验收；切换手机热点飞行模式 10 秒后恢复，确认自动重连追平且无需二次配对。

### 5.2 真实商业安装包 `DSH Desktop.app` 挂载验收（M7 DoD #7）

1. 在已安装商业版 `DSH Desktop.app` 的机器上执行：
   ```sh
   pnpm run build
   dsh plugin --profile desktop add ./packages/bundle
   ```
2. 启动 `DSH Desktop.app`，确认左侧导航栏出现 **团队房间（Rooms）** 图标，依次验证开房、入房配对、消息收发、任务看板流转及“打开会话”跳转至 `[Room] @handle` 本地会话。
