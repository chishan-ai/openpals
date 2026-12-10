# `dsh-multiplayer` L1 设计（v6.11）：领域模型、存储、协议与 Agent 协同

> [!NOTE]
> **关联专项设计**：Room 代码库声明（`ProjectRepoSpec`）、本机目录映射（`LocalRepoMount`）、`bindings.json` v2 身份档案、`ExecutionRun`、房间级挂载与 `BindAgentDialog` 三态交互及本机内嵌审批 WS 帧扩展详见 [工作空间与生命周期设计（`workspace-and-lifecycle.md` v1.1）](workspace-and-lifecycle.md)；自动进话题与单 Agent 隐式唤醒详见 [对话流与话题协作设计（`conversation-and-threading.md`）](conversation-and-threading.md)；云端盲中继的隐私友好聚合统计与内置看板详见 [`openpals-relay` 隐私友好聚合统计与内置看板设计（`relay-telemetry.md` v1.1）](relay-telemetry.md)。
>
> **v6.11 说明**：承接 [`openpals-relay` 隐私友好聚合统计设计 v1.0](relay-telemetry.md)，明确 §4.3 盲中继可在内存中维护基于每日随机轮换盐（ephemeral daily salt）的不可逆 HMAC 去重聚合计数（近似日活 IP、活跃房间数、峰值与转发字节数），跨 UTC 零点丢弃盐与哈希集合，严禁落盘或暴露明文 IP/房间号，外层 WS 协议零变更。
>
> **v6.10 说明**：承接 [工作空间与生命周期设计 v1.1](workspace-and-lifecycle.md) 解耦房间挂载与 Agent 身份：（1）§2 本机文件补齐 `repo-mounts.json` 与 `executions.json`，`bindings.json` v2 将 `workspacePath` 改为可选并新增可选 `allowedRepoKeys`；（2）§5.4 `/multiplayer/ws` 的 `registry.bind_local_agent` 将 `workspacePath` 改为可选、新增 `allowedRepoKeys?: RepoKey[]`，并同步登记 `mounts.updated` / `mount.upsert` / `mount.remove` 与审批/执行流帧；（3）§7.1 修订绑定与执行隔离规则——后台房间 Session 不再调用 `workspace.attachSession` 污染 DSH 个人工作区，本地目录归属房间级 `LocalRepoMount`（Git 仓库默认 Lobby 只读 + Task 独立 Worktree，仅对 `plain_dir` / `direct_dir` 提示并发写入风险）。
>
> **v6.9 说明**：合入 [对话流与话题协作设计](conversation-and-threading.md) Phase 1–2：（1）`threads.root_message_id` 增加部分唯一索引 `uq_threads_root_message`，`RoomHub` 处理 `replyToMessageId` 时优先复用指向同一根消息的已有 Thread，消除并发回复重复建串；（2）`pending_wakes` 与 `WakeView` 增加可选 `triggerMessageId`（列 `trigger_message_id`）及 `reason = 'thread_reply'`，用于频道根消息唤醒后的精准分桶与默认话题回复；（3）`message.send` 增加可选 `suppressImplicitWake`，支持人类在单 Agent 话题内无 `@` 追问时自动唤醒或显式静音。
>
> **v6.8 说明**：`Handle`（1.2）与 `@提及` 解析（7.6）放开中文及中英混合名字支持（CJK 首字符允许 1..32 位，ASCII 首字符允许 2..32 位，字符集支持中文汉字、小写字母、数字、`_`、`-`）；Hub 在 `message.send` 结合房间启用成员名单做中文无空格前缀匹配（如 `@小林帮我看下接口` 可精准唤醒 `@小林`）。
>
> **v6.7 说明**：简化添加本机 Agent 流程：`/multiplayer/ws` 下行 `registry.snapshot` 附带可选 `localWorkspaces?: LocalWorkspaceSummary[]`，上行新增 `registry.list_workspaces` 查询本机 `workspaceRegistry` 与已绑定工作区目录，供前端自动预选目录与生成可用 `@handle`。
>
> **v6.6 说明**：合入 M6a 浏览器通道落地修正：`/multiplayer/ws` 下行 `registry.snapshot` 附带可选 `localNodeId?: NodeId`，供多成员房间下前端 `ClientRoomModel` 精确识别本机人类 Actor（无需猜测或依赖是否已绑定私有 Agent）。
>
> **v6.5 说明**：合入 M2/M3a 二次复核修正：撤回“业务失败写 `command_receipts`”（仅提交成功的写指令在同一事务内记回执，避免失败回执挤占 5,000 条去重窗口）；在协议层按 JSON UTF-8 字节定稿大文本字段上限（`bodyMd <= 64 KiB`、`contentMd <= 96 KiB`、`description <= 32 KiB`、`resultSummary` / `note` / `handoffNote <= 16 KiB`），保证任意合法字段组合均低于 `112 KiB` 单事件上限；明确队长跨人删任务与 `actor.set_enabled` 仅限人类 Actor（队长节点名下的私有 Agent 不继承人类队长特权）；`MirrorStore` 快照改为收齐分片后在 `sync.baseline_end` 单事务原子替换，中途断线不破坏原有离线镜像；记录 `rooms_registry.json` 的 `tls` 字段并统一 §5.5 `message.posted.thread` 说明。
>
> **v6.4 说明**：合入 M2 代码评审修正（3.1、5.3、7.6）：单个领域事件序列化后不得超过 112 KiB（`MAX_EVENT_PAYLOAD_BYTES`），超限返回 `VALIDATION_FAILED`；常驻公共 Agent 不具备队长权限，不能执行 `actor.*` 与 `wake.ack`；`actor.upsert_agent` 只允许人类 Actor 调用；常驻 Agent 的唤醒不随节点重发，由 Hub 内部投递。
>
> **v6.3 说明**：合入开发计划二轮自审修正：`/multiplayer/ws` 补齐 `registry.ensure_agent_session`（在前端跳转前惰性落盘预留 Session）与 `room.mark_read`（推进 `rooms_registry.json` 中的 `lastReadSeq` 清零未读与 `@` 角标）；明确快照每频道默认最近 50 条且单块 `sync.baseline_chunk <= 128 KiB` 分片规则（避免超出盲中继 256 KiB 上限）；定稿 §5.3 默认令牌桶限速参数；`dsh.client.inject` 补齐 `@deepseek-ai/dsh-client-ui-workspace`。上层约束见 [L0 v2.7](L0-architecture.md)，接口契约见 [L2 v3.3](L2-interfaces.md)。
>
> **v6.2 说明**：合入 [07 第二轮复核](../reviews/07-L2-second-review.md)：一条指令一个事件一个 `seq`（跳数超限不再另发系统消息）、新增 5.5 领域事件与共享视图类型、读指令不写日志、追平后补发瞬态快照、房间能力改在 `agent/created` 安装、常驻 Agent 工具限制改用公开接口、`approve` 不产生唤醒。
>
> **v6.1 说明**：在 v6（完整自包含版）基础上，已同步合入 [L2 设计评审](../reviews/06-L2-review.md) 发现的跨层协议与前端清单修正（补齐成员上行瞬态 `ClientEphemeralFrame`、`message.send` 自动建串与 `thread.set_status`、`history.page` / `search.messages` 可选游标、`/multiplayer/ws` 的 `registry.result` 与房间激活/管理帧、`MessageSource.triggerSeqs` 数组、修正 `tools/pre-execute` `{ kind: 'ask' }` 与 `dsh.client` 清单）。上层约束见 [L0 v2.6](L0-architecture.md)，接口契约见 [L2 v2](L2-interfaces.md)。

