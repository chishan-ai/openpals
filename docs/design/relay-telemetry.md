# `openpals-relay` 隐私友好聚合统计设计（v1.0）

> [!NOTE]
> **关联文档**：
> - [L0 架构设计](L0-architecture.md)（`openpals-relay` 无状态盲中继定位）
> - [L1 领域与协议设计](L1-domain-and-protocol.md)（§4.3 中继协议与隐私边界）
> - [L2 接口设计](L2-interfaces.md)（§1.1 包清单与 `openpals-relay` 公开接口契约）
> - [`openpals-relay` 部署指南](../../packages/relay/deploy/README.md)（生产 Docker Compose、Caddy 配置与运维采集方式）

---

## 一、背景与目标

### 1.1 背景
`openpals-relay`（官方托管实例 `wss://relay.openpals.dev`）是 OpenPals 默认的跨网 E2EE 盲密文中继服务。此前仅暴露 `GET /healthz` 返回瞬时在线房间数与在线成员数（`activeRooms` / `totalPeers`），运维侧无法了解：
- 每日实际有多少活跃用户与活跃房间在使用云端中继（近似 DAU / 日活房间数）；
- 每日峰值并发房间数与并发成员连接数；
- 转发密文帧数与总字节数（用于评估带宽成本与容量规划）；
- 认证失败与限流拒绝频次（用于安全观测）。

### 1.2 设计目标与非目标
- **目标**：
  1. **不改协议、不改客户端**：完全在 `packages/relay` 内完成，保持现有 WS 握手与帧格式 100% 兼容。
  2. **坚守零落盘与 E2EE 盲性**：容器继续保持 `read_only: true`，不写任何文件，不打印任何明文 IP、房间号、令牌或密文内容。
  3. **隐私友好的日级去重**：仅在内存中用**每日随机轮换盐（ephemeral daily salt）**对已认证连接的来源 IP 与房间号做 HMAC-SHA256 截断摘要去重，跨 UTC 自然日立即丢弃盐与哈希集合，仅保留纯数字日报，做到不可逆、不可跨天关联个人。
  4. **最小暴露面（内网默认 / Token 鉴权）**：`/stats`（JSON）与 `/metrics`（Prometheus）默认仅对直连内网/本机回环（无代理转发头）放行，公网经 Caddy 访问默认拒绝；同时支持配置 `RELAY_STATS_TOKEN` 以 `Bearer` 鉴权远程抓取。
  5. **严格内存上界**：适配生产容器 `mem_limit: 256m`，防止异常流量耗尽内存。
- **非目标**：
  - 不追求跨 NAT 精准设备级 MAU/留存（该类需求需客户端上报匿名标识，不在本方案范围内）。
  - 不在 `openpals-relay` 进程内引入数据库或磁盘持久化（历史长期归档由宿主机 Prometheus / 定时脚本拉取）。

---

## 二、核心方案

### 2.1 隐私去重模型（Daily-Salted Ephemeral HMAC）

1. **UTC 日历桶**：按 UTC 日期字符串 `YYYY-MM-DD` 切分日桶。
2. **每日随机盐**：每个 UTC 自然日在内存中调用 `crypto.randomBytes(32)` 生成独立 `dailySalt`，永不导出、永不落盘、永不打日志。
3. **仅记录认证通过的流量**：
   - 只有在 `host_bind` 或 `client_join` **认证成功**后，才将该连接的客户端 IP（经 `resolveClientIp(req)` 解析，兼容 `trustProxy`）与 `roomId` 计入当日去重集合。
   - 未通过认证的扫描器、探测包、无效令牌连接**不会**进入去重集合（仅累加 `authFailures` / `rateLimited` 计数器），既防数据污染又防扫描器打爆内存。
