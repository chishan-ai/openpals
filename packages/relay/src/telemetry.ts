import { createHmac, randomBytes } from 'node:crypto'

export const DEFAULT_MAX_TRACKED_HASHES_PER_DAY = 50_000
const MAX_RECENT_DAYS = 30
const MS_PER_DAY = 86_400_000

export interface RelayCurrentStats {
  readonly activeRooms: number
  readonly reservedRooms: number
  readonly totalPeers: number
  readonly totalConnections: number
}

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
  readonly current: RelayCurrentStats
  readonly totals: RelayTotals
  readonly today: RelayDailySummary
  readonly yesterday: RelayDailySummary | null
  /** Up to 30 most recent completed UTC day summaries (newest first), pure numbers only. */
  readonly recentDays: readonly RelayDailySummary[]
}

export interface RelayTelemetryOptions {
  readonly maxTrackedHashesPerDay?: number
  readonly now?: () => number
}

interface ActiveDayBucket {
  readonly date: string
  readonly salt: Buffer
  readonly allIpHashes: Set<string>
  readonly hostIpHashes: Set<string>
  readonly peerIpHashes: Set<string>
  readonly roomHashes: Set<string>
  hostBinds: number
  clientJoins: number
  binaryFramesRelayed: number
  binaryBytesRelayed: number
  peakActiveRooms: number
  peakTotalPeers: number
  capped: boolean
}

function utcDateString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function previousUtcDateString(ms: number): string {
  return utcDateString(ms - MS_PER_DAY)
}

function createDayBucket(date: string, initialActiveRooms: number, initialTotalPeers: number): ActiveDayBucket {
  return {
    date,
    salt: randomBytes(32),
    allIpHashes: new Set(),
    hostIpHashes: new Set(),
    peerIpHashes: new Set(),
    roomHashes: new Set(),
    hostBinds: 0,
    clientJoins: 0,
    binaryFramesRelayed: 0,
    binaryBytesRelayed: 0,
    peakActiveRooms: initialActiveRooms,
    peakTotalPeers: initialTotalPeers,
    capped: false,
  }
}

function freezeBucket(bucket: ActiveDayBucket): RelayDailySummary {
  return {
    date: bucket.date,
    uniqueIps: bucket.allIpHashes.size,
    uniqueHostIps: bucket.hostIpHashes.size,
    uniquePeerIps: bucket.peerIpHashes.size,
    uniqueRooms: bucket.roomHashes.size,
    hostBinds: bucket.hostBinds,
    clientJoins: bucket.clientJoins,
    binaryFramesRelayed: bucket.binaryFramesRelayed,
    binaryBytesRelayed: bucket.binaryBytesRelayed,
    peakActiveRooms: bucket.peakActiveRooms,
    peakTotalPeers: bucket.peakTotalPeers,
    capped: bucket.capped,
  }
}

/**
 * In-memory privacy-safe telemetry aggregator for `openpals-relay`:
 * - Zero disk persistence, zero plaintext IP / roomId retention.
 * - Uses an ephemeral per-UTC-day 256-bit random salt for HMAC-SHA256 deduplication;
 *   on UTC midnight rollover, the salt and hash sets are discarded and only numeric counts remain.
 * - Enforces a hard upper bound (`maxTrackedHashesPerDay`) per hash set to prevent OOM under abuse.
 */
export class RelayTelemetry {
  private readonly maxTrackedHashesPerDay: number
  private readonly now: () => number
  private readonly startedAtMs: number

  private wsUpgrades = 0
  private hostBinds = 0
  private clientJoins = 0
  private authFailures = 0
  private rateLimited = 0
  private binaryFramesRelayed = 0
  private binaryBytesRelayed = 0

  private day: ActiveDayBucket
  private readonly recentDays: RelayDailySummary[] = []

  constructor(opts: RelayTelemetryOptions = {}) {
    this.maxTrackedHashesPerDay = opts.maxTrackedHashesPerDay ?? DEFAULT_MAX_TRACKED_HASHES_PER_DAY
    this.now = opts.now ?? Date.now
    this.startedAtMs = this.now()
    this.day = createDayBucket(utcDateString(this.startedAtMs), 0, 0)
  }

