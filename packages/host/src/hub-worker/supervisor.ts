import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { Worker } from 'node:worker_threads'
import type { AuthDecision, HubToPeerFrame, RoomId } from 'openpals-protocol'
import type { HostedRoomSecurity } from 'openpals-protocol/node'
import type { HubWorkerInitData, MainToWorker, WorkerToMain } from './worker-entry.js'

/**
 * Resolve a safe non-wildcard listen host (`development-plan.md` M3):
 * Picks the first non-internal IPv4 LAN interface, or falls back to `'127.0.0.1'`.
 * Never binds `'0.0.0.0'` or `'::'` by default!
 */
export function resolveDefaultListenHost(): string {
  const nets = networkInterfaces()
  for (const [ifName, entries] of Object.entries(nets)) {
    // Skip virtual TUN/VPN interfaces (e.g. Surge/Clash Fake-IP 198.18.0.0/15 on utun*)
    if (/^(utun|tun|tap)\d*/i.test(ifName)) continue
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address !== '0.0.0.0') {
        if (info.address.startsWith('198.18.') || info.address.startsWith('198.19.')) continue
        return info.address
      }
    }
  }
  return '127.0.0.1'
}

export interface HubWorkerSupervisorOptions extends HubWorkerInitData {
  readonly allowWildcardBind?: boolean
  readonly workerScriptUrl?: URL
}

export interface RoomWorkerHandler {
  onAuth(msg: Extract<WorkerToMain, { t: 'auth' }>): void
  onFrame(msg: Extract<WorkerToMain, { t: 'frame' }>): void
  onClosed(msg: Extract<WorkerToMain, { t: 'closed' }>): void
}

function defaultWorkerScriptUrl(): URL {
  const siblingBuilt = new URL('./hub-worker.js', import.meta.url)
  if (existsSync(siblingBuilt)) return siblingBuilt
  const parentBuilt = new URL('../hub-worker.js', import.meta.url)
  if (existsSync(parentBuilt)) return parentBuilt
  const rootLibBuilt = new URL('../../lib/hub-worker.js', import.meta.url)
  return rootLibBuilt
}

/**
 * Process-wide supervisor managing the single `hub-worker` instance shared across all hosted rooms (L2 §2.4).
 */
export class HubWorkerSupervisor {
  private worker: Worker | undefined
  private readonly rooms = new Map<RoomId, { security: HostedRoomSecurity; handler: RoomWorkerHandler }>()
  private readonly relayBoundRooms = new Set<RoomId>()
  private readonly relayBoundWaiters = new Map<RoomId, Set<() => void>>()
  private listenAddress: { host: string; port: number } | undefined
  private listenPromise: Promise<{ host: string; port: number }> | undefined
  private workerReady = false
  private closed = false

  constructor(private readonly opts: HubWorkerSupervisorOptions = {}) {}

  get address(): { host: string; port: number } | undefined {
    return this.listenAddress
  }

  get authority(): string {
    if (!this.listenAddress) {
      throw new Error('HubWorkerSupervisor inbound listener is not started yet')
    }
    const { host, port } = this.listenAddress
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
  }

