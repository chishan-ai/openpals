import type { ActorId, NodeId } from '@dsh-multiplayer/protocol'

export interface RateLimitConfig {
  /** Allowed commands per second per Node (default 20, L1 v6.3 §5.3). */
  readonly nodePerSec?: number
  /** Max burst tokens per Node (default 60, L1 v6.3 §5.3). */
  readonly nodeBurst?: number
  /** Allowed commands per second per Actor (default 5, L1 v6.3 §5.3). */
  readonly actorPerSec?: number
  /** Max burst tokens per Actor (default 20, L1 v6.3 §5.3). */
  readonly actorBurst?: number
}

interface BucketState {
  tokens: number
  lastRefillMs: number
}

class KeyedTokenBucket {
  private readonly buckets = new Map<string, BucketState>()

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
  ) {}

  canConsume(key: string, nowMs: number, cost = 1): boolean {
    const existing = this.buckets.get(key)
    if (existing === undefined) {
      return this.burst >= cost
    }
    const elapsedSec = Math.max(0, (nowMs - existing.lastRefillMs) / 1000)
    const available = Math.min(this.burst, existing.tokens + elapsedSec * this.ratePerSec)
    return available >= cost
  }

  consume(key: string, nowMs: number, cost = 1): void {
    const existing = this.buckets.get(key)
    if (existing === undefined) {
      this.buckets.set(key, {
        tokens: Math.max(0, this.burst - cost),
        lastRefillMs: nowMs,
      })
      return
    }
    const elapsedSec = Math.max(0, (nowMs - existing.lastRefillMs) / 1000)
    const available = Math.min(this.burst, existing.tokens + elapsedSec * this.ratePerSec)
    existing.tokens = Math.max(0, available - cost)
    existing.lastRefillMs = nowMs
  }
}

/**
 * Dual-tier token-bucket rate limiter checking BOTH Node (`20/s, burst 60`) and Actor (`5/s, burst 20`)
 * atomically so a rejection on Actor does not burn a token on Node (L1 v6.3 §5.3).
 */
export class HubRateLimiter {
  private readonly nodeLimiter: KeyedTokenBucket
  private readonly actorLimiter: KeyedTokenBucket

  constructor(config: RateLimitConfig = {}) {
    this.nodeLimiter = new KeyedTokenBucket(config.nodePerSec ?? 20, config.nodeBurst ?? 60)
    this.actorLimiter = new KeyedTokenBucket(config.actorPerSec ?? 5, config.actorBurst ?? 20)
  }

  tryAcquire(nodeId: NodeId, actorId: ActorId, nowMs: number): boolean {
    if (!this.nodeLimiter.canConsume(nodeId, nowMs) || !this.actorLimiter.canConsume(actorId, nowMs)) {
      return false
    }
    this.nodeLimiter.consume(nodeId, nowMs)
    this.actorLimiter.consume(actorId, nowMs)
    return true
  }
}
