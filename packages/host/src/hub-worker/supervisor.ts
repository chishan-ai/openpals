import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { Worker } from 'node:worker_threads'
import type { AuthDecision, HubToPeerFrame, RoomId } from '@dsh-multiplayer/protocol'
import type { HostedRoomSecurity } from '@dsh-multiplayer/protocol/node'
import type { HubWorkerInitData, MainToWorker, WorkerToMain } from './worker-entry.js'

/**
 * Resolve a safe non-wildcard listen host (`development-plan.md` M3):
 * Picks the first non-internal IPv4 LAN interface, or falls back to `'127.0.0.1'`.
 * Never binds `'0.0.0.0'` or `'::'` by default!
 */
export function resolveDefaultListenHost(): string {
  const nets = networkInterfaces()
  for (const entries of Object.values(nets)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address !== '0.0.0.0') {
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
  private listenAddress: { host: string; port: number } | undefined
  private closed = false

  constructor(private readonly opts: HubWorkerSupervisorOptions = {}) {}

  get address(): { host: string; port: number } | undefined {
    return this.listenAddress
  }

  get authority(): string {
    if (!this.listenAddress) {
      throw new Error('HubWorkerSupervisor is not started yet')
    }
    const { host, port } = this.listenAddress
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.closed) throw new Error('HubWorkerSupervisor has been closed')
    if (this.listenAddress) return this.listenAddress

    const listenHost = this.opts.listenHost ?? resolveDefaultListenHost()
    if ((listenHost === '0.0.0.0' || listenHost === '::') && !this.opts.allowWildcardBind) {
      throw new Error(
        `Refusing wildcard bind "${listenHost}" on hub-worker without explicit allowWildcardBind`,
      )
    }

    const scriptUrl = this.opts.workerScriptUrl ?? defaultWorkerScriptUrl()
    const workerData: HubWorkerInitData = {
      listenHost,
      listenPort: this.opts.listenPort ?? 0,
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
        case 'listening':
        case 'pong':
          break
      }
    })

    const addr = await new Promise<{ host: string; port: number }>((resolve, reject) => {
      const onMsg = (msg: WorkerToMain) => {
        if (msg.t === 'listening') {
          worker.off('error', onErr)
          worker.off('exit', onPrematureExit)
          resolve({ host: msg.host, port: msg.port })
        }
      }
      const onErr = (err: Error) => {
        worker.off('message', onMsg)
        worker.off('exit', onPrematureExit)
        reject(err)
      }
      const onPrematureExit = (code: number) => {
        worker.off('message', onMsg)
        worker.off('error', onErr)
        reject(new Error(`hub-worker exited prematurely with code ${code}`))
      }
      worker.once('message', onMsg)
      worker.once('error', onErr)
      worker.once('exit', onPrematureExit)
    })

    this.listenAddress = addr
    this.syncRoomsToWorker()
    return addr
  }

  registerRoom(security: HostedRoomSecurity, handler: RoomWorkerHandler): void {
    this.rooms.set(security.roomId, { security, handler })
    this.syncRoomsToWorker()
  }

  updateRoomSecurity(security: HostedRoomSecurity): void {
    const cur = this.rooms.get(security.roomId)
    if (!cur) return
    this.rooms.set(security.roomId, { security, handler: cur.handler })
    this.syncRoomsToWorker()
  }

  unregisterRoom(roomId: RoomId): void {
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
    const worker = this.worker
    this.worker = undefined
    this.listenAddress = undefined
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
    if (!this.worker || !this.listenAddress) return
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