  async start(): Promise<{ host: string; port: number } | undefined> {
    if (this.closed) throw new Error('HubWorkerSupervisor has been closed')
    if (this.workerReady) return this.listenAddress

    const listenHost = this.opts.listenHost ?? resolveDefaultListenHost()
    if ((listenHost === '0.0.0.0' || listenHost === '::') && !this.opts.allowWildcardBind) {
      throw new Error(
        `Refusing wildcard bind "${listenHost}" on hub-worker without explicit allowWildcardBind`,
      )
    }

    const lazyListen = this.opts.lazyListen === true
    const scriptUrl = this.opts.workerScriptUrl ?? defaultWorkerScriptUrl()
    const workerData: HubWorkerInitData = {
      listenHost,
      listenPort: this.opts.listenPort ?? 0,
      ...(lazyListen ? { lazyListen: true } : {}),
      ...(this.opts.handshakePerIpPerSec === undefined ? {} : { handshakePerIpPerSec: this.opts.handshakePerIpPerSec }),
      ...(this.opts.handshakePerIpBurst === undefined ? {} : { handshakePerIpBurst: this.opts.handshakePerIpBurst }),
      ...(this.opts.maxConcurrentHandshakes === undefined ? {} : { maxConcurrentHandshakes: this.opts.maxConcurrentHandshakes }),
      ...(this.opts.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: this.opts.handshakeTimeoutMs }),
      ...(this.opts.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: this.opts.heartbeatIntervalMs }),
    }

    const worker = new Worker(scriptUrl, { workerData })
    this.worker = worker

    worker.on('message', (msg: WorkerToMain) => {
      switch (msg.t) {
        case 'auth':
          this.rooms.get(msg.roomId)?.handler.onAuth(msg)
          break
        case 'frame':
          this.rooms.get(msg.roomId)?.handler.onFrame(msg)
          break
        case 'closed':
          this.rooms.get(msg.roomId)?.handler.onClosed(msg)
          break
        case 'relay_bound': {
          this.relayBoundRooms.add(msg.roomId)
          const waiters = this.relayBoundWaiters.get(msg.roomId)
          if (waiters) {
            this.relayBoundWaiters.delete(msg.roomId)
            for (const fn of waiters) fn()
          }
          break
        }
        case 'listening':
          this.listenAddress = { host: msg.host, port: msg.port }
          break
        case 'ready':
          break
      }
    })

    await new Promise<void>((resolve, reject) => {
      const onMsg = (msg: WorkerToMain) => {
        if (msg.t === 'listening') {
          this.listenAddress = { host: msg.host, port: msg.port }
          cleanup()
          resolve()
        } else if (lazyListen && msg.t === 'ready') {
          cleanup()
          resolve()
        }
      }
      const onErr = (err: Error) => {
        cleanup()
        reject(err)
      }
      const onPrematureExit = (code: number) => {
        cleanup()
        reject(new Error(`hub-worker exited prematurely with code ${code}`))
      }
      const cleanup = () => {
        worker.off('message', onMsg)
        worker.off('error', onErr)
        worker.off('exit', onPrematureExit)
      }
      worker.on('message', onMsg)
      worker.once('error', onErr)
      worker.once('exit', onPrematureExit)
    })

    this.workerReady = true
    this.syncRoomsToWorker()
    return this.listenAddress
  }

  /** Lazily bind the inbound TCP/WS listener when a `direct` or `tunnel` room is hosted. */
  async ensureListening(): Promise<{ host: string; port: number }> {
    await this.start()
    if (this.listenAddress) return this.listenAddress
    if (this.listenPromise) return await this.listenPromise

    const worker = this.worker
    if (!worker) throw new Error('hub-worker is not running')

    this.listenPromise = new Promise<{ host: string; port: number }>((resolve, reject) => {
      const onMsg = (msg: WorkerToMain) => {
        if (msg.t === 'listening') {
          cleanup()
          this.listenAddress = { host: msg.host, port: msg.port }
          resolve(this.listenAddress)
        }
      }
      const onErr = (err: Error) => {
        cleanup()
        reject(err)
      }
      const onExit = (code: number) => {
        cleanup()
        reject(new Error(`hub-worker exited before listening (code ${code})`))
      }
      const cleanup = () => {
        worker.off('message', onMsg)
        worker.off('error', onErr)
        worker.off('exit', onExit)
      }
      worker.on('message', onMsg)
      worker.once('error', onErr)
      worker.once('exit', onExit)
      this.post({ t: 'listen' })
    })
    return await this.listenPromise
  }

  /** Wait until `hub-worker` completes initial `host_bound` on the blind relay for `roomId`. */
  async waitForRelayBound(roomId: RoomId, timeoutMs = 5_000): Promise<void> {
    if (this.relayBoundRooms.has(roomId)) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.relayBoundWaiters.get(roomId)?.delete(onBound)
        reject(new Error(`Timed out waiting for relay host_bound on room ${roomId} (${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()

      const onBound = () => {
        clearTimeout(timer)
        resolve()
      }
      let set = this.relayBoundWaiters.get(roomId)
      if (!set) {
        set = new Set()
        this.relayBoundWaiters.set(roomId, set)
      }
      set.add(onBound)
    })
  }

  registerRoom(security: HostedRoomSecurity, handler: RoomWorkerHandler): void {
    this.rooms.set(security.roomId, { security, handler })
    this.syncRoomsToWorker()
  }

  updateRoomSecurity(security: HostedRoomSecurity): void {
    const cur = this.rooms.get(security.roomId)
    if (!cur) return
    if (cur.security.relay?.url !== security.relay?.url || cur.security.relay?.hostToken !== security.relay?.hostToken) {
      this.relayBoundRooms.delete(security.roomId)
    }
    this.rooms.set(security.roomId, { security, handler: cur.handler })
    this.syncRoomsToWorker()
  }

  unregisterRoom(roomId: RoomId): void {
    this.relayBoundRooms.delete(roomId)
    this.relayBoundWaiters.delete(roomId)
    if (this.rooms.delete(roomId)) {
      this.syncRoomsToWorker()
    }
  }

  sendAuthResult(connKey: string, decision: AuthDecision): void {
    this.post({ t: 'auth_result', connKey, decision })
  }

  sendFrame(connKeys: string[], frame: HubToPeerFrame): void {
    if (connKeys.length === 0) return
    this.post({ t: 'send', connKeys, frame })
  }

  kickConnection(connKey: string, reason: string): void {
    this.post({ t: 'kick', connKey, reason })
  }

  updateRelayTokens(roomId: RoomId, joinTokenHash: string, doorTokenHash: string): void {
    this.post({ t: 'relay_tokens', roomId, joinTokenHash, doorTokenHash })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rooms.clear()
    this.relayBoundRooms.clear()
    this.relayBoundWaiters.clear()
    const worker = this.worker
    this.worker = undefined
    this.listenAddress = undefined
    this.listenPromise = undefined
    this.workerReady = false
    if (!worker) return

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void worker.terminate().finally(() => resolve())
      }, 1_500)
      timer.unref?.()
      worker.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        worker.postMessage({ t: 'shutdown' } satisfies MainToWorker)
      } catch {
        clearTimeout(timer)
        void worker.terminate().finally(() => resolve())
      }
    })
  }

  private syncRoomsToWorker(): void {
    if (!this.worker || !this.workerReady) return
    this.post({
      t: 'rooms',
      rooms: [...this.rooms.values()].map(r => r.security),
    })
  }

  private post(msg: MainToWorker): void {
    if (this.closed || !this.worker) return
    this.worker.postMessage(msg)
  }
}