4. **不可逆摘要**：
   - `hash = createHmac('sha256', dailySalt).update(domain + ':' + value).digest('hex').slice(0, 32)`（128-bit 截断，`domain` 区分 `'ip'` 与 `'room'`）。
   - 当日内存仅存 3 个 `Set<string>`：`hostIpHashes`、`peerIpHashes`、`roomHashes`（总独立 IP 数可由 `allIpHashes` 维护，确保 `uniqueIps = |hostIps ∪ peerIps|`）。
5. **跨天轮换与历史冻结**：
   - 任何写入、心跳或查询统计触发时钟跨过 UTC 00:00 时，执行 `rolloverIfNeeded(nowMs)`：
     1. 将前一个日桶冻结为纯数字 `RelayDailySummary`（仅含 `date` 与整数指标，**彻底丢弃 `dailySalt` 与所有 `Set`**）；
     2. 写入 `recentDays`（环形/截断保留最近最多 **30 个有活动或已完成日桶**，按日期倒序）；
     3. 若冻结桶的日期恰好为当前 UTC 日期的前一天，则暴露为 `yesterday`；否则 `yesterday` 为 `null`（例如跨越多天无任何流量后）；
     4. 生成全新 `dailySalt` 与空 `Set` 开始新的一天，并以当前实时 `activeRooms` / `totalPeers` 初始化当日峰值（`peakActiveRooms` / `peakTotalPeers`），避免长连接跨零点时峰值归零失真。
6. **硬内存上限防 OOM**：
   - 每个当日去重 `Set` 设有硬上限 `maxTrackedHashesPerDay`（默认 `50_000`，可通过 `BlindRelayOptions.maxTrackedHashesPerDay` 配置）。
   - 达到上限后不再向对应 `Set` 插入新哈希，并将当日 `capped` 置为 `true`。即使全部集合满载，总内存占用也控制在 ~15 MiB 以内，远低于 `256 MiB` 容器上限。

---

## 三、数据结构与接口契约

### 3.1 TypeScript 类型（`openpals-relay` 导出）

```ts
export interface RelayDailySummary {
  /** UTC calendar date (`YYYY-MM-DD`). */
  readonly date: string
  /** Distinct authenticated client IPs (hosts ∪ peers) seen on this UTC day (approximate DAU). */
  readonly uniqueIps: number
  /** Distinct authenticated host IPs seen on this UTC day. */
  readonly uniqueHostIps: number
  /** Distinct authenticated peer IPs seen on this UTC day. */
  readonly uniquePeerIps: number
  /** Distinct room IDs with at least one authenticated host_bind or client_join on this UTC day. */
  readonly uniqueRooms: number
  readonly hostBinds: number
  readonly clientJoins: number
  readonly binaryFramesRelayed: number
  readonly binaryBytesRelayed: number
  readonly peakActiveRooms: number
  readonly peakTotalPeers: number
  /** True if any per-day hash set reached `maxTrackedHashesPerDay` and stopped inserting new entries. */
  readonly capped: boolean
}

export interface RelayTotals {
  readonly wsUpgrades: number
  readonly hostBinds: number
  readonly clientJoins: number
  readonly authFailures: number
  readonly rateLimited: number
  readonly binaryFramesRelayed: number
  readonly binaryBytesRelayed: number
}

export interface RelayTelemetrySnapshot {
  readonly startedAt: string
  readonly uptimeSeconds: number
  readonly current: RelayStats & {
    readonly totalConnections: number
  }
  readonly totals: RelayTotals
  readonly today: RelayDailySummary
  readonly yesterday: RelayDailySummary | null
  /** Up to 30 most recent completed UTC day summaries (newest first), pure numbers only. */
  readonly recentDays: readonly RelayDailySummary[]
}
```

### 3.2 新增配置项与 CLI 参数

- `BlindRelayOptions` 新增可选字段：
  - `statsToken?: string`：可选 Bearer Token，用于授权远程访问 `/stats` 与 `/metrics`（通过 `timingSafeEqual` 校验；严禁输出到任何日志）。
  - `maxTrackedHashesPerDay?: number`：每日去重集合上限（默认 `50_000`）。
  - `now?: () => number`：时钟函数（默认 `Date.now`，便于测试跨天轮换）。
