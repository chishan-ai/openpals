# 08 — P0 技术验证报告（`V1`–`V9` 真机实测结论）

- **验证日期**：2026-11-27
- **验证基线**：`@deepseek-ai/dsh@0.2.3-alpha.2`（对应仓库固定源码提交 [`4b399c3`](../../.dsh-commit)）
- **验证环境**：
  - macOS arm64
  - Web / CLI Host 运行时：Node.js `v26.13.1`（满足 DSH `engines.node: "^24.22.3 || >=26.13.1"`）+ Headless Chrome（`playwright-core`）
  - 桌面端运行时：`Electron 44.11.6`（内置 Node.js `v24.22.3`）
  - 构建与单测工具链：`pnpm` Workspace、`tsdown 0.21.10`、`TypeScript 5.8.3`、`Vitest 3.2.7`
- **设计回写**：实测发现的 5 项运行态差异已全部合入 [L2-interfaces.md](../design/L2-interfaces.md)（`v3` → `v3.1`）及 [`packages/host/src/compat.ts`](../../packages/host/src/compat.ts)。

---

## 一、总体结论

**`V1`–`V9` 九项技术验证全部通过（9 / 9 PASS）**。L0–L2 依赖的所有 DeepSeek Harness 扩展接缝（外部插件挂载、前端 `__ModuleLoader__` 闭包、Web / Electron 双端 `/multiplayer/ws` 鉴权通道、`node:sqlite` + 中文 `trigram` FTS5、单文件 `hub-worker`、`agent/created` 全路径恢复、`followup` / `steer` / `wait_agent` 即时唤醒、`agent/inbox/claimed` 轮次 `causeSeqs` 归因、`session/event` 用量统计、作用域工具与 `room:identity` 提示词保活、`workspace-write` + `ask` 原生审批状态流、扩展 `MessageSource` 渲染与 `/room` 命令 `#psk` 脱敏）均已在真实运行态跑通，可以进入 P1 第一步实现。

---

## 二、分项验证结果（`V1`–`V9`）

