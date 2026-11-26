# L1 二轮深度复核报告（含与 L0 一致性交叉核验）

本轮复核没有走形式，而是把 **L0 v2**、**L1 v2** 与本地 **`deepseek-harness` 真实源码 + Node v26 运行时** 放在一起做了逐行交叉推演。

**复核结论**：L1 v2 相比 v1 已经解决了大部分框架级硬伤，但经过二轮严苛推演，又抓出了 **4 处 L0↔L1 残余冲突（其中 1 处是致命逻辑自相矛盾）** 和 **6 处编码时必踩的深层实现缺陷（其中 3 处已通过源码/实测复现）**。所有修正均已同步合入 [l1_domain_and_protocol.md](../design/L1-domain-and-protocol.md)（v3）与 [top_level_architecture.md](../design/L0-architecture.md)（v2.2）。

---

## 一、 L0 ↔ L1 一致性冲突与跨层漏洞（4 处）

### 1. 【致命逻辑矛盾】轮换 PSK 会把所有老成员挡在盲中继门外
* **冲突现场**：
  * L1 v2 第 273 行承诺：*“踢人时可选一键轮换 PSK……**老成员靠身份重连，不受 PSK 轮换影响**”*；
  * 但 L1 v2 第 39 行和第 283 行又规定：`relayClientToken` 是从 `PSK` 派生的，且成员连盲中继第一步 `client_join` 必须校验 `SHA256(relayClientToken)`！
  * 更糟的是，成员本机的 `pins.json`（第 49 行）只存了队长公钥，连房间的连接地址和中继令牌都没存。
* **后果**：只要队长轮换一次 PSK，所有老成员因为手里没有新 PSK，在连盲中继的第一步就会被中继直接拒绝，根本走不到后面的 Ed25519 `resume` 握手！
* **修正方案（已合入 v3）**：
  * 将 **`pins.json` 升级为 `known_rooms.json`**（保存 `roomId`、连接端点、模式、固定的队长公钥，以及入房批准后由 Hub 下发的 **`relayDoorToken` 中继通行令牌**）；
  * 盲中继同时接纳 **「当前有效邀请 PSK 派生的临时准入令（供新人 `join`）」** 与 **「房间 `relayDoorToken`（供老成员 `resume`）」** 两把钥匙哈希；
  * 当队长踢人并需要彻底防洪泛时，Hub 先向所有在线 `active` 老成员推送新 `relayDoorToken` 再更新中继，从而真正兑现“轮换邀请 PSK 不影响老成员重连”。

### 2. 【L0 图文过期】L0 第五节时序图仍画着已被 L1 推翻的旧握手流程
* **不一致点**：L0 第 116–133 行的时序图仍然画着 `H->>M: 加密: 待队长确认配对码`、`H->>M: 成员凭证 + 房间全量快照`，且缺少队长 `hostSig` 签名验证，与 L1 v2 的“配对码本地独立计算不经网络发送 + 公钥固定身份 + `sync.hello` 分块快照”直接冲突。
* **修正方案**：已重写 L0 第五节时序图与说明，使两份文档的握手模型完全一致。