- `BlindRelayServer` 新增方法：
  - `telemetry(): RelayTelemetrySnapshot`：返回完整隐私友好聚合快照（内部自动触发 `rolloverIfNeeded`）。
  - `renderPrometheusMetrics(): string`：渲染标准 Prometheus 0.0.4 文本格式指标。
- CLI / 环境变量（`packages/relay/bin/relay.js`）：
  - `--stats-token <token>` / `RELAY_STATS_TOKEN`（可选）。启动日志仅输出 `statsToken=configured|none`，绝不打印明文。

### 3.3 HTTP 端点与访问控制

| 端点 | 方法 | 响应格式 | 访问控制 |
| :--- | :--- | :--- | :--- |
| `/healthz` | `GET` | `application/json` | 公开（保持向后兼容：`{ ok, activeRooms, totalPeers }`） |
| `/stats` | `GET` | `application/json; charset=utf-8` | 受控：见下方规则 |
| `/metrics` | `GET` | `text/plain; version=0.0.4; charset=utf-8` | 受控：见下方规则 |

**访问控制规则（双保险）**：
1. **中继应用层校验**（支持带 query string 的路径标准化解析，仅接受 `GET`）：
   - 若请求携带 `Authorization` 头：
     - 仅当服务端已配置非空 `statsToken`，且请求头为 `Bearer <token>` 且 SHA-256 摘要经 `timingSafeEqual` 匹配时放行；
     - 否则返回 `401 Unauthorized`（`WWW-Authenticate: Bearer`）。
   - 若请求未携带 `Authorization` 头：
     - 仅当**直连私有/回环网络且无代理转发头**时放行：即 `req.socket.remoteAddress` 属于本机回环或 RFC1918/ULA 私有网段（适配宿主机 `curl 127.0.0.1:8788/stats` 经 Docker bridge NAT 访问，以及同 Docker 网络的 Prometheus 直接抓 `openpals-relay:8788/metrics`），**且**请求头中不存在 `x-forwarded-for`、`x-real-ip`、`forwarded`。
     - 否则：若配置了 `statsToken` 返回 `401 Unauthorized`，未配置返回 `403 Forbidden`。
2. **边缘反代层拦截（Caddy）**：
   - `packages/relay/deploy/Caddyfile.snippet` 默认对 `/stats` 与 `/metrics` 返回 `404`，确保公网域名 `https://relay.openpals.dev/stats` 与 `/metrics` 不可探测；若运维确需通过公网带 `RELAY_STATS_TOKEN` 远程抓取，可在 Caddyfile 中按注释移除该拦截块。

### 3.4 Prometheus 指标清单（`GET /metrics`）

- `openpals_relay_uptime_seconds` (gauge)
- `openpals_relay_active_rooms` (gauge)
- `openpals_relay_reserved_rooms` (gauge)
- `openpals_relay_active_peers` (gauge)
- `openpals_relay_active_connections` (gauge)
- `openpals_relay_ws_upgrades_total` (counter)
- `openpals_relay_host_binds_total` (counter)
- `openpals_relay_client_joins_total` (counter)
- `openpals_relay_auth_failures_total` (counter)
- `openpals_relay_rate_limited_total` (counter)
- `openpals_relay_binary_frames_total` (counter)
- `openpals_relay_binary_bytes_total` (counter)
- `openpals_relay_today_unique_ips` (gauge)
- `openpals_relay_today_unique_host_ips` (gauge)
- `openpals_relay_today_unique_peer_ips` (gauge)
- `openpals_relay_today_unique_rooms` (gauge)
- `openpals_relay_today_host_binds` (gauge)
- `openpals_relay_today_client_joins` (gauge)
- `openpals_relay_today_binary_frames` (gauge)
- `openpals_relay_today_binary_bytes` (gauge)
- `openpals_relay_today_peak_active_rooms` (gauge)
- `openpals_relay_today_peak_peers` (gauge)
- `openpals_relay_today_capped` (gauge, `0` or `1`)
- 若 `yesterday !== null`，同步导出 `openpals_relay_yesterday_unique_ips`、`openpals_relay_yesterday_unique_rooms`、`openpals_relay_yesterday_binary_bytes`、`openpals_relay_yesterday_peak_active_rooms`、`openpals_relay_yesterday_peak_peers`。

