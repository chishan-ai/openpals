# L0 / L1 第四轮复核

**结论：方向和主体结构没有问题，但当前文档不能直接作为 L2 的输入。** 最严重的问题不是设计错误，而是文档回退：上上轮把 L1 整篇重写成 v4 时，v3 中已经过两轮复核的大量内容被悄悄删掉了。另外还有 8 处一致性或设计缺口。全部修正已写入 [l1_domain_and_protocol.md](../design/L1-domain-and-protocol.md)（v6，完整自包含）和 [top_level_architecture.md](../design/L0-architecture.md)（v2.5）。

## 已核实成立的部分

| 设计点 | 核实结果 |
| :--- | :--- |
| 跨机 Room 层不与 DSH 重复 | 成立。DSH 的 subagent / Team 限定在单进程同一棵树内，官方笔记明确把“跨父树通讯录”留作以后再做 |
| 发现走工具、身份走 `PromptContext` | 成立，与 `list_agents` + `subagent:identity` 做法一致 |
| 运行中用 `steer` 投递 | 成立。DSH 自己的 `sendMessage` 对同伴消息一律用 `steer`（`manager.ts:576`），空闲目标收到 `steer` 也会开始新一轮 |
| `wait_agent` 可直接复用 | 成立，它监听的正是 `steer` 写入的下一步收件箱 |
| 多房间按 `roomId` 隔离 | 成立，存储、握手、浏览器通道都带了 `roomId` |

---

## 一、文档回退：v4 重写删掉了已复核的内容（最严重）

v4 开头写着“四态追赶状态机保持不变”“与 v3 密码学原语一致”，但这些内容在文档里已经不存在了，只剩一句引用。被删掉的包括：

| 被删内容 | 影响 |
| :--- | :--- |
| 完整握手时序：`hostSig` 校验、配对码本地计算、`AuthRejected`、待配对上限 5 个、180 秒超时 | 实现者无从得知握手细节 |
| 帧加密规则：双向密钥、计数器 nonce、计数器不连续即断开 | 重放与乱序防护丢失 |
| 中继协议表：`host_bind` 的两种令牌哈希、`host_update_tokens`、`host_kick_conn`、`client_join` 的 `accessToken` | 中继双令牌机制只剩一句描述，无法实现 |
| 四态同步状态机图，以及 `SyncFrame`、`BaselinePart`、`CommandResultFrame`、`PushFrame` 类型定义 | `CommandFrame` 还在，但它引用的其他帧类型全部未定义 |
| 授权规则：Actor 必须属于本连接节点、常驻 Agent 只能由 Hub 内部代表、本机路由校验 `owner` | 第二轮复核修掉的冒充漏洞重新出现 |
| FTS 查询转义规则 | 实测会崩溃的问题重新出现 |
| 专用 Session 创建流程：`workspaceRegistry.create` + `attachSession` | 专用 Session 在控制台看不到 |
| 常驻 Agent 的工具白名单要先与现有工具求交集 | `tools.restrict()` 会因未知工具名抛异常 |
| 事件日志与幂等收据的保留条数 | 无界增长 |

**修正**：v6 把以上内容全部恢复，并与 v4/v5 新增的多房间、多 Agent、DSH 对齐内容合并成一份完整文档。

---

## 二、一致性与设计缺口（8 处）

| # | 问题 | 修正 |
| :--- | :--- | :--- |
| G1 | 版本标签全乱：L0 标题仍是 v2，结尾指向“L1 v3”；L1 标题是 v4，第七节是 v5 | 统一为 L0 v2.5 / L1 v6 |
| G2 | L0 第三节 L3 行还写着“参考 liveshare 按来源逐 Turn 限制”，与已定的“按专用 Session 锁定”矛盾 | 改为按专用 Session 锁定 + 工具拦截 |
| G3 | 多房间之后，`npx dsh-multiplayer host`（`DSH_ROOM_HOST=1`）每次启动是新建房间还是重开旧房间，没有定义 | 定为按房间名“已有则重开，没有则新建”；不带名字时重开最近托管的房间；启动时同时恢复注册表里所有自动连接的房间 |
| G4 | L0 的 MVP 表没有包含多房间和每人多 Agent，与第一节的设计约束脱节 | P1 加入每人多 Agent、多房间注册表与房间切换栏 |
| G5 | 因果跳数的来源不清：v5 改为运行中用 `steer` 后，一轮里可能先后收到多个来源的消息，`causeSeq` 只能填一个 | 改为 `causeSeqs`：本机记录本轮已投递的所有唤醒，Hub 取其中最大跳数加 1。同时说明跳数是防意外循环，不防恶意成员 |
| G6 | 唤醒的投递路径只写了离线情况：`pending_wakes` 只说离线时写入，在线时怎么投、`wake.ack` 后怎么处理、重复投递怎么去重都没定义 | 统一为收件箱模式：所有唤醒都在同一事务里写入 `pending_wakes`，在线时立即推送，确认后标记完成；重连追平后重发所有未确认的唤醒；本机按 `wake_id` 去重 |
| G7 | 身份头可被伪造：发送者信息拼在消息正文前面，正文里如果写一行假的 `Room human @alice (captain) sent...`，模型可能当真 | 正文放进明确分隔的引用块，身份头只由宿主生成；正文中出现分隔符时转义 |
| G8 | 同一个本地仓库被同时绑定给多个 Agent（如 A1、A2 或两个房间）时，它们共用一份工作区，会互相覆盖改动；DSH 官方 Team 文档也明确写了“共享同一 checkout，写入范围只是提示” | 绑定时检测同一 `workspacePath` 已被其他活跃绑定使用，给出警告，建议使用 DSH 实验性 `worktree` 为每个 Agent 建独立工作区 |

另外两处小问题，一并修正：

- **段落顺序**：`getSectionOrder()` / `getContextOrder()` 只接受 DSH 内置的名字列表（核实于 `system-prompt/src/index.ts:231`），第三方插件不能传自定义名字。v6 改为直接写数字：`room:policy` 用 610（紧跟 `TEAM_POLICY` 的 600），`room:identity` 用 125（紧跟 `SUBAGENT_DELEGATION` 的 120）。
- **工具清单**：`room_read_messages` 只在身份提示里出现过，从未定义。v6 列出完整的工具名单（参数定义留给 L2）。另外每个节点只能有一个人类 Actor，v6 在表结构里补了约束。

---

## 三、有意保留、不算缺陷的取舍

- **运行中的 `steer` 可能打断 Agent 手头的工作**：DSH 的 `send_message` 也是这样，属于与 DSH 一致的行为。v6 只补一条缓解措施：同一 Thread 内短时间的多条消息合并后再投递。
- **`NodeId` 在所有房间里相同**：不同房间的队长可以据此认出是同一台机器。小团队场景可以接受，作为已知限制记录。