| 编号 | 验证内容 | 结论 | 验证载体 | 实测关键证据 |
| :--- | :--- | :---: | :--- | :--- |
| **V1** | 独立仓库构建的前端包加载与双语切换 | **PASS** | [`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs) | `packages/client-ui/lib/client.js`（11.49 kB，`window.__ModuleLoader__.load` CJS 闭包，仅外部化 `PLATFORM_MODULES`，内联 `@dsh-multiplayer/protocol` 主入口，0 个 `node:*` 引用）在真实 `dsh` Web 中加载成功；左侧导航栏出现“团队房间”及未读角标 `2`，点击渲染占位工作台；`zh-CN` 显示 `团队房间（P0 技术验证）`，`en-US` 显示 `Team rooms (P0 verification)`，`pageErrors = []`。 |
| **V2** | `/multiplayer/ws` 浏览器通道与 Owner 鉴权 | **PASS** | [`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs)、[`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts) | 浏览器通过 `(ctx.get('connection') as ConnectionHandle).openWebSocket('/multiplayer/ws')` 成功建连，首包 Ping 往返 `13 ms (#1)`，点击按钮二次往返 `1 ms (#2)`；未带凭据的裸 WebSocket 连接被 `host-webserver` 拒绝（401）；携带 `principal.kind = 'share-viewer'` 的非 Owner Peer 被 `isOwnerPeer` 拦截并返回 `403 Forbidden`。 |
| **V3** | 桌面版（Electron `dsh-app://` 与凭据注入） | **PASS（协议模拟壳）** | [`scripts/verify-p0-electron.mjs`](../../scripts/verify-p0-electron.mjs) | 在真实 `Electron 44.11.6`（内置 Node `v24.22.3`）中按 `apps/desktop/src/main.ts:831-863` 复现 `dsh-app://app` 自定义协议、`window.__DSH_TRANSPORT__.streamBaseUrl` 与 `webRequest.onBeforeSendHeaders` 自动注入 Cookie 机制：前端在 `origin = "dsh-app://app"` 下成功加载 `client-ui` 并连上 `/multiplayer/ws`（RTT `13 ms (#1)`）。*边界说明*：本验证使用 Electron 44 探针窗口（非完整打包的 DSH Desktop `.app` 安装包，且探针 preload 未开 `contextIsolation`）；真实桌面安装包将在 P1 验收阶段复测。 |
| **V4** | `node:sqlite`（L1 完整表结构 + 中文 FTS5）与单文件 `hub-worker` | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts)、[`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs)、[`scripts/verify-p0-electron.mjs`](../../scripts/verify-p0-electron.mjs) | Node `v26.13.1` 与 Electron 内置 Node `v24.22.3` 均原生运行 `node:sqlite`（`DatabaseSync`），完整建好 L1 10 张 `STRICT` 表、部分唯一索引及 `fts5(..., tokenize = 'trigram')` 触发器，中文短语（`支付退款接口`）与特殊符号转义（`@bob-api`）命中 `ftsHits = 2`；`packages/host/lib/hub-worker.js`（1.67 kB 单文件，仅含 `node:http`、`node:worker_threads`、`node:crypto`）在 Web 与 Electron Worker 线程中均成功独立启动并监听本地端口、产出 6 位 SAS 校验码。 |
| **V5** | 专用 Session 侧栏挂载与双路径重启恢复 | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts)、[`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs) | 专用会话在真实 Web 左侧工作区下显示为 `[Room] @test-agent`；在 Vitest 进程内基于真实磁盘 `JsonlPersistence` 销毁并重建 `Context` 模拟重启，两条恢复路径——**(a)** 插件 `triggerWakeup` 调 `resumeRoomSession` 恢复，**(b)** 外部（模拟 `session-controller`）以空 `setup: () => {}` 直接 `ctx.agents.resume` 恢复——均通过全局 `agent/created` 钩子完整装回 `room_send_message`、`room:policy`、`room:identity` 与工具拦截，且本地单机 `team_task_*` 与 `team:policy` 被彻底禁用；同时覆盖 `ensureRoomSession` 预留 `sessionId` 的惰性创建与幂等复用。 |
| **V6** | 唤醒投递（`followup` / `steer` / `wait_agent`）与轮次 `causeSeqs` + 用量追踪 | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts) | 空闲态投递走 `followup`（`[101, 102]`）；工具执行中投递自动切 `steer`（`[103]`），直接断言 Turn 1 `room_send_message` 捕获的 `causeSeqs === [101, 102, 103]`；Turn 2 调真实 `wait_agent(timeout_ms: 30000)` 阻塞等待时外部 `steer`（`[202]`）在 `< 200ms` 内立即唤醒，断言 Turn 2 `room_send_message` 捕获的 `causeSeqs === [201, 202]`；Turn 3 人类直接发普通消息后断言 `causeSeqs === []`（`hop = 0`）；`session/event` 准确累加 `assistant/message.usage` Token 用量。 |
| **V7** | 作用域工具隔离、提示词顺序与常驻公共 Agent 工具限制 | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts) | `room_send_message` 仅对房间绑定 Session 可见，普通会话 `schemas()` 中不可见；组装后 `room:policy`（`order: 610`）进入系统提示词，`room:identity`（`order: 125, required: true`）排在 `subagent:identity`（`order: 120`）之后且包含双作用域说明；常驻公共 Agent 经 `restrictResidentTools` 限制后仅保留全局 `web_search` 与自身作用域 `room_send_message`，`bash` 与 `write` 被完全屏蔽。 |
| **V8** | 权限锁定、原生审批串联与并行工具计数 | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts)、[`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs) | 成员私有 Agent 会话落盘 `sandbox/mode = 'workspace-write'` 与 `approval/policy = 'ask'`（真实 Web 底部状态栏显示 `工作区内修改`）；`writeScopes` 内写文件免审批放行；范围外写入（`src/outside.ts`）、路径穿越（`../escape.ts`）及指向工作区外的符号链接（`allowed/link-out.ts`）均被 `realpath` 校验拦截并触发 `waiting_local_approval:write` + 原生审批；调 `bash` 时批准后依次流转 `waiting_local_approval:bash` → `running_tool:bash` → `thinking` → `idle`，拒绝后跳过 `running_tool` 直接回到 `thinking` → `idle`；并行 `read` 期间按 `inFlight` 计数不提前误报 `thinking`。 |
| **V9** | 扩展 `MessageSource` 对话流渲染、日志校验与 `/room` 命令脱敏 | **PASS** | [`tests/p0-contracts.spec.ts`](../../tests/p0-contracts.spec.ts)、[`scripts/verify-p0-e2e.mjs`](../../scripts/verify-p0-e2e.mjs) | `room-message`（`form: 'relay'`，含 `</room-message>` 注入转义为 `&lt;/room-message&gt;`）与 `room-notice`（`form: 'notice'`）在真实 `ui-chat` 中渲染为可展开的“收到执行请求”触发卡片，点击展开后完整展示身份头与正文，无报错；会话日志通过 DSH 官方 `validateSessionLog(header, events)` 严格校验；执行 `/room join dshm://...#top_secret_psk_999` 后扫描磁盘全部 `.jsonl` 文件，确认不含 `top_secret_psk_999`。 |

---

## 三、P0 实测发现的设计偏差与修正（已同步至 L2 v3.1）

遵循 L2 §5.4“P0 发现与本文档不符的地方，先改文档再写代码”的约定，本次真机验证共捕获并修正 5 项设计/运行态差异：

### 1. Cordis 4 `inject` 语法与内置 `ctx.logger`（阻断级，L2 §2.1）
- **实测现象**：按 L2 v3 §2.1 编写 `export const inject = { required: [...], optional: [...] }` 后，`dsh` 启动时 `multiplayer-host` 永久停留在 `pending (waiting for services: required, optional)`；改为数组后又停留在 `waiting for service: logger`。
- **根因**：`@deepseek-ai/cordis@4.2.0-alpha.1`（`registry.d.ts:13`）的 `Inject` 类型为 `(keyof M)[] | { [K in keyof M]?: M[K] }`（对象形式表示服务重命名映射，而非必选/可选分组）；同时 `ctx.logger` 是 Cordis 内置属性而非注册服务，且 `@deepseek-ai/schemastery` 对象字段默认可选、不存在 `.optional()` 方法。
- **修正**：`Service` 子类使用 `static inject = ['agents', 'sessions', 'sessionPersistence', 'tools', 'systemPrompt', 'workspaceRegistry', 'approval']`；`webServer`、`commands`、`agentTeams` 等可选服务统一通过 `this.ctx.inject(['...'], ...)` 或 `this.ctx.get('...')` 按需挂载。

### 2. `disableLocalTeam` 与 `TeamService`（`defaultEnabled: true`）的 `agent/created` 顺序竞态（高危，L2 §2.8）
- **实测现象**：在开启 `TeamService({ defaultEnabled: true })` 的环境中，重启恢复会话后 `ctx.tools.schemas(agent)` 仍包含 `team_task_create`。
- **根因**：
  1. `TeamService.setEnabled(agent, false)` 是异步方法，且当会话尚未写入 `team/mode` 事件（`projection.enabled === undefined`）时，`isEnabled(agent)` 返回 `false`，导致 `if (this.isEnabled(root) !== enabled)` 判定为无需写入事件；若 `multiplayer-host` 的 `agent/created` 先于 `TeamService` 执行，随后运行的 `TeamService` 看到 `projection.enabled === undefined` 会反手写入 `enabled: true`。
  2. `ctx.tools.schemas(agent)` 在不传步骤级 `ResolvedToolSet` 时只过滤 `restrict` 规则而不求值 `{ when }` 条件。
- **修正**：`disableLocalTeam` 同时做两件事：(1) 将 `['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']` 与全局已注册工具求交集后调用 `agent.ctx.tools.restrict({ deny })`；(2) 通过 `this.ctx.inject(['agentTeams'], ...)` 注册 `agent/created` 监听并 `await agentTeams.setEnabled(agent, false)`（Cordis 保证该回调晚于 `TeamService.[Service.init]()` 注册，彻底消除顺序竞态，同时屏蔽 `team:policy` 提示词）。

### 3. DSH `blank` 空会话的侧栏隐藏与“新建会话”复用劫持机制（高危，L2 §2.2 / §2.7 / §2.8）
- **实测现象**：核查 `session-query/src/list-metadata.ts:18` 与 `client/ui-workspace/src/client/tree.ts:242, 293`、`navigation.ts:76-84` 发现，DSH 会话在首次写入 `turn/start` 事件前 `blank` 恒为 `true`。处于 `blank: true` 的会话不仅在侧栏默认隐藏、显示标题被强制覆盖为“新会话”，而且当用户在该工作区点击“新建会话”时，`session-controller`（`api/session-controller/src/agent.ts:384-402`）会直接复用该工作区第一个未归档的 `blank` 会话，导致提前创建的空闲房间专用 Session 被普通对话劫持。
- **修正**：对齐 DSH 官方 `schedule` 插件（`packages/schedule/schedule/src/runtime.ts:419-451`）的做法：`bindAgent` 先在 `bindings.json` 预留确定性的 `sessionId`；真正调 `createRoomSession` 落盘挂载并 `sessions.flush` 的时机放在**首次收到唤醒投递**（立即开始第 1 轮使 `blank` 翻转为 `false`）或主人从房间侧栏主动点击“打开会话”时。

### 4. `ui-chat` 对扩展 `MessageSource` 的触发卡片呈现与工作区树默认折叠（信息级，L2 §5.2 V5 / V9）
- **实测现象**：
  1. `ui-workspace` 中后台新挂载的叶子工作区组默认折叠（`groupExpansion[key] ?? false`），展开工作区组后即可看到 `[Room] @test-agent`。
  2. `ui-chat`（`turn-trigger.ts:35-60`）将自定义来源（`room-message` / `room-notice`）的唤醒消息渲染为默认折叠的“收到执行请求 / Execution requested”触发卡片，点击卡片即可展开查看完整身份头与消息正文。
- **修正**：已在 L2 v3.1 §5.2 V9 中补充该前端真实呈现行为说明。

### 5. CLI 测试 Profile 初始化与客户端 `ConnectionHandle` 类型窄化（低危，L2 §4.3 / §5.1）
- **实测现象**：
  1. `dsh plugin add` 拒绝相对路径（`InvalidInstallSpecError: a local path must be absolute`），且直接对不存在的新 profile 执行 `dsh plugin --profile mp-dev add` 只生成 `base` 配置（不含 Web 服务）。
  2. `@deepseek-ai/dsh-client-connection/client` 因前后端共用 `'connection'` 服务键而未声明全局 `Context.connection` 类型合并。
- **修正**：L2 v3.1 §5.1 更新为先用 `dsh --profile mp-dev --from-default-profile web --dump-config >/dev/null` 播种 Web 模板、再用绝对路径 `"$PWD/packages/bundle"` 安装并以 `dsh --profile mp-dev --no-open` 启动；§4.3 明确 `(ctx.get('connection') as ConnectionHandle).openWebSocket('/multiplayer/ws')` 写法。

---

## 四、复现命令

**本地验证工具链前提**：`vitest.config.ts` 与两个 E2E 脚本从 git-ignored 的 `.tools/` 目录解析运行时（`.tools/dsh` 安装 `@deepseek-ai/dsh@0.2.3-alpha.2` 与 `playwright-core`，`.tools/electron` 安装 `electron@44`，`.tools/node` 提供满足 `^24.22.3 || >=26.13.1` 的 Node）。在仓库根目录下执行：

```sh
# 1. 构建全部 5 个包并执行 TypeScript 严格类型检查
pnpm run build && pnpm run typecheck

# 2. 运行 Vitest 核心契约套件（覆盖 V2, V4, V5, V6, V7, V8, V9）
pnpm run test

# 3. 运行真实 dsh Web + Headless Chrome 端到端验证（覆盖 V1, V2, V4, V5, V8, V9）
node scripts/verify-p0-e2e.mjs

# 4. 运行真实 Electron 44 桌面端协议与内置 Node SQLite / Worker 验证（覆盖 V3, V4）
node scripts/verify-p0-electron.mjs
```