---

## 一、层级、标识与邀请串

### 1.1 层级与隔离

```text
RoomManager（每台 dsh 一个：同时托管 M 个房间 + 加入 K 个他人房间）
 └── Room（安全与数据隔离边界：独立数据库、密钥、花名册、任务板、共享记忆）
      ├── Actors（人类，以及各人名下的多个私有 Agent，以及常驻公共 Agent）
      └── Channel（话题频道，房间内全员可见，不做频道级权限）
           └── Thread（子话题，挂在频道根消息或任务下；Agent 唤醒时按 Thread 截取上下文）
```

需要互相不可见的人，必须分到不同 Room，不能只分到不同 Channel。

### 1.2 标识

| 类型 | 示例 | 生成方 | 说明 |
| :--- | :--- | :--- | :--- |
| `RoomId` | `room_01967a8f…` | 队长建房（UUIDv7） | 所有跨机握手和本机浏览器帧都显式携带 |
| `NodeId` | `node_3fa9c1…` | 本机首次启动 | 必须等于 `node_` + Ed25519 公钥 SHA-256 前 16 位十六进制，Hub 握手时校验；所有房间共用（已知限制：不同房间的队长能认出同一台机器） |
| `ActorId` | `act_01967a90…` | Hub | 人类、成员私有 Agent、常驻公共 Agent 统一主键 |
| `Handle` | `小林`、`阿杰`、`alice`、`a1-fe` | 注册时指定 | 房间内唯一，支持中文汉字、小写字母、数字、`_`、`-`（中文首字符 1..32 位，ASCII 首字符 2..32 位），用于 `@` 提及 |
| `ChannelId` / `ThreadId` / `MessageId` | `ch_general`、`th_…`、`msg_…` | Hub | 建房默认创建 `ch_general` |
| `TaskId` | `task-1` | Hub 房间内自增 | |
| `EventSeq` | `1, 2, 3…` | Hub | 每个房间独立单调递增，是同步游标 |
| `Hop` | `0, 1, 2…` | Hub | 因果跳数，见 7.7 |

### 1.3 邀请串

```text
dshm://<authority>/<roomId>?m=<direct|tunnel|relay>&t=<ticketId>&h=<captainKeyFp>#<psk>
```

| 部分 | 含义 | 谁能看到 |
| :--- | :--- | :--- |
| `authority` | 直连 IP:端口、隧道域名或中继域名 | 所有人 |
| `t` | 入房票据，有过期时间和使用次数，可随时作废 | 只在加密通道内发给 Hub |
| `h` | 队长 Ed25519 公钥指纹，首次入房时校验对端身份 | 本机使用 |
| `#psk` | 256 位预共享密钥，只用于首次入房 | 只在本机使用，解析后立即剥离，不进任何请求、请求头或中继帧 |

中继准入使用两种令牌：

| 令牌 | 来源 | 用途 |
| :--- | :--- | :--- |
| `relayJoinToken` | `HKDF-SHA256(ikm = psk, salt = roomId, info = "dshm-relay-join-v1", 32 字节)` | 新人首次入房 |
| `relayDoorToken` | 256 位随机值，入房批准后随 `AuthAccepted` 下发，存入 `rooms_registry.json` | 老成员重连 |

队长轮换 PSK 只影响新人令牌，老成员照常重连。踢人时先向在线老成员推送新的 `relayDoorToken`，再更新中继。

---

## 二、本机文件布局（`$DSH_HOME/multiplayer/`）

| 路径 | 所在机器 | 内容 | 权限 |
| :--- | :--- | :--- | :--- |
| `identity.json` | 所有人 | 本机 `NodeId` 与 Ed25519 密钥对 | 0600 |
| `rooms_registry.json` | 所有人 | 托管和加入的所有房间：`{ roomId, roomName, role, mode, authority, tls, captainPubKeyB64, relayDoorToken?, autoConnect, lastReadSeq, lastHostedAt? }`（`tls` 记录直连/中继是否走 `wss`，重连时用） | 0600 |
| `bindings.json` | 所有人 | 以 `(roomId, actorId)` 为键（v2 身份档案）：`{ handle, sessionId, workspacePath?, allowedRepoKeys?, agentPreset?, roleSummary, dailyTokenLimit, memoryFilePath }`。不同键必须对应不同的 `SessionId` | 0600 |
| `repo-mounts.json` | 所有人 | 本机私有房间代码库映射（`LocalRepoMount`）：`{ roomId, repoKey, localPath, vcsKind, isolationMode, allowLobbyWrite?, worktreeRoot?, setupCommand? }`，绝不跨机广播 | 0600 |
| `executions.json` | 所有人 | 本机私有执行实例表（`ExecutionRun`）：按 `(roomId, actorId, scope, taskId?)` 记录 Lobby 只读会话与 Task 独立 Worktree 会话状态 | 0600 |
| `rooms/<roomId>/secrets.json` | 队长 | PSK、中继 host 令牌、当前 `relayDoorToken` 原文 | 0600 |
| `rooms/<roomId>/room.v1.sqlite` | 队长 | Hub 权威数据库 | 0600 |
| `rooms/<roomId>/mirror.v1.sqlite` | 成员 | 只读镜像：快照、事件、`lastAppliedSeq`；队长离线时可浏览 | 0600 |
| `rooms/<roomId>/workspace/` | 队长 | 常驻公共 Agent 的隔离目录 | 0700 |

密钥不进数据库，所以数据库备份或导出不会泄密。

---

## 三、Hub 数据库（`room.v1.sqlite`）

### 3.1 写入规则

- 每个托管房间一个 `DatabaseSync` 实例，只在队长主线程使用；worker 线程不碰数据库。
- 每次写操作在一个事务内按顺序完成：
  1. 查 `command_receipts`，如果 `(node_id, req_id)` 已执行过，直接返回保存的结果；
  2. 向 `event_log` 插入一行，取得 `seq`；
  3. 用这个 `seq` 写业务表；需要唤醒 Agent 时，在同一事务里写 `pending_wakes`（见 7.6）；
  4. 写 `command_receipts`；
  5. 提交后，向本房间处于 `Live` 状态的连接广播 `(roomId, seq, event)`，并推送新唤醒。
- `DatabaseSync` 是同步接口，会阻塞队长 dsh 的事件循环，事务内禁止网络 I/O、验签等耗时操作。
- 一条写指令最多产生一个领域事件（5.5），即最多占用一个 `seq`；`messages.seq` 的唯一约束依赖这一点。需要同时创建多个实体时（如回复根消息时自动建 Thread），新实体随同一个事件下发；回复已有 Thread 时，刷新了 `lastMessageAt` 的 Thread 同样随该 `message.posted` 下发。
- `nodes.last_seen_at` 是易变字段，Hub 每条指令都会刷新但不产生事件；成员镜像中的该字段只在下次快照时更新，界面判断在线请用 `presence` 瞬态。
- 读指令（`history.page`、`search.messages`）走只读事务，不写 `event_log` 和 `command_receipts`。
- 业务校验失败（`CAS_CONFLICT`、`FORBIDDEN`、`NOT_FOUND` 等）、限速拒绝与帧格式错误均回滚并不写 `command_receipts`（副作用为 0 次，客户端重试或修正参数不受旧错误锁死，也不会挤占已提交写指令的 5,000 条去重窗口）。
- 大文本字段在协议层同时按 JSON 转义后的 UTF-8 字节数设上限（消息 `bodyMd <= 64 KiB`、记忆 `contentMd <= 96 KiB`、任务 `description <= 32 KiB`、`resultSummary` / `note` / `handoffNote <= 16 KiB`），且单个领域事件的 JSON 序列化不得超过 112 KiB（`MAX_EVENT_PAYLOAD_BYTES`），保证任意合法字段组合均不会在提交阶段卡死或超出 128 KiB 快照分片与 256 KiB 盲中继上限。
- `messages.kind` 中的 `system`、`task_event`、`agent_turn_card` 为预留值，P1 不产生；任务动态由界面根据 `task.upserted` 事件渲染。
- 用 `PRAGMA user_version` 单调递增管理表结构版本。