  recordWsUpgrade(): void {
    this.wsUpgrades++
  }

  recordAuthFailure(): void {
    this.authFailures++
  }

  recordRateLimited(): void {
    this.rateLimited++
  }

  recordHostBind(clientIp: string, roomId: string, current: RelayCurrentStats): void {
    this.rolloverIfNeeded(current)
    this.hostBinds++
    this.day.hostBinds++
    this.updatePeaks(current)
    this.addDailyHash(this.day.allIpHashes, 'ip', clientIp)
    this.addDailyHash(this.day.hostIpHashes, 'ip', clientIp)
    this.addDailyHash(this.day.roomHashes, 'room', roomId)
  }

  recordClientJoin(clientIp: string, roomId: string, current: RelayCurrentStats): void {
    this.rolloverIfNeeded(current)
    this.clientJoins++
    this.day.clientJoins++
    this.updatePeaks(current)
    this.addDailyHash(this.day.allIpHashes, 'ip', clientIp)
    this.addDailyHash(this.day.peerIpHashes, 'ip', clientIp)
    this.addDailyHash(this.day.roomHashes, 'room', roomId)
  }

  recordBinaryRelayed(byteLength: number, current: RelayCurrentStats): void {
    this.rolloverIfNeeded(current)
    this.binaryFramesRelayed++
    this.binaryBytesRelayed += byteLength
    this.day.binaryFramesRelayed++
    this.day.binaryBytesRelayed += byteLength
  }

  rolloverIfNeeded(current: RelayCurrentStats, nowMs = this.now()): void {
    const currentDate = utcDateString(nowMs)
    if (currentDate === this.day.date) {
      this.updatePeaks(current)
      return
    }
    const frozen = freezeBucket(this.day)
    this.recentDays.unshift(frozen)
    if (this.recentDays.length > MAX_RECENT_DAYS) {
      this.recentDays.length = MAX_RECENT_DAYS
    }
    this.day = createDayBucket(currentDate, current.activeRooms, current.totalPeers)
  }