### 3. 【越权漏洞】本机 `/multiplayer/*` 路由只写了 `auth: 'required'`，漏验 `owner` 身份
* **源码证据**：核查 DSH 官方 [`inspector/src/host/plugin.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/experimental/inspector/src/host/plugin.ts#L134-L138) 发现，当宿主开启 `liveshare` 等分享功能时，远端访客也拥有能通过 `auth: 'required'` 的合法 `PeerScope`（其 `principal.kind === 'share-viewer'`）。如果 `/multiplayer/ws` 不额外检查 `peer?.principal.kind === 'owner'`，远端访客就能连上宿主的 `/multiplayer/ws` 操纵房间！
* **修正方案**：在 L0 与 L1 中明确规定 `/multiplayer/*` 处理器入口必须硬校验 `peer?.principal.kind === 'owner'`，否则直接返回 `403 Forbidden`。

### 4. 【文档尾注残留】L0 末尾第 193 行仍写着“L1 将细化……”未完结措辞
* **修正方案**：已更新为指向定稿版 L1 文档及下一步 L2 边界。

---

## 二、 L1 v2 自身深层技术缺陷（6 处）

### 1. 【实测崩溃】FTS5 `trigram` 搜 `@bob-api` 或 `task-1` 直接抛 SQL 语法错误
* **本机实测**：在 Node v26 `node:sqlite` 中执行 `WHERE messages_fts MATCH '@bob-api'` 直接抛出 **`fts5: syntax error near "@"`**；搜 `task-1` 则会把 `-` 当成 FTS5 布尔操作符报错。
* **修正方案**：明确所有 >=3 字符的 FTS5 查询必须将输入转义包裹为双引号字面短语（`'"' + q.replaceAll('"', '""') + '"'`，实测 `'"@bob-api"'` 精准命中不报错）；同时补齐 `AFTER DELETE` / `AFTER UPDATE` 触发器以防未来消息清理破坏外部内容索引。

### 2. 【源码核实必崩】常驻公共 Agent 调用 `tools.restrict()` 传未启用工具名会直接抛异常
* **源码证据**：核查 [`packages/core/tools/src/index.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/index.ts#L162-L185) 发现三条严格检查：
  1. 必须在 `agent.ctx` 作用域调用；
  2. 过滤列表不能包含保留名 `run_code`；
  3. **如果白名单里写了当前 Profile 未加载的工具（如 `web_search` 未配置时），`tools.restrict()` 会直接抛 `names unknown global tools` 异常导致 Agent 创建失败**！而本作用域自己注册的 `room_*` 工具本身就豁免于全局继承过滤。
* **修正方案**：常驻公共 Agent 在 `setup(agentCtx)` 中先读取 `ctx.tools.view(undefined)` 拿到当前真实存在的全局工具集，仅对实际存在的 `['web_search', 'web_fetch']` 取交集做 `allow`（若交集为空则 `deny` 全部全局继承工具），再在 `agentCtx` 注册 `room_*` 工具。

### 3. 【源码核实契约缺失】专用 Session 漏掉 `workspace.attachSession` 与 `ContextFormed` 字段
* **源码证据**：核查 [`packages/experimental/webhook/src/session.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/experimental/webhook/src/session.ts#L107-L139) 确认：
  1. 只创建 `Agent/Session` 而不调用 `workspace.attachSession(sessionId)`，该专用 Session **不会出现在 DSH 控制台左侧工作区列表里**，用户无法按 L1 7.3 承诺的那样点开查看过程；
  2. `MessageSourceMap['room']` 合并的 `ContextFormed` 要求消息源运行时必须提供 `form: 'notice'` 与 `summary` 字段，否则无法通过类型检查与日志校验。
* **修正方案**：已在 L1 v3 第 7.3 节补齐精确字段与 `workspaceRegistry` 挂载流程。

### 4. 【同步竞态】分块快照下发期间的新增实时事件会导致丢帧或乱序
* **问题推演**：Hub 分多块发送 `sync.baseline_chunk(atSeq)` 期间，若有其他成员产生 `seq = atSeq + 1` 的新事件，直接插队推送会让尚未收完基线的客户端状态错乱，不推则会丢帧。
* **修正方案**：在 L1 v3 明确每条连接的四态同步机（`authenticated -> sending_baseline -> catching_up -> live`）：只有在 `baseline_end(atSeq)` 发完、并循环补发完 `(atSeq, currentHeadSeq]` 之间的所有 `event_log`、送出 `sync.catchup_done` 的同一事件循环 tick 内，才将该连接加入 `live` 实时广播集合。

### 5. 【重试幂等缺口】只有 `messages` 表防重，`task.create` 等指令断网重试会造出重复数据
* **问题推演**：L1 v2 给所有 `CommandFrame` 设计了 `reqId`，但数据库里只在 `messages` 表建了唯一约束；如果网络抖动导致客户端重发 `task.create` 或 `channel.create`，会产生重复任务或报错。
* **修正方案**：在 SQLite Schema 中新增轻量幂等收据表 `command_receipts(node_id, req_id, seq, response_json, created_at, PRIMARY KEY (node_id, req_id))`，所有写事务入口统一查表幂等重放。

### 6. 【握手边界防护】Transcript 未绑定 `roomId`，且配对等待缺少挂起数与超时上限
* **修正方案**：握手摘要固定混入协议域标识与 `roomId`（`SHA256("dshm-hs-v1" || roomId || ...)`）防跨房反射；`hub-worker` 限制单房间同时最多 `5` 个待配对连接、队长确认超时 `180 秒`（等待期间允许 `ping/pong` 心跳通过）。

---

## 三、 二轮复核结论

修复以上 10 项后，**L0（v2.2）与 L1（v3）在拓扑、安全模型、密码学握手、SQLite 事务一致性以及 DSH 宿主源码契约上已达到 100% 闭合对齐，无已知阻断项，可以直接作为 L2（接口契约、工具 Schema、UI 组件树与 P0 实施计划）的输入基准。**
