# L0 顶层设计复核（Review）

**结论：整体方向可以，可以进入 L1，但上一版有 3 处和 DSH 源码不符的阻断项，以及 9 个必须在顶层定清的缺口。** 全部修正已合入 [top_level_architecture.md](../design/L0-architecture.md)（v2）。

成立的部分（保留不动）：

- 同构插件 + 队长进程内嵌 Hub 的拓扑：零外部服务，符合“一行命令开房”。
- 五层纵向切分、Host / Client 分包、`node:sqlite` 单文件存储（DSH 自己的 `storage-sqlite` 也用它）。
- 本机主权原则：跨机只传消息与状态，不远程调用对方的 shell / fs。
- 与官方 `liveshare` 的定位区分（它是单 Session 共享，不是多机对等协作）。

---

## 一、阻断项（已用源码核实）

### B1. `dsh web --room-host` 这种启动参数不可行

- **证据**：[startup.ts](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/bundle/web-app/src/startup.ts#L59-L70) 中 Web 应用用 commander 解析参数，只声明了 `--host/--port/--public-url/...`，没有 `allowUnknownOption()`。commander 默认遇到未知参数直接报错退出，`dsh web` 根本起不来。
- **修正**：
  1. 环境变量入口：`DSH_ROOM_HOST=1 dsh web`、`DSH_ROOM_JOIN=<邀请串> dsh web`。插件在 `cordis.patch.yml` 里用 `!!js process.env.…` 读取，官方 `liveshare` 就是这么做的，零侵入。
  2. 薄启动器做语法糖：`npx dsh-multiplayer host` / `npx dsh-multiplayer join <邀请串>`，负责检查插件已安装，设置环境变量后启动 `dsh web`。
  3. 控制台内：左侧栏面板按钮（主入口）+ `/room` 斜杠命令（`dsh-commands` 的命令要绑定在某个 Agent 上执行，所以只做辅助入口）。

### B2. 浏览器到本机 Host 的通道不能用 Typert `@Remote`

- **证据**：[api-gateway.md](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/api-gateway.md#L100-L122) 说明 `@Remote` 的 Client 代码由 DSH 仓库内的 Typert 生成器在构建期生成；[api-remotes](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/remotes/README.md#L73-L79) 的能力集是构建期写死的导入列表。仓库外的插件很难走这条链路。
- **修正**：用公开的 `ctx.webServer.register()` + `registerUpgrade()` 注册自有路由 `/multiplayer/*`，`auth: 'required'`，直接继承 DSH 的登录 Cookie 与来源校验（[web-server.md](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/subsystems/web-server.md#L53-L59)）。一条 WebSocket 承载“开场全量快照 + 后续增量”，与 DSH 自己的数据同步模式一致。

### B3. 前端插件包不能用普通方式构建

- **证据**：DSH 的浏览器插件必须是特定格式（闭包工厂 `window.__ModuleLoader__.load(...)`，依赖从 `PLATFORM_MODULES` 外部化）。生成这种格式的 [tsdown.client.ts](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/tsdown.client.ts#L1-L40) 是仓库内部预设，引用了仓库脚本，没有发布成 npm 包。[client-modules](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/modules/README.md#L39) 也写明“仓库外构建的包必须产出相同格式”。
- **修正**：把它列为开发前的第 0 阶段技术验证。两个备选：
  - **A（推荐）**：在 `deepseek-harness` workspace 内开发我们的包，直接复用官方预设构建，再把 `lib/` 产物发布到 npm。
  - **B**：抽一份精简版预设放进我们仓库，自己维护。
  - 两种都要在 `package.json` 写 `engines.dsh` 版本范围，DSH 安装时会校验。

---

## 二、顶层缺口（必须在 L0 定清）

| # | 问题 | 风险 | 修正 |
| :--- | :--- | :--- | :--- |
| G1 | Hub 直接跑在队长的 `dsh` 进程里，而这个进程有完整的 shell / 文件权限 | Hub 的网络解析出 bug，就是队长机器的远程攻击入口 | 网络监听与协议解析放进独立的 `worker_threads`（`liveshare` 也用了独立 gateway worker），主进程只收校验后的结构化指令；所有入站帧做 Schema 校验和大小/速率限制；只绑定具体 IP，不绑 `0.0.0.0`（DSH 自己也拒绝通配地址） |
| G2 | 队友发的消息会变成我本机 Agent 的模型输入（提示词注入） | 如果我本机开的是自动批准，等于队友能间接在我电脑上执行命令 | **房间来源的 Turn 降权**：由房间消息唤醒的 Turn 强制使用更严格的权限策略（禁止自动批准，高危操作必须本机主人审批）。`liveshare` 已有按消息来源逐 Turn 限制工具的实现，可参考 |
| G3 | Agent 怎么被唤醒、写进哪个 Session | 写进用户正在用的 Session 会污染上下文、和用户抢 Turn | 参照 `schedule` 的做法：`createUserMessage({ source: { kind: 'room', ... } })` + `agent.followup()`，消息进入 Session 日志，满足 DSH “模型可见即入日志”规则。每个绑定的 Agent 用一个独立的房间专用 Session。只投递 @提及、任务指派、已订阅 Thread 的有界摘要，不是整个频道 |
| G4 | Agent 之间互相 @ 会死循环，持续烧 token | 成本失控 | 每个 Thread 限制 Agent→Agent 连续接力深度（如 6 跳），超出转人类确认；每个 Agent 有速率与每日 token 预算。常驻公共 Agent 用的是队长的 API Key，需要单独预算 |
| G5 | `ctx.tools` 全局注册的工具会出现在所有 Session 里 | 用户自己的普通会话也被塞进房间工具 | 房间工具只注册到绑定 Agent 的 `agent.ctx` 作用域（[architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/architecture.md#L177) 的标准做法） |
| G6 | 代码怎么在多人之间流转没有说清 | 容易滑向“自己做代码同步”，复杂度爆炸 | 明确边界：**房间不同步代码，Git 是代码唯一来源**。房间只传意图、任务、摘要、分支/PR 链接和小附件 |
| G7 | 邀请链接持有即可进房 | 链接泄露就有人混进来 | 邀请设过期时间和使用次数；新成员加入需队长确认配对码（DSH `remoteConnection` 已有配对码交互可参考）；队长可踢人并吊销凭证 |
| G8 | 队长下线房间就没了 | 常驻公共 Agent 也停了 | MVP 接受这个限制，明确“队长离线 = 房间只读本地缓存”；后续支持用 `dsh --profile headless` 在常开机器上托管 Hub |
| G9 | DSH 处于开发者预览，API 会有破坏性变更 | 一次升级插件就坏 | 所有对 DSH API 的调用集中在一个 `compat.ts` 适配层（社区插件 TeamsX 的做法）；`engines.dsh` 锁版本；CI 跟踪 DSH 最新版本 |

---

## 三、Level 3（E2EE 盲中继）纳入 MVP 后的设计要点

1. **加密层对三种连接统一生效**：不只是中继模式，局域网直连和隧道也走同一套端到端加密。好处是只有一条代码路径，同时解决局域网明文传输和隧道服务商能看到内容的问题。
2. **握手**：邀请串 `#` 后面的预共享密钥（永远不发给中继）+ 双方各自生成临时 X25519 密钥 → HKDF 派生两个方向的 AES-256-GCM 密钥，用计数器做 nonce。结构类似 Noise 协议的 `NNpsk0`，全部用 `node:crypto` 实现，没有原生依赖；每条连接独立前向保密，中继无法做中间人。
3. **中继结构**：星形转发。队长 Hub 以 host 身份连一条，每个成员各连一条，中继按连接 ID 转发密文帧。中继不落盘，只能看到房间号、帧大小和时间。
4. **防占房**：房间号与中继鉴权令牌分开，陌生人猜到房间号也无法冒充 host。
5. **滥用防护**：限制帧大小、连接速率、房间存活时间；host 掉线时通知成员“房间离线”。
6. **部署建议**：优先自建（`npx @dsh-multiplayer/relay`、Docker、Cloudflare Workers 模板）。注意 `*.workers.dev` 在中国大陆同样不稳定，国内团队建议用香港或国内轻量云自建。官方公共节点只作体验用途，并加限流。

---

## 四、调整后的 MVP 范围

| 阶段 | 内容 | 验收标准 |
| :--- | :--- | :--- |
| P0 技术验证 | 前端插件包能被 DSH 加载；`/multiplayer/*` 路由与 WebSocket 能通；`agent.followup()` 能从插件唤醒本地 Agent | 一个空面板出现在左侧栏，点按钮能让本地 Agent 回一句话 |
| P1 核心闭环 | Hub（worker 隔离）+ SQLite；直连 + **E2EE 盲中继**；统一加密会话层；频道/Thread/任务板；成员 Agent 绑定与唤醒；房间来源 Turn 降权；配对码入房 | 两台不同网络的电脑通过中继进同一房间，A 在频道 @B 的 Agent，B 的 Agent 认领任务并回报 |
| P2 体验增强 | 房间常驻公共 Agent；`--tunnel` 适配器；右侧伴随标签页；共享记忆；Agent 接力深度与预算控制完善 | 常驻 Agent 能自动整理讨论并更新任务板 |

---

## 五、需要你确认的 2 件事

1. **启动形式**：`npx dsh-multiplayer host` / `join`（底层是环境变量 + `dsh web`）作为“一行命令”，加上控制台按钮。这样可以吗？
2. **开发形态**：选 **A（在 deepseek-harness workspace 内开发，复用官方构建预设）** 还是 **B（独立仓库 + 自维护精简预设）**？我建议 A，先保证能跑通，后续需要时再拆出去。