---

## 四、边界情况与安全考量

1. **长连接跨零点峰值**：若房间在 UTC 23:59 已在线且持续到次日 00:05，新日桶初始化时会采样当前 `activeRooms` 与 `totalPeers` 作为初始峰值，避免次日峰值为 0。
2. **`trustProxy` 与客户端 IP 归因**：WS 升级阶段通过 `resolveClientIp(req)` 提取真实客户端 IP 并绑定到该连接生命周期内，仅在认证通过时用于计算当日 HMAC 摘要；若未经代理，直接使用 `remoteAddress`。
3. **重连去重**：同一 IP 反复重连或同一房间多次 `host_bind` / `client_join`，`uniqueIps` / `uniqueRooms` 仍只计 1 次，但 `hostBinds` / `clientJoins` 计数会递增，便于同时观察“真实独立用户规模”与“连接抖动/重连频率”。
4. **认证失败与异常断连**：`UNAUTHORIZED`、`HOST_TOKEN_MISMATCH` 与认证超时均计入 `authFailures`；IP 级 `429` 升级限流与 socket 级 `RATE_LIMITED` 均计入 `rateLimited`，均不污染 `uniqueIps` / `uniqueRooms`。
5. **响应头防缓存**：`/stats`、`/metrics`、`/healthz` 返回 `Cache-Control: no-store`。
6. **不泄露凭据**：`RELAY_STATS_TOKEN` 使用常量时间比对，CLI 启动输出和错误信息绝不回显 token 值。

---

## 五、测试与验证计划

1. **新增单元测试（`tests/relay-telemetry.spec.ts`）**：
   - 实时指标与累计计数：`wsUpgrades`、`hostBinds`、`clientJoins`、`binaryFramesRelayed`、`binaryBytesRelayed`、峰值 `peakActiveRooms` / `peakTotalPeers`。
   - 隐私去重与多 IP 代理场景：`trustProxy: true` 下经 `X-Forwarded-For` 模拟多用户（同 IP 重连去重、host 与 peer 同 IP 合并去重、不同房间去重）；验证快照 JSON 与 Prometheus 输出中不含任何明文 IP 或明文 `roomId`。
   - 未认证流量隔离：错误 token、认证超时、IP 限流计入 `authFailures` / `rateLimited`，不污染 `uniqueIps` / `uniqueRooms`。
   - 跨 UTC 零点轮换：通过注入 `now` 模拟 Day 1 → Day 2 → Day 4（跳过空日），验证 `yesterday`、`recentDays`（最多 30 天）、新日桶独立盐重新计数、长连接跨零点峰值继承。
   - 容量上限防 OOM：将 `maxTrackedHashesPerDay` 设为较小值（如 `2`），验证超限后 `capped: true` 且集合不再增长。
   - 访问控制安全边界：
     - 直连本机回环可访问 `/stats` 与 `/metrics`；
     - 带 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 的反代请求无 token 时被拒绝（未配 token 返 `403`，配 token 返 `401`）；
     - 错误 Bearer Token 返 `401`，正确 Bearer Token 即使经反代也放行 `200`；
     - `/healthz` 保持公开 `200` 且仅返回原三字段。
   - CLI 参数与环境变量解析：`parseRelayCliArgs` 对 `--stats-token` 与 `RELAY_STATS_TOKEN` 的解析。
2. **全仓回归验证**：
   - `pnpm run build`
   - `pnpm run typecheck`
   - `pnpm test`（含现有 `tests/blind-relay.spec.ts` 验证 E2EE 盲性与完整中继协作流程不受影响）