  snapshot(current: RelayCurrentStats): RelayTelemetrySnapshot {
    const nowMs = this.now()
    this.rolloverIfNeeded(current, nowMs)
    const prevDate = previousUtcDateString(nowMs)
    const latestCompleted = this.recentDays[0]
    const yesterday = latestCompleted && latestCompleted.date === prevDate ? latestCompleted : null

    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((nowMs - this.startedAtMs) / 1000)),
      current,
      totals: {
        wsUpgrades: this.wsUpgrades,
        hostBinds: this.hostBinds,
        clientJoins: this.clientJoins,
        authFailures: this.authFailures,
        rateLimited: this.rateLimited,
        binaryFramesRelayed: this.binaryFramesRelayed,
        binaryBytesRelayed: this.binaryBytesRelayed,
      },
      today: freezeBucket(this.day),
      yesterday,
      recentDays: [...this.recentDays],
    }
  }

  renderPrometheus(current: RelayCurrentStats): string {
    const snap = this.snapshot(current)
    const lines: string[] = []
    const metric = (name: string, type: 'gauge' | 'counter', help: string, value: number): void => {
      lines.push(`# HELP ${name} ${help}`)
      lines.push(`# TYPE ${name} ${type}`)
      lines.push(`${name} ${value}`)
    }

    metric('openpals_relay_uptime_seconds', 'gauge', 'Relay process uptime in seconds.', snap.uptimeSeconds)
    metric('openpals_relay_active_rooms', 'gauge', 'Currently active rooms with an online host.', snap.current.activeRooms)
    metric('openpals_relay_reserved_rooms', 'gauge', 'Total rooms currently reserved in memory.', snap.current.reservedRooms)
    metric('openpals_relay_active_peers', 'gauge', 'Currently connected authenticated peer sockets.', snap.current.totalPeers)
    metric('openpals_relay_active_connections', 'gauge', 'Total active WebSocket connections.', snap.current.totalConnections)

    metric('openpals_relay_ws_upgrades_total', 'counter', 'Total accepted WebSocket upgrades since startup.', snap.totals.wsUpgrades)
    metric('openpals_relay_host_binds_total', 'counter', 'Total authenticated host_bind events since startup.', snap.totals.hostBinds)
    metric('openpals_relay_client_joins_total', 'counter', 'Total authenticated client_join events since startup.', snap.totals.clientJoins)
    metric('openpals_relay_auth_failures_total', 'counter', 'Total failed or timed-out authentications since startup.', snap.totals.authFailures)
    metric('openpals_relay_rate_limited_total', 'counter', 'Total connections or frames rejected by rate limits since startup.', snap.totals.rateLimited)
    metric('openpals_relay_binary_frames_total', 'counter', 'Total encrypted binary frames relayed since startup.', snap.totals.binaryFramesRelayed)
    metric('openpals_relay_binary_bytes_total', 'counter', 'Total encrypted binary bytes relayed since startup.', snap.totals.binaryBytesRelayed)

    metric('openpals_relay_today_unique_ips', 'gauge', 'Distinct authenticated client IPs seen today (UTC, daily-salted HMAC).', snap.today.uniqueIps)
    metric('openpals_relay_today_unique_host_ips', 'gauge', 'Distinct authenticated host IPs seen today (UTC).', snap.today.uniqueHostIps)
    metric('openpals_relay_today_unique_peer_ips', 'gauge', 'Distinct authenticated peer IPs seen today (UTC).', snap.today.uniquePeerIps)
    metric('openpals_relay_today_unique_rooms', 'gauge', 'Distinct rooms active today (UTC).', snap.today.uniqueRooms)
    metric('openpals_relay_today_host_binds', 'gauge', 'Authenticated host_bind count today (UTC).', snap.today.hostBinds)
    metric('openpals_relay_today_client_joins', 'gauge', 'Authenticated client_join count today (UTC).', snap.today.clientJoins)
    metric('openpals_relay_today_binary_frames', 'gauge', 'Encrypted binary frames relayed today (UTC).', snap.today.binaryFramesRelayed)
    metric('openpals_relay_today_binary_bytes', 'gauge', 'Encrypted binary bytes relayed today (UTC).', snap.today.binaryBytesRelayed)
    metric('openpals_relay_today_peak_active_rooms', 'gauge', 'Peak concurrent active rooms today (UTC).', snap.today.peakActiveRooms)
    metric('openpals_relay_today_peak_peers', 'gauge', 'Peak concurrent active peers today (UTC).', snap.today.peakTotalPeers)
    metric('openpals_relay_today_capped', 'gauge', 'Whether today deduplication sets hit the memory safety cap (1=yes, 0=no).', snap.today.capped ? 1 : 0)

    if (snap.yesterday) {
      metric('openpals_relay_yesterday_unique_ips', 'gauge', 'Distinct authenticated client IPs seen yesterday (UTC).', snap.yesterday.uniqueIps)
      metric('openpals_relay_yesterday_unique_rooms', 'gauge', 'Distinct rooms active yesterday (UTC).', snap.yesterday.uniqueRooms)
      metric('openpals_relay_yesterday_binary_bytes', 'gauge', 'Encrypted binary bytes relayed yesterday (UTC).', snap.yesterday.binaryBytesRelayed)
      metric('openpals_relay_yesterday_peak_active_rooms', 'gauge', 'Peak concurrent active rooms yesterday (UTC).', snap.yesterday.peakActiveRooms)
      metric('openpals_relay_yesterday_peak_peers', 'gauge', 'Peak concurrent active peers yesterday (UTC).', snap.yesterday.peakTotalPeers)
    }

    return `${lines.join('\n')}\n`
  }

  private updatePeaks(current: RelayCurrentStats): void {
    if (current.activeRooms > this.day.peakActiveRooms) {
      this.day.peakActiveRooms = current.activeRooms
    }
    if (current.totalPeers > this.day.peakTotalPeers) {
      this.day.peakTotalPeers = current.totalPeers
    }
  }

  private addDailyHash(set: Set<string>, domain: 'ip' | 'room', value: string): void {
    const hash = createHmac('sha256', this.day.salt)
      .update(`${domain}:${value}`)
      .digest('hex')
      .slice(0, 32)
    if (set.has(hash)) return
    if (set.size >= this.maxTrackedHashesPerDay) {
      this.day.capped = true
      return
    }
    set.add(hash)
  }
}