### 3.2 表结构

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA user_version = 1;

CREATE TABLE room_meta (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  room_id                  TEXT NOT NULL,
  name                     TEXT NOT NULL,
  captain_node_id          TEXT NOT NULL,
  max_agent_hops           INTEGER NOT NULL DEFAULT 6,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE invite_tickets (
  ticket_id                TEXT PRIMARY KEY,
  max_uses                 INTEGER NOT NULL DEFAULT 10,
  used_count               INTEGER NOT NULL DEFAULT 0,
  expires_at               INTEGER NOT NULL,
  revoked                  INTEGER NOT NULL DEFAULT 0,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE nodes (
  node_id                  TEXT PRIMARY KEY,          -- = 'node_' + sha256(pubkey)[0..16]
  public_key_b64           TEXT NOT NULL UNIQUE,
  display_name             TEXT NOT NULL,
  role                     TEXT NOT NULL CHECK (role IN ('captain', 'member')),
  status                   TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  joined_at                INTEGER NOT NULL,
  last_seen_at             INTEGER NOT NULL
) STRICT;

-- 每个节点：1 个人类 + 任意多个私有 Agent
CREATE TABLE actors (
  actor_id                 TEXT PRIMARY KEY,
  node_id                  TEXT NOT NULL REFERENCES nodes(node_id),
  kind                     TEXT NOT NULL CHECK (kind IN ('human', 'member_agent', 'resident_agent')),
  owner_human_actor_id     TEXT REFERENCES actors(actor_id), -- member_agent 指向主人；human 为空；resident_agent 指向队长或为空
  handle                   TEXT NOT NULL UNIQUE,
  display_name             TEXT NOT NULL,
  role_summary             TEXT NOT NULL DEFAULT '',         -- 职责简介，供他人和 Agent 选择协作对象
  capabilities_json        TEXT NOT NULL DEFAULT '[]',
  enabled                  INTEGER NOT NULL DEFAULT 1,
  resident_daily_tokens    INTEGER,                          -- 只用于 resident_agent
  resident_tokens_today    INTEGER NOT NULL DEFAULT 0,
  budget_day_utc           TEXT NOT NULL DEFAULT '',
  created_at               INTEGER NOT NULL,
  CHECK ((kind = 'member_agent') = (owner_human_actor_id IS NOT NULL) OR kind = 'resident_agent')
) STRICT;

CREATE INDEX idx_actors_node ON actors(node_id);
CREATE UNIQUE INDEX uq_actors_one_human_per_node ON actors(node_id) WHERE kind = 'human';

CREATE TABLE channels (
  channel_id               TEXT PRIMARY KEY,
  name                     TEXT NOT NULL UNIQUE,
  topic                    TEXT NOT NULL DEFAULT '',
  archived                 INTEGER NOT NULL DEFAULT 0,
  created_by_actor_id      TEXT NOT NULL REFERENCES actors(actor_id),
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE threads (
  thread_id                TEXT PRIMARY KEY,
  channel_id               TEXT NOT NULL REFERENCES channels(channel_id),
  root_message_id          TEXT,
  title                    TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN ('open', 'resolved')) DEFAULT 'open',
  last_message_at          INTEGER NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX uq_threads_root_message ON threads(root_message_id) WHERE root_message_id IS NOT NULL;

CREATE TABLE messages (
  message_id               TEXT PRIMARY KEY,
  seq                      INTEGER NOT NULL UNIQUE,          -- 等于本次写入的 event_log.seq
  channel_id               TEXT NOT NULL REFERENCES channels(channel_id),
  thread_id                TEXT REFERENCES threads(thread_id),
  sender_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  kind                     TEXT NOT NULL CHECK (kind IN ('chat', 'system', 'task_event', 'agent_turn_card')),
  body_md                  TEXT NOT NULL,
  mentions_json            TEXT NOT NULL DEFAULT '[]',       -- 去重后、已排除发送者自己的 ActorId 列表
  blocks_json              TEXT NOT NULL DEFAULT '[]',       -- P1 只有文本卡片和 Git 引用，附件留到 P2
  hop                      INTEGER NOT NULL DEFAULT 0,
  wake_suppressed          INTEGER NOT NULL DEFAULT 0,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_messages_scope_seq ON messages(channel_id, thread_id, seq);

-- 中文搜索用 trigram（实测 unicode61 对中文命中 0 条）
CREATE VIRTUAL TABLE messages_fts USING fts5(
  body_md, content = 'messages', content_rowid = 'seq', tokenize = 'trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
END;
CREATE TRIGGER messages_au AFTER UPDATE OF body_md ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;

CREATE TABLE tasks (
  task_id                  TEXT PRIMARY KEY,
  revision                 INTEGER NOT NULL DEFAULT 1,
  subject                  TEXT NOT NULL,
  description              TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
                             'pending', 'in_progress', 'in_review', 'completed', 'cancelled', 'deleted'
                           )) DEFAULT 'pending',
  owner_actor_id           TEXT REFERENCES actors(actor_id),
  reviewer_actor_id        TEXT REFERENCES actors(actor_id),
  creator_actor_id         TEXT NOT NULL REFERENCES actors(actor_id),
  source_thread_id         TEXT REFERENCES threads(thread_id),
  write_scopes_json        TEXT NOT NULL DEFAULT '[]',
  git_ref_json             TEXT NOT NULL DEFAULT '{}',        -- { repo?, branch?, commit?, prUrl? }
  result_summary           TEXT NOT NULL DEFAULT '',
  last_hop                 INTEGER NOT NULL DEFAULT 0,
  updated_at               INTEGER NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;

-- 任务是软删除，不用 ON DELETE CASCADE，由领域逻辑处理依赖
CREATE TABLE task_deps (
  task_id                  TEXT NOT NULL REFERENCES tasks(task_id),
  depends_on_task_id       TEXT NOT NULL REFERENCES tasks(task_id),
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id != depends_on_task_id)
) STRICT;

-- 唤醒收件箱：所有唤醒（无论目标在线与否）都先写这里，确认后标记完成
CREATE TABLE pending_wakes (
  wake_id                  TEXT PRIMARY KEY,
  target_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  trigger_seq              INTEGER NOT NULL,
  trigger_message_id       TEXT,
  hop                      INTEGER NOT NULL,
  reason                   TEXT NOT NULL CHECK (reason IN ('mention', 'thread_reply', 'task_assigned', 'handoff', 'review_requested', 'changes_requested')),
  channel_id               TEXT NOT NULL,
  thread_id                TEXT,
  task_id                  TEXT,
  sender_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  created_at               INTEGER NOT NULL,
  acked_at                 INTEGER                            -- 为空表示未确认，重连后重发
) STRICT;

CREATE INDEX idx_pending_wakes_open ON pending_wakes(target_actor_id, trigger_seq) WHERE acked_at IS NULL;

CREATE TABLE memory_docs (
  doc_slug                 TEXT PRIMARY KEY,
  title                    TEXT NOT NULL,
  content_md               TEXT NOT NULL,
  revision                 INTEGER NOT NULL DEFAULT 1,
  pinned_in_prompt         INTEGER NOT NULL DEFAULT 0,
  updated_by_actor_id      TEXT NOT NULL REFERENCES actors(actor_id),
  updated_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE command_receipts (
  node_id                  TEXT NOT NULL REFERENCES nodes(node_id),
  req_id                   TEXT NOT NULL,
  seq                      INTEGER,
  response_json            TEXT NOT NULL,
  created_at               INTEGER NOT NULL,
  PRIMARY KEY (node_id, req_id)
) STRICT;

CREATE TABLE event_log (
  seq                      INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type               TEXT NOT NULL,
  actor_id                 TEXT,
  payload_json             TEXT NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;
```

### 3.3 保留策略

| 数据 | 保留 |
| :--- | :--- |
| `event_log` | 最近 10,000 条；成员重连时 `lastAppliedSeq` 早于最早一条，改发全量快照 |
| `command_receipts` | 最近 5,000 条 |
| `pending_wakes` 已确认的行 | 7 天 |
| 业务表（消息、任务等） | 不自动清理 |

### 3.4 搜索规则

- 查询去掉首尾空白后不少于 3 个字符：转义成短语 `'"' + q.replaceAll('"', '""') + '"'` 传给 `MATCH ?`。不能直接拼接用户输入：实测 `@bob-api`、`task-1` 会触发 FTS5 语法错误。
- 少于 3 个字符：用参数化的 `body_md LIKE ? ESCAPE '\'`。

### 3.5 成员镜像库（`mirror.v1.sqlite`）

保存最近一次快照、之后收到的事件和 `lastAppliedSeq`。每收到一条事件，先写入镜像库再推进 `lastAppliedSeq`。队长离线时界面只读展示，并标注“房间离线”。

---

## 四、连接、握手与中继

### 4.1 连接形态

| 连接 | 物理层 | 加密 |
| :--- | :--- | :--- |
| 队长自己的 RoomNode ↔ 本机 Hub | 进程内回环 | 不加密、不配对，身份固定为队长节点 |
| 直连 / 隧道 | 成员 WebSocket 连到队长 hub-worker | 4.2 统一加密层 |
| 盲中继 | 成员和 hub-worker 都出站连中继 | 外层 4.3 中继帧 + 内层 4.2 加密层 |

**多房间共用一个端口**：队长同时托管多个房间时，只运行一个 hub-worker、监听一个端口（开隧道也只需一条）。hub-worker 内存中保存 `Map<RoomId, 房间安全上下文>`，按 `ClientHello.roomId` 选择房间；该房间未在托管时直接断开。中继模式下，每个房间单独建一条到中继的 host 连接。

### 4.2 握手

| | 首次入房 `join` | 老成员重连 `resume` |
| :--- | :--- | :--- |
| 前提 | 邀请串（PSK、票据、队长指纹） | 注册表中已固定队长公钥，Hub 有本节点记录 |
| 密钥派生输入 | X25519 共享值 + PSK | X25519 共享值 |
| 校验队长 | ServerHello 签名 + 邀请串 `h` | ServerHello 签名 + 已固定公钥 |
| 校验成员 | Ed25519 签名 + 票据 + 队长核对配对码 | Ed25519 签名，节点状态必须是 `active` |

```mermaid
sequenceDiagram
    autonumber
    participant N as 成员 RoomNode
    participant W as 队长 hub-worker
    participant M as 队长主线程
    participant U as 队长控制台

    N->>W: ClientHello { v: 1, roomId, mode, ephN, nonceN }
    W->>N: ServerHello { ephH, nonceH, captainPubKey, hostSig }
    Note over N,W: transcript = SHA256("dshm-hs-v1" + roomId + ClientHello + 不含签名的 ServerHello)<br/>hostSig = 队长 Ed25519 对 transcript 签名<br/>成员校验签名与 h 或已固定公钥<br/>HKDF(ikm, salt = transcript) 派生 K_c2s 与 K_s2c（join 模式 ikm 混入 PSK）
    N->>W: 加密 AuthRequest { nodeId, pubKey, displayName, sig, ticketId? }
    W->>W: 校验 nodeId 等于公钥指纹、sig 有效；不通过直接断开，不打扰主线程
    W->>M: IPC：已校验的认证请求
    alt resume 且节点 active
        M->>W: 通过
        W->>N: 加密 AuthAccepted { roomId, role, actor, relayDoorToken }
    else join 且票据有效
        Note over N,U: 双方各自从 transcript 算出 6 位配对码，不经网络传输
        W->>N: 加密 PairingPending { expiresInSec: 180 }
        M->>U: 加入请求：请与对方核对配对码
        U->>M: 队长确认
        M->>M: 写入 nodes、创建人类 Actor、扣减票据
        M->>W: 通过
        W->>N: 加密 AuthAccepted { roomId, role, actor, relayDoorToken }
        Note over N: 写入 rooms_registry.json：队长公钥、relayDoorToken
    else 已吊销、票据无效或配对超时
        W->>N: 加密 AuthRejected { code } 后断开
    end
```

- **帧加密**：AES-256-GCM，两个方向各一把密钥；nonce = 4 字节方向标识 + 8 字节递增计数器。计数器不连续或校验失败立即断开。
- **配对限制**：每个房间最多同时 5 个待配对连接，超时 180 秒；等待期间允许心跳。
- **防洪泛**：hub-worker 按来源对握手限速；中继模式先过 4.3 的准入令牌。
- **踢人**：吊销节点、作废未用票据；可选轮换 PSK 并重发邀请。老成员靠身份重连，不受影响。

### 4.3 中继协议（`openpals-relay`）

控制帧用 JSON 文本帧，数据帧用二进制帧 `[connId: uint32 大端][密文]`。

| 方向 | 帧 | 规则 |
| :--- | :--- | :--- |
| Hub → 中继 | `host_bind { roomId, hostToken, joinTokenHash, doorTokenHash }` | 首次绑定登记 `SHA256(hostToken)`；之后重绑必须出示同一 `hostToken` |
| Hub → 中继 | `host_update_tokens { joinTokenHash, doorTokenHash }` | 轮换 PSK 或踢人换锁时更新 |
| Hub → 中继 | `host_kick_conn { connId }` | 切断指定连接 |
| 成员 → 中继 | `client_join { roomId, accessToken }` | `SHA256(accessToken)` 必须等于 `joinTokenHash` 或 `doorTokenHash`；host 不在线返回 `HOST_OFFLINE` |
| 中继 → Hub | `peer_open { connId }` / `peer_close { connId }` | 连接生命周期通知 |
| 双向 | 二进制数据帧 | 单帧上限 256 KiB，按连接限速 |
| 双向 | `ping` / `pong` | 25 秒心跳 |

中继只能看到房间号、连接数、帧大小和时间，不落盘。运维侧可在内存中统计按 UTC 日随机盐 HMAC 去重的匿名聚合指标（活跃独立 IP/房间数、在线峰值、密文转发量），跨天丢弃盐与哈希集合，不留存明文 IP 或房间号，且仅向内网直连或 Bearer Token 授权方开放（详见 [relay-telemetry.md](relay-telemetry.md)）。

---

## 五、同步与指令

### 5.1 连接同步状态

```mermaid
stateDiagram-v2
    [*] --> Authenticated: AuthAccepted
    Authenticated --> CatchingUp: sync.hello 且 lastSeq 不早于日志最早一条
    Authenticated --> SendingBaseline: sync.hello 且 lastSeq 为 0 或早于日志最早一条
    SendingBaseline --> CatchingUp: 记录快照位置 atSeq，分块发完快照，游标设为 atSeq
    CatchingUp --> Live: 按 seq 补发 (游标, 当前最新]，追平后同步发出 catchup_done 并加入广播集合，再发在线与活动态快照，最后重发该节点所有未确认唤醒
    Live --> [*]: 断开，移出广播集合
```

`SendingBaseline` 和 `CatchingUp` 状态的连接不在广播集合里，期间产生的事件已进入 `event_log`，由补发阶段按序补齐；追平和加入广播集合在同一个同步调用里完成，中间没有 `await`，所以不会漏也不会重。客户端仍校验每条 `seq` 等于本地加 1，跳号就重连。

在线状态和 Agent 活动态是瞬态，不在 `event_log` 里。连接进入 `Live` 后、重发未确认唤醒之前，Hub 先向它发一次 `presence` 和当前所有 Agent 的 `agent.activity`，让新连接立即看到当前状态。

### 5.2 帧类型

```ts
type SyncFrame =
  | { kind: 'sync.hello'; lastAppliedSeq: number }
  | { kind: 'sync.baseline_chunk'; atSeq: number; index: number; part: BaselinePart }  // 序列化后每块 <= 128 KiB（留足加密与 256 KiB 中继余量）；成员端先按序暂存分块，收到 sync.baseline_end 时在单事务内原子替换旧表并推进 lastAppliedSeq（中途断线保留原离线镜像）
  | { kind: 'sync.baseline_end'; atSeq: number; totalChunks: number }
  | { kind: 'sync.catchup_done'; headSeq: number }

type BaselinePart =
  | { type: 'room'; room: RoomMetaView; nodes: NodeView[]; actors: ActorView[] }
  | { type: 'channels'; channels: ChannelView[]; threads: ThreadView[] }
  | { type: 'messages'; channelId: ChannelId; messages: MessageView[] }   // 每个频道默认最近 50 条；超 128 KiB 时拆为多个同类型 chunk
  | { type: 'tasks'; tasks: TaskView[]; deps: TaskDepView[] }
  | { type: 'memory'; docs: MemoryDocView[] }

type CommandFrame = {
  kind: 'cmd'
  reqId: string                // 断线重试去重
  actorId: ActorId             // 以哪个 Actor 身份执行，Hub 校验归属（5.3）
  causeSeqs?: number[]         // 由本机 AgentBridge 按本轮已认领唤醒填写，见 7.7；人类指令不带
  action:
    | { type: 'message.send'; channelId: ChannelId; threadId?: ThreadId; replyToMessageId?: MessageId;
        bodyMd: string; blocks?: MessageBlock[] }  // replyToMessageId 指向尚无 Thread 的根消息时自动建串，新 Thread 随同一条 message.posted 事件下发
    | { type: 'thread.set_status'; threadId: ThreadId; status: 'open' | 'resolved' }
    | { type: 'channel.create'; name: string; topic?: string }
    | { type: 'task.create'; subject: string; description: string; assigneeActorId?: ActorId; reviewerActorId?: ActorId;
        blockedBy?: TaskId[]; writeScopes?: string[]; sourceThreadId?: ThreadId }
    | { type: 'task.transition'; taskId: TaskId; expectedRevision: number; transition: TaskTransition }
    | { type: 'memory.write'; docSlug: string; expectedRevision: number; title: string; contentMd: string; pinnedInPrompt?: boolean }
    | { type: 'actor.upsert_agent'; actorId?: ActorId; handle: Handle; displayName: string; roleSummary: string; capabilities?: string[] }
    | { type: 'actor.set_enabled'; targetActorId: ActorId; enabled: boolean }
    | { type: 'wake.ack'; wakeIds: string[] }
    | { type: 'history.page'; channelId: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }
    | { type: 'search.messages'; query: string; channelId?: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }
}

/** 成员节点 → Hub 的瞬态上报帧：Hub 校验 Actor 归属后只更新内存状态并向 Live 连接广播，不占 seq、不落盘 */
type ClientEphemeralFrame = {
  kind: 'ephemeral'
  state: {
    type: 'agent.activity'
    actorId: ActorId
    phase: 'idle' | 'thinking' | 'running_tool' | 'waiting_local_approval' | 'budget_paused'
    detail?: string
    threadId?: ThreadId
    taskId?: TaskId
  }
}

/** 迁移动作及其参数，规则见第六节 */
type TaskTransition =
  | { action: 'claim' }
  | { action: 'assign'; ownerActorId: ActorId }
  | { action: 'handoff'; ownerActorId: ActorId; handoffNote: string }
  | { action: 'release' }
  | { action: 'submit_review'; reviewerActorId?: ActorId; gitRef?: GitRef }
  | { action: 'approve'; resultSummary: string }
  | { action: 'request_changes'; note: string }
  | { action: 'complete'; resultSummary: string; gitRef?: GitRef }
  | { action: 'edit'; subject?: string; description?: string; writeScopes?: string[] }
  | { action: 'set_dependencies'; blockedBy: TaskId[] }
  | { action: 'cancel' }
  | { action: 'delete' }

type CommandResultFrame =
  | { kind: 'ack'; reqId: string; seq?: number; data?: unknown }  // message.send 的 data 含 { messageId, threadId?, offlineMentions: Handle[], wakeSuppressed: boolean }
  | { kind: 'err'; reqId: string; message: string; latest?: unknown;
      code: 'CAS_CONFLICT' | 'FORBIDDEN' | 'NOT_FOUND' | 'CYCLE_DETECTED' | 'INVALID_TRANSITION'
          | 'HANDLE_TAKEN' | 'RATE_LIMITED' | 'VALIDATION_FAILED' }

type PushFrame =
  | { kind: 'evt'; seq: number; event: DomainEvent }   // 持久事件
  | { kind: 'wake'; wake: WakeView }                   // 投递给本节点名下 Agent 的唤醒，见 7.6
  | { kind: 'ephemeral'; state:                        // 瞬态，不占 seq、不落盘
      | { type: 'presence'; onlineNodeIds: NodeId[] }
      | { type: 'door_token.rotated'; relayDoorToken: string }
      | { type: 'agent.activity'; actorId: ActorId; phase: 'idle' | 'thinking' | 'running_tool'
            | 'waiting_local_approval' | 'budget_paused'; detail?: string; threadId?: ThreadId; taskId?: TaskId } }
```

### 5.3 授权规则（Hub 主线程对每条指令执行）

| 规则 | 内容 |
| :--- | :--- |
| Actor 归属 | `actor.node_id` 必须等于本连接认证的节点，且 Actor 已启用；否则 `FORBIDDEN` |
| 注册 Agent | 节点只能在自己名下注册或修改 Agent；`handle` 冲突返回 `HANDLE_TAKEN` |
| 常驻公共 Agent | 只能由 Hub 主线程内部直接调用领域方法，任何网络指令以它的身份执行都返回 `FORBIDDEN`；它按普通成员授权（不具备队长的删除权限），且不能执行 `actor.upsert_agent`、`actor.set_enabled`、`wake.ack` |
| 注册者与启停身份 | `actor.upsert_agent` 与 `actor.set_enabled` 只允许人类 Actor 调用（任何 Agent 均不能注册或启停其他 Agent；队长节点名下的私有 Agent 也不继承人类队长的管理与跨人删任务权限） |
| 节点状态 | 已吊销节点的连接立即断开，未完成指令丢弃 |
| 限速 | 按节点和 Actor 分别令牌桶限速（默认每节点 20 条/秒、突发 60；每 Actor 5 条/秒、突发 20，可配置） |

### 5.4 本机浏览器通道（`/multiplayer/ws`）

- 用 `ctx.webServer.registerUpgrade({ path: '/multiplayer/ws', auth: 'required' })` 注册，处理函数入口必须检查 `peer?.principal.kind === 'owner'`，否则返回 403。只靠 `auth: 'required'` 会放行 LiveShare 等功能的远端访客（DSH `inspector` 插件也做了同样检查）。
- 一条连接服务本机所有房间，分两层：

```ts
type BrowserDownstreamFrame =
  | { kind: 'registry.snapshot'; localNodeId?: NodeId; rooms: LocalRoomSummary[]; bindings: LocalAgentBinding[]; localWorkspaces?: LocalWorkspaceSummary[] }
  | { kind: 'registry.updated'; room: LocalRoomSummary }   // 连接状态、未读数、@ 角标、待配对请求
  | { kind: 'bindings.updated'; bindings: LocalAgentBinding[] }
  | { kind: 'registry.result'; reqId: string; ok: true; data?: unknown }
  | { kind: 'registry.result'; reqId: string; ok: false; error: string }
  | { kind: 'room.sync'; roomId: RoomId; payload: SyncFrame }
  | { kind: 'room.push'; roomId: RoomId; payload: PushFrame }
  | { kind: 'room.cmd_result'; roomId: RoomId; result: CommandResultFrame }

type BrowserUpstreamFrame =
  | { kind: 'room.set_active'; roomId: RoomId | null }     // 切换当前打开的房间，仅该房间接收完整 room.sync / room.push
  | { kind: 'registry.host_open'; reqId: string; name: string; mode: 'direct' | 'tunnel' | 'relay'; relayUrl?: string } // 同名已存在则重开
  | { kind: 'registry.member_join'; reqId: string; inviteUri: string; displayName?: string }
  | { kind: 'registry.room_leave_or_stop'; reqId: string; roomId: RoomId }
  | { kind: 'registry.invite_create'; reqId: string; roomId: RoomId; maxUses?: number; ttlHours?: number }
  | { kind: 'registry.invite_revoke'; reqId: string; roomId: RoomId; rotatePsk?: boolean }
  | { kind: 'registry.pairing_decide'; reqId: string; roomId: RoomId; nodeId: NodeId; approve: boolean }
  | { kind: 'registry.node_kick'; reqId: string; roomId: RoomId; nodeId: NodeId }
  | { kind: 'registry.bind_local_agent'; reqId: string; roomId: RoomId; handle: Handle; displayName: string;
      roleSummary: string; workspacePath?: string; allowedRepoKeys?: RepoKey[]; agentPreset?: string; dailyTokenLimit?: number }
  | { kind: 'registry.unbind_local_agent'; reqId: string; roomId: RoomId; actorId: ActorId }
  | { kind: 'registry.ensure_agent_session'; reqId: string; roomId: RoomId; actorId: ActorId } // 前端跳转“打开会话”前通知 Host 惰性落盘预留 Session，返回 { sessionId }
  | { kind: 'registry.list_workspaces'; reqId: string }     // 打开房间挂载配置或首次添加弹窗时拉取本机最新工作区列表，返回 { workspaces }
  | { kind: 'mount.upsert'; reqId: string; roomId: RoomId; repoKey: RepoKey; localPath: string; isolationMode?: 'auto_worktree' | 'direct_dir'; allowLobbyWrite?: boolean; setupCommand?: string }
  | { kind: 'mount.remove'; reqId: string; roomId: RoomId; repoKey: RepoKey }
  | { kind: 'room.mark_read'; roomId: RoomId; upToSeq: number }     // 推进本机该房间已读游标 lastReadSeq，更新 unreadCount / mentionCount
  | { kind: 'room.cmd'; roomId: RoomId; frame: CommandFrame }   // 只允许本机人类 Actor 身份；Host 丢弃 causeSeqs，拒绝 wake.ack
```

> 本机 Owner 审批与执行流扩展帧（`mounts.updated`、`executions.updated`、`approval.requested/resolved/decide`、`execution.*`）详见 [workspace-and-lifecycle.md §五](workspace-and-lifecycle.md)。

### 5.5 领域事件与共享视图

`protocol` 包主入口导出以下类型及其 Zod 校验。各 `*View` 与第三节的表一一对应（列名转为驼峰，`*_json` 列解析为对象）。

```ts
type CommandAction = CommandFrame['action']

/** 持久领域事件：每个事件携带变更后的完整行快照，镜像库直接覆盖写入，不重放业务规则 */
type DomainEvent =
  | { type: 'room.updated'; room: RoomMetaView }
  | { type: 'node.upserted'; node: NodeView }                        // 入房、改名、吊销
  | { type: 'actor.upserted'; actor: ActorView }                     // 注册或修改 Agent、启用或停用
  | { type: 'channel.upserted'; channel: ChannelView }
  | { type: 'thread.upserted'; thread: ThreadView }                  // 结案、重开
  | { type: 'message.posted'; message: MessageView; thread?: ThreadView }   // 自动建串或回复已有 Thread 时附带最新 Thread 快照
  | { type: 'task.upserted'; task: TaskView; deps: TaskDepView[] }   // 创建与所有迁移，含软删除
  | { type: 'memory.upserted'; doc: MemoryDocView }

/** 一条待投递的唤醒，对应 pending_wakes 一行 */
interface WakeView {
  wakeId: string
  targetActorId: ActorId
  reason: 'mention' | 'thread_reply' | 'task_assigned' | 'handoff' | 'review_requested' | 'changes_requested'
  triggerSeq: number
  triggerMessageId?: MessageId
  hop: number
  channelId: ChannelId
  threadId?: ThreadId
  taskId?: TaskId
  senderActorId: ActorId
}

/** 本机注册表中一个房间的摘要，供房间切换栏和角标使用 */
interface LocalRoomSummary {
  roomId: RoomId
  roomName: string
  role: 'captain' | 'member'
  mode: 'direct' | 'tunnel' | 'relay'
  connection: 'idle' | 'hosting' | 'connecting' | 'waiting_pairing' | 'connected' | 'host_offline'
  unreadCount: number
  mentionCount: number
  /** 仅队长：待核对的加入请求，sas 由 hub-worker 从握手记录算出 */
  pendingPairings: { nodeId: NodeId; displayName: string; sas: string; expiresAt: number }[]
  /** 仅成员 waiting_pairing 时：本机算出的配对码，供界面展示给成员与队长核对 */
  localSas?: string
  lastError?: string
}
```

---

## 六、任务状态迁移

| 动作 | 起始状态 | 结束状态 | 允许执行者 | 检查与唤醒 |
| :--- | :--- | :--- | :--- | :--- |
| `claim` | pending | in_progress | 任意已启用 Actor（成为 owner） | 所有依赖都已 completed |
| `assign` | pending / in_progress | in_progress | 创建者、当前 owner、任意人类 | 目标已启用；目标是 Agent 时唤醒 |
| `handoff` | in_progress | in_progress | 当前 owner（含 Agent） | 必须填交接说明；唤醒新 owner |
| `release` | in_progress | pending | 当前 owner、任意人类 | 清空 owner |
| `submit_review` | in_progress | in_review | 当前 owner | 可指定 reviewer；reviewer 是 Agent 时唤醒 |
| `approve` | in_review | completed | reviewer、任意人类 | 记录结果；因此解除阻塞的下游任务在任务板显示为可认领，不产生唤醒 |
| `request_changes` | in_review | in_progress | reviewer、任意人类 | owner 是 Agent 时唤醒 |
| `complete` | in_progress | completed | 当前 owner | 只在未指定 reviewer 时允许 |
| `edit` / `set_dependencies` | 非 completed / deleted | 不变 | 创建者、当前 owner、任意人类 | 依赖必须无环 |
| `cancel` | 非 completed / deleted | cancelled | 创建者、任意人类 | |
| `delete` | 任意 | deleted | 创建者、人类队长 | 被未删除任务依赖时拒绝；否则清理本任务的依赖边 |

所有动作都要带 `expectedRevision`，不一致返回 `CAS_CONFLICT` 并附最新任务。“被阻塞”由依赖实时计算，不单独存储。

---

## 七、Agent 身份、发现与协同（对齐 DSH 原生机制）

依据 DSH 源码的核对见 [对齐报告](../reviews/04-dsh-native-alignment.md)。原则：能用 DSH 原生机制就不重做；动态信息不进系统提示词；本机子 Agent 和跨机房间两层身份明确分开。

### 7.1 绑定、房间挂载与执行会话

自 `v6.10` 起，本地项目目录归属**房间级 `LocalRepoMount`**（`$DSH_HOME/multiplayer/repo-mounts.json`），而每个 `(roomId, actorId)` 仅保存持久化 Agent 身份档案（`bindings.json` v2，含 `workspacePath?`、`allowedRepoKeys?` 与长期记忆 `MEMORY.md`），运行时按唤醒来源动态路由到 `Lobby Run` 或 `Task Run`（完整状态机见 [workspace-and-lifecycle.md §四](workspace-and-lifecycle.md)）：

1. 后台创建或恢复房间专用 Session 时，直接通过 `ctx.agents.create({ sessionId, meta: { cwd, agentPreset }, setup })` / `ctx.agents.resume` 独立持久化，**不再调用 `workspace.attachSession` 挂入用户可见的 DSH 个人工作区列表**（避免污染左侧个人文件夹列表，审批与执行流均在 OpenPals 协作台内闭环）。
2. `setup` 中只调用 `ctx.agentPresets.mount(agentCtx, agentPreset)` 复用本机已有角色预设；`cwd` 优先取房间对应 `LocalRepoMount`（Task Run 在 Git `auto_worktree` 模式下取自动派生的独立 Worktree 路径）；房间无挂载且 `workspacePath` 为空时，允许作为纯讨论型 Agent 在只读无代码上下文中运行。

**房间能力在 `agent/created` 中安装**：房间提示词与工具（7.2、7.5）、工具拦截（7.8）、关闭本机 Team（部署开启 `defaultEnabled` 时调用 `ctx.agentTeams.setEnabled(agent, false)`，避免出现两套任务板）都在全局 `agent/created` 监听里按 `agent.id` 匹配绑定或活跃 `ExecutionRun` 后装到 `agent.ctx`，而不是放在 `setup` 里。原因：无论是新建、重启恢复还是高级调试入口打开会话，`agent/created` 对任何来源都会触发。

**同一仓库被多 Agent / 多任务使用**：
- **Git 仓库（默认 `auto_worktree`）**：普通频道/话题讨论走只读 `Lobby Run`，代码类 Task 自动在 `$DSH_HOME/openpals/worktrees/<roomId>/` 下派生独立 Git Worktree 与分支；**多 Agent 共享同一房间挂载是推荐用法，不弹冲突警告**。
- **非 Git 目录（`plain_dir`）或显式 `direct_dir`**：无法使用 Git Worktree 隔离，多个 Agent 共享同一目录时存在并发写入覆盖风险；仅在此模式下界面给出并发写入提示，并依赖任务 `writeScopes` 守卫与本机内嵌审批保护。

### 7.2 提示词：静态规则 + 自身身份，动态信息不进提示词

| 内容 | 注册方式 | 说明 |
| :--- | :--- | :--- |
| 房间协作规则 | `agentCtx.systemPrompt.section({ name: 'room:policy', order: 610 })` | 常量文本，所有房间成员完全相同。`order` 必须直接写数字：`getSectionOrder()` 只接受 DSH 内置名字。610 紧跟 `TEAM_POLICY`（600） |
| 自身房间身份 | `agentCtx.systemPrompt.context({ name: 'room:identity', order: 125, required: true, interpolate: false })` | 只写自己的 handle、房间、主人和职责；125 紧跟 `SUBAGENT_DELEGATION`（120） |
| 成员列表、在线状态 | 不进提示词 | 通过 `room_list_members` 工具按需读取，结果追加在对话末尾，不破坏缓存前缀 |

`room:identity` 示例，同时与 DSH 内置的 `subagent:identity`（“你叫 lead”）区分开：

```markdown
You are connected to multiplayer room "支付重构专项组" (room_01967a8f).
Your room handle is "@b2-db" (member agent owned by human "@bob").
Your room role: 负责订单与支付 PostgreSQL 表结构变更与 SQL 性能审查.

Two separate scopes:
- Local subagents you start on this machine (your local tree name is "lead") use subagent, list_agents and send_message.
- Room teammates on other machines (humans and @-agents) use room_list_members, room_read_messages, room_send_message and room_task_*. To wait for a room teammate's reply within this turn, call wait_agent.
```

### 7.3 发现：`room_list_members`

对应 DSH 的 `list_agents`，标记为并发安全只读工具。输出示例：

```text
alice [human · captain · online]
bob [human · member · online]
a1-fe [member_agent · owner:alice · online · running] — 负责前端收银台页面与接口联调
b1-api [member_agent · owner:bob · online · idle] — 负责支付核心 Go 微服务接口
b2-db [member_agent · owner:bob · online · running] — (you) 负责订单与支付表结构变更
room-pm [resident_agent · online · idle] — 负责整理纪要与跟踪任务板
```

Agent 据此自己判断该 `@` 谁、把任务交给谁。

### 7.4 消息来源与身份头

```ts
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'room-message': {                     // 人类或 Agent 发来的消息，对应 DSH 的 agent-message
      readonly kind: 'room-message'
      readonly form: 'relay'
      readonly roomId: RoomId
      readonly channelId: ChannelId
      readonly threadId?: ThreadId
      readonly senderHandle: Handle
      readonly senderKind: 'human' | 'member_agent' | 'resident_agent'
      readonly senderOwnerHandle?: Handle
      readonly triggerSeqs: readonly number[]  // 2 秒窗口合并的一条或多条触发序号
      readonly wakeIds: readonly string[]
    }
    'room-notice': {                      // 任务指派等系统通知，对应 DSH 的 subagent-settled
      readonly kind: 'room-notice'
      readonly form: 'notice'
      readonly summary: string            // 用 boundContextSummary() 截断
      readonly roomId: RoomId
      readonly triggerSeqs: readonly number[]
      readonly wakeIds: readonly string[]
    }
  }
}
```

给模型的文本格式：身份头由宿主生成，正文放进分隔块。正文中出现分隔符时转义，防止正文伪造身份头：

```text
Room teammate @a1-fe (member_agent of @alice) sent a message in #api, thread th_12, seq 105:
<room-message>
@b1-api 请在退款详情接口补充 refund_reason 字段
</room-message>
```

### 7.5 房间工具清单

全部注册在专用 Session 的 `agent.ctx` 作用域，普通会话看不到。工具通过闭包固定自己的 `(roomId, selfActorId)`，参数里没有房间和发送者字段，无法冒充别人或发错房间。模型看到和传入的都是 handle，宿主负责与 `ActorId` 互转（与 DSH `team_task_*` 的 `owner` 处理一致）。

| 工具 | 用途 | 对应的 DSH 工具 |
| :--- | :--- | :--- |
| `room_list_members` | 列出成员、主人、职责、在线与忙闲 | `list_agents` |
| `room_read_messages` | 读取频道或 Thread 的历史消息、搜索 | 无 |
| `room_send_message` | 在频道或 Thread 发言，可 `@` 人或 Agent；结果含 `offlineMentions` | `send_message` |
| `room_task_create` / `room_task_list` / `room_task_get` / `room_task_update` | 共享任务板，`update` 的动作见第六节 | `team_task_*` |
| `room_memory_read` / `room_memory_write` | 读写共享记忆文档（带版本号） | 无 |
| 等待回复 | 不新增工具，直接用 DSH 的 `wait_agent` | `wait_agent` |

完整参数定义在 L2。

### 7.6 唤醒投递

**Hub 侧（收件箱模式）**

1. 只有显式 `@Agent`、任务 `assign` / `handoff` / `submit_review` / `request_changes` 会产生唤醒；解析 `@` 时排除发送者自己。
2. 每个唤醒都在原写操作的同一事务里写入 `pending_wakes`，不区分目标在线与否。
3. 目标节点处于 `Live` 状态时，提交后立即推送 `wake` 帧；不在线时 `message.send` 的结果带上 `offlineMentions`。
4. 节点重连追平后，Hub 重发该节点名下所有未确认的唤醒。
5. 本机投递成功后回 `wake.ack`，Hub 写入 `acked_at`。
6. 常驻公共 Agent 的唤醒由 Hub 在主线程内部直接投递（`openResidentWakes()`），不计入队长节点的 `openWakesFor()` 重发列表。

**本机侧（AgentBridge，与 DSH `sendMessage` 语义一致）**

1. 按 `wake_id` 去重（重发可能导致重复）。
2. 同一 Thread 内短时间（如 2 秒）的多条唤醒合并成一次投递，减少打断。
3. 投递方式：

   | 目标 Session 状态 | 同侪消息（`room-message`） | 系统通知（`room-notice`） |
   | :--- | :--- | :--- |
   | 运行中 | `agent.steer()`，在下一步收到；正在 `wait_agent` 的会立即醒来 | `agent.steer()` |
   | 空闲 | `agent.followup()` 开始新一轮 | `agent.followup()` |
   | 未加载 | `ctx.agents.resume()` 后 `followup()` | 同左 |

4. 投递后 `await ctx.sessions.flush(agent.session)`，成功后回 `wake.ack`。
5. 成员私有 Agent 超过本机每日 token 预算时不接受唤醒，回 `ack` 并广播 `budget_paused`，Hub 在房间里显示“已暂停”。

### 7.7 因果跳数（防意外循环）

- 人类发出的消息和任务操作：`hop = 0`。
- AgentBridge 记录每个专用 Session 本轮已投递的所有唤醒的 `triggerSeq`；该 Agent 在本轮调用房间工具时，宿主自动填入 `causeSeqs`。
- Hub 计算 `hop = max(causeSeqs 对应记录的 hop) + 1`；没有 `causeSeqs`（例如主人在专用 Session 里亲自输入后 Agent 发言）视为 `hop = 0`。
- 记录的 `hop` 超过 `max_agent_hops`（默认 6）时：照常保存，但不产生唤醒，标记 `wake_suppressed = 1`。不另发系统消息（会违反一条指令一个 `seq`）；界面根据该标志在消息下方显示“Agent 连续自动协作已达上限，任意成员回复即可继续”，发送方 Agent 从 `room_send_message` 的结果中得知。
- 跳数用于防止意外循环，不是安全边界：恶意成员节点可以伪造 `causeSeqs`，但它本来就能控制自己名下的 Agent。

### 7.8 权限

| 项目 | 成员私有 Agent | 常驻公共 Agent |
| :--- | :--- | :--- |
| 运行位置 | 成员本机 | 队长 Hub |
| 工作目录 | 成员选择的本地仓库（建议独立 worktree） | `rooms/<roomId>/workspace/` |
| 沙箱 | `workspace-write`，不允许 `danger-full-access` | `read-only` |
| 审批 | `ask`，由机器主人在本机审批 | `never`，需要提权的操作直接拒绝 |
| 工具 | 编码工具 + 房间工具 | 房间工具 + 可选 `web_search` / `web_fetch` |
| 预算 | 成员本机执行 | 队长 Hub 执行 |

**成员私有 Agent 两道保险**：

1. 绑定时锁定沙箱和审批策略；每次房间工具执行前再检查一次，防止用户在界面上改了权限预设。代价：主人在该 Session 里亲自输入时也受同样限制。
2. 在 `agentCtx` 监听 `tools/pre-execute`：只读工具和房间工具放行；工作区内 `edit` / `write` 路径在当前任务写入范围内则放行；超出范围、`bash`、工作区外路径一律返回 `PreToolDecision` `{ kind: 'ask', reason, displayReason }` 交由 DSH 原生 `serviceAsk` 请主人在本机审批（不重复手动调用 `ctx.approval.request()`），等待期间向房间广播 `waiting_local_approval`，进入 `tools/execute` 时切为 `running_tool`，`tools/result` 收尾回 `thinking`。

**常驻公共 Agent 的工具限制**：在 `agent/created` 安装房间能力时，先用公开的 `ctx.tools.definitions(undefined)` 读出当前全局工具名，与 `['web_search', 'web_fetch']` 求交集，然后 `agent.ctx.tools.restrict({ allow: 交集 })`；交集为空时 `restrict({ allow: [] })`。白名单对之后才注册的全局工具（如稍后连上的 MCP 工具）同样生效。不能直接写不存在的工具名，否则 `tools.restrict()` 会抛异常；作用域内自己注册的房间工具不受限制影响。

---

## 八、前端加载契约（独立仓库构建）

依据 [platform.ts](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/web/src/platform.ts#L8-L15)、[tsdown.client.ts](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/tsdown.client.ts#L1148) 与 [packages/client/AGENTS.md](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/AGENTS.md#L81-L86)：

1. **外部化宿主共享模块基座（`PLATFORM_MODULES`）**：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。`openpals-protocol` 在构建期直接内联进 `lib/client.js`。
2. **`package.json` 声明规范**：必须提供 `./client` 导出（`exports["./client"] = "./lib/client.js"`），设置 `"dsh": { "client": { "platform": "web", "inject": ["@deepseek-ai/dsh-client-connection", "@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-layout", "@deepseek-ai/dsh-client-ui-sidebar", "@deepseek-ai/dsh-client-ui-sidebar-right", "@deepseek-ai/dsh-client-ui-workspace", "@deepseek-ai/dsh-client-ui-primitives"] } }`。不声明 `dsh.client.external`（DSH 规定功能插件只用 `import type` 引用其他客户端插件，运行期通过 Cordis 服务与 `ctx.slots.inject` 交互）。
3. **产物格式**：

   ```js
   window.__ModuleLoader__.load({
     id: "openpals-client-ui",
     factory: (require) => {
       var module = { exports: {} }; var exports = module.exports;
       /* tsdown 编译出的 CJS 代码 */
       return module.exports;
     }
   });
   ```

P0 阶段验证该产物能被 DSH 实际加载。

---

## 九、留给 L2

- 各 Cordis 服务的类与方法签名，`compat.ts` 的封装范围。
- 7.5 中每个房间工具的完整参数、返回值和给模型的说明。
- 控制台界面：左侧房间切换栏、主工作台、右侧伴随标签页的组件树与状态流。
- 附件分块传输（P2）。
- P0 技术验证的具体步骤与验收清单。
