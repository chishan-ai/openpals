import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export interface TunnelEndpoint {
  readonly authority: string
  readonly tls: boolean
}

/** Pluggable inbound tunnel provider for `mode: 'tunnel'` rooms. */
export interface TunnelProvider {
  readonly currentEndpoint: TunnelEndpoint | undefined
  acquire(localOriginUrl: string): Promise<TunnelEndpoint>
  release(): Promise<void>
}

export interface CloudflaredQuickTunnelOptions {
  readonly dataDir: string
  readonly cloudflaredBin?: string
  /** Auto-download official `cloudflared` binary into `<dataDir>/bin` when missing (default: true). */
  readonly autoDownload?: boolean
  readonly startupTimeoutMs?: number
  /** Base delay in ms between transient retry attempts (default: 2000). */
  readonly retryDelayMs?: number
  readonly logger?: {
    info?(msg: string): void
    warn?(msg: string): void
  }
}

const TRYCLOUDFLARE_URL_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)\b/i
const REGISTERED_CONN_RE = /Registered tunnel connection\b/i
const CLOUDFLARED_BOILERPLATE_RE =
  /Thank you for trying Cloudflare Tunnel|account-less Tunnels have no uptime guarantee|cloudflare\.com\/website-terms|developers\.cloudflare\.com\/cloudflare-one\/connections\/connect-apps|Requesting new quick Tunnel on trycloudflare\.com/i
const CLOUDFLARED_ERROR_LINE_RE =
  /\b(ERR|FTL)\b|failed|error|timeout|timed out|refused|denied|429|invalid UUID|no such host|\bEOF\b|reset by peer/i
const QUICK_TUNNEL_ALLOC_FAIL_RE =
  /invalid UUID length|failed to parse quick Tunnel ID|failed to request quick Tunnel|429 Too Many Requests/i
const RETRYABLE_TUNNEL_ERROR_RE =
  /exited prematurely|exited unexpectedly|invalid UUID length|failed to parse quick Tunnel ID|rejected or failed to allocate a tunnel|Timed out/i

/** Extract concise, meaningful error lines from raw cloudflared logs (stripping legal disclaimers). */
export function extractCloudflaredErrorDetail(logs: string, maxLen = 240): string {
  const lines = logs
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => CLOUDFLARED_ERROR_LINE_RE.test(line) || !CLOUDFLARED_BOILERPLATE_RE.test(line))

  if (lines.length === 0) return ''

  const errorLines = lines.filter(line => CLOUDFLARED_ERROR_LINE_RE.test(line))
  const picked = (errorLines.length > 0 ? errorLines : lines).slice(-2)
  const joined = picked.join('; ')
  if (joined.length <= maxLen) return joined
  return `${joined.slice(0, maxLen - 1)}…`
}

/** Build a clean, actionable error message for cloudflared startup failures. */
export function formatCloudflaredFailure(opts: {
  readonly reason: 'exit' | 'timeout'
  readonly code?: number | null
  readonly signal?: NodeJS.Signals | null
  readonly timeoutMs?: number
  readonly logs: string
}): string {
  const detail = extractCloudflaredErrorDetail(opts.logs)
  if (opts.reason === 'timeout') {
    const secs = Math.max(1, Math.round((opts.timeoutMs ?? 30_000) / 1000))
    return `Timed out establishing Cloudflare tunnel after ${secs}s${detail ? ` (${detail})` : ''}. Check your network/proxy connection or switch to LAN Direct / Cloud Relay mode.`
  }
  if (QUICK_TUNNEL_ALLOC_FAIL_RE.test(opts.logs)) {
    return `Cloudflare Quick Tunnel service (trycloudflare.com) rejected or failed to allocate a tunnel${detail ? ` (${detail})` : ''}. This is usually caused by temporary rate limiting or network/proxy restrictions; retry later or switch to LAN Direct / Cloud Relay mode.`
  }
  return `cloudflared exited unexpectedly (code=${String(opts.code ?? null)}, signal=${String(opts.signal ?? null)})${detail ? `: ${detail}` : ''}`
}

function executableCandidates(dataDir: string, explicitBin?: string): string[] {
  const isWin = process.platform === 'win32'
  const binName = isWin ? 'cloudflared.exe' : 'cloudflared'
  const out: string[] = []

  const envBin = explicitBin?.trim() || process.env['CLOUDFLARED_BIN']?.trim()
  if (envBin) out.push(envBin)

  out.push(join(dataDir, 'bin', binName))

  const pathDirs = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    out.push(join(dir, binName))
  }

  if (!isWin) {
    out.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared')
  } else {
    out.push(
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    )
  }

  return [...new Set(out)]
}

function isWorkingBinary(binPath: string): boolean {
  try {
    if (!existsSync(binPath)) return false
    const res = spawnSync(binPath, ['--version'], {
      stdio: 'ignore',
      timeout: 5_000,
    })
    return res.status === 0
  } catch {
    return false
  }
}

export function resolveDownloadAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { url: string; archive: 'tgz' | 'raw'; binName: string } {
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download'
  if (platform === 'darwin') {
    const darwinArch = arch === 'arm64' ? 'arm64' : 'amd64'
    return {
      url: `${base}/cloudflared-darwin-${darwinArch}.tgz`,
      archive: 'tgz',
      binName: 'cloudflared',
    }
  }
  if (platform === 'linux') {
    const linuxArch = arch === 'arm64' ? 'arm64' : arch === 'arm' ? 'arm' : 'amd64'
    return {
      url: `${base}/cloudflared-linux-${linuxArch}`,
      archive: 'raw',
      binName: 'cloudflared',
    }
  }
  if (platform === 'win32') {
    return {
      url: `${base}/cloudflared-windows-amd64.exe`,
      archive: 'raw',
      binName: 'cloudflared.exe',
    }
  }
  throw new Error(`Unsupported platform for automatic cloudflared setup: ${platform}/${arch}`)
}

function buildChildEnvWithLocalNoProxy(originUrl: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const parsed = new URL(originUrl)
  const originHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const existing = (baseEnv['NO_PROXY'] ?? baseEnv['no_proxy'] ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const merged = [...new Set([...existing, '127.0.0.1', 'localhost', '::1', originHost])].join(',')
  return {
    ...baseEnv,
    NO_PROXY: merged,
    no_proxy: merged,
  }
}

/**
 * Managed zero-account Cloudflare Quick Tunnel (`*.trycloudflare.com`) for 1-click free cross-NAT hosting:
 * - Reuses an active tunnel across hosted `tunnel` rooms while alive.
 * - Auto-discovers system `cloudflared` or downloads it once into `<dataDir>/bin/cloudflared`.
 * - Stops the child process cleanly as soon as no `tunnel` rooms remain active.
 */
export class CloudflaredQuickTunnelManager implements TunnelProvider {
  private child: ChildProcess | undefined
  private activeOriginUrl: string | undefined
  private endpoint: TunnelEndpoint | undefined
  private inflightPromise: Promise<TunnelEndpoint> | undefined
  private downloadPromise: Promise<string> | undefined

  constructor(private readonly opts: CloudflaredQuickTunnelOptions) {}

  get currentEndpoint(): TunnelEndpoint | undefined {
    return this.child && !this.child.killed ? this.endpoint : undefined
  }

  async acquire(localOriginUrl: string): Promise<TunnelEndpoint> {
    if (this.child && !this.child.killed && this.endpoint && this.activeOriginUrl === localOriginUrl) {
      return this.endpoint
    }
    if (this.inflightPromise && this.activeOriginUrl === localOriginUrl) {
      return await this.inflightPromise
    }

    await this.release()
    this.activeOriginUrl = localOriginUrl
    const p = this.acquireWithRetry(localOriginUrl)
    this.inflightPromise = p
    try {
      const ep = await p
      this.endpoint = ep
      return ep
    } finally {
      if (this.inflightPromise === p) {
        this.inflightPromise = undefined
      }
    }
  }

  private async acquireWithRetry(localOriginUrl: string): Promise<TunnelEndpoint> {
    const binPath = await this.ensureBinary()
    const baseDelayMs = this.opts.retryDelayMs ?? 2_000
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await this.spawnQuickTunnel(binPath, localOriginUrl)
      } catch (err) {
        lastErr = err
        const msg = err instanceof Error ? err.message : String(err)
        // Only retry transient Cloudflare quick-tunnel API / edge connection glitches
        if (attempt < 3 && RETRYABLE_TUNNEL_ERROR_RE.test(msg)) {
          this.opts.logger?.warn?.(`openpals: cloudflared attempt ${attempt}/3 failed (${msg}); retrying...`)
          await new Promise(r => setTimeout(r, attempt * baseDelayMs))
          continue
        }
        throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }

  async release(): Promise<void> {
    this.inflightPromise = undefined
    this.endpoint = undefined
    this.activeOriginUrl = undefined
    const proc = this.child
    this.child = undefined
    if (!proc) return

    if (proc.exitCode !== null || proc.signalCode !== null) {
      return
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore kill race
        }
        resolve()
      }, 1_500)
      killTimer.unref?.()

      proc.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try {
        proc.kill('SIGTERM')
      } catch {
        clearTimeout(killTimer)
        resolve()
      }
    })
  }

  private async ensureBinary(): Promise<string> {
    for (const candidate of executableCandidates(this.opts.dataDir, this.opts.cloudflaredBin)) {
      if (isWorkingBinary(candidate)) {
        return candidate
      }
    }

    if (this.opts.autoDownload === false) {
      throw new Error(
        'cloudflared binary not found. Install cloudflared (e.g. "brew install cloudflared") or enable autoDownload.',
      )
    }

    if (!this.downloadPromise) {
      this.downloadPromise = this.downloadBinaryIntoDataDir().finally(() => {
        this.downloadPromise = undefined
      })
    }
    return await this.downloadPromise
  }

  private async downloadBinaryIntoDataDir(): Promise<string> {
    const asset = resolveDownloadAsset()
    const binDir = join(this.opts.dataDir, 'bin')
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
    const finalPath = join(binDir, asset.binName)

    this.opts.logger?.info?.(`openpals: downloading cloudflared runtime from ${asset.url}`)
    const resp = await fetch(asset.url, { redirect: 'follow' })
    if (!resp.ok) {
      throw new Error(`Failed downloading cloudflared (${resp.status} ${resp.statusText})`)
    }
    const bytes = new Uint8Array(await resp.arrayBuffer())
    if (bytes.byteLength < 1024) {
      throw new Error('Downloaded cloudflared archive is unexpectedly small')
    }

    const stamp = `${process.pid}.${Date.now()}`
    if (asset.archive === 'tgz') {
      const archivePath = join(binDir, `cloudflared.${stamp}.tgz`)
      const extractDir = join(binDir, `extract.${stamp}`)
      mkdirSync(extractDir, { recursive: true, mode: 0o700 })
      try {
        writeFileSync(archivePath, bytes)
        const tarRes = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], {
          encoding: 'utf8',
          timeout: 30_000,
        })
        if (tarRes.status !== 0) {
          throw new Error(`Failed extracting cloudflared archive: ${tarRes.stderr || tarRes.stdout}`)
        }
        const extractedBin = join(extractDir, asset.binName)
        chmodSync(extractedBin, 0o755)
        renameSync(extractedBin, finalPath)
      } finally {
        rmSync(archivePath, { force: true })
        rmSync(extractDir, { recursive: true, force: true })
      }
    } else {
      const tmpPath = join(binDir, `${asset.binName}.${stamp}.tmp`)
      try {
        writeFileSync(tmpPath, bytes)
        if (process.platform !== 'win32') {
          chmodSync(tmpPath, 0o755)
        }
        renameSync(tmpPath, finalPath)
      } finally {
        rmSync(tmpPath, { force: true })
      }
    }

    if (!isWorkingBinary(finalPath)) {
      throw new Error(`Downloaded cloudflared binary at ${finalPath} failed self-check`)
    }
    return finalPath
  }

  private async spawnQuickTunnel(binPath: string, localOriginUrl: string): Promise<TunnelEndpoint> {
    const timeoutMs = this.opts.startupTimeoutMs ?? 30_000
    const env = buildChildEnvWithLocalNoProxy(localOriginUrl)

    return await new Promise<TunnelEndpoint>((resolve, reject) => {
      // Top-level `--protocol http2` ensures TCP transport works reliably behind VPNs, TUN Fake-IP (Surge/Clash), and UDP-restricted NATs.
      const proc = spawn(
        binPath,
        ['--protocol', 'http2', 'tunnel', '--no-autoupdate', '--url', localOriginUrl],
        {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      this.child = proc

      let settled = false
      let logs = ''
      let matchedAuthority: string | undefined
      let registered = false

      const finishResolve = (authority: string) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        proc.stdout?.off('data', onChunk)
        proc.stderr?.off('data', onChunk)
        // Drain output streams so pipe buffers never stall long-running tunnels
        proc.stdout?.resume()
        proc.stderr?.resume()
        resolve({ authority, tls: true })
      }

      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        proc.stdout?.off('data', onChunk)
        proc.stderr?.off('data', onChunk)
        if (this.child === proc) {
          this.child = undefined
          this.endpoint = undefined
        }
        try {
          proc.kill('SIGTERM')
        } catch {
          // Ignore kill race
        }
        reject(err)
      }

      const startupTimer = setTimeout(() => {
        finishReject(
          new Error(
            formatCloudflaredFailure({
              reason: 'timeout',
              timeoutMs,
              logs,
            }),
          ),
        )
      }, timeoutMs)
      startupTimer.unref?.()

      const onChunk = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        logs = (logs + text).slice(-8_192)

        if (!matchedAuthority) {
          const m = TRYCLOUDFLARE_URL_RE.exec(logs)
          if (m?.[1]) {
            matchedAuthority = m[1].toLowerCase()
            if (registered) {
              finishResolve(matchedAuthority)
              return
            }
          }
        }

        if (!registered && REGISTERED_CONN_RE.test(logs)) {
          registered = true
          if (matchedAuthority) {
            finishResolve(matchedAuthority)
          }
        }
      }

      proc.stdout?.on('data', onChunk)
      proc.stderr?.on('data', onChunk)

      proc.once('error', (err) => {
        finishReject(new Error(`Failed launching cloudflared: ${err.message}`))
      })

      proc.once('exit', (code, sig) => {
        if (!settled) {
          finishReject(
            new Error(
              formatCloudflaredFailure({
                reason: 'exit',
                code,
                signal: sig,
                logs,
              }),
            ),
          )
          return
        }
        if (this.child === proc) {
          this.child = undefined
          this.endpoint = undefined
          this.activeOriginUrl = undefined
          this.opts.logger?.warn?.(
            `openpals: cloudflared tunnel exited (code=${String(code)}, signal=${String(sig)})`,
          )
        }
      })
    })
  }
}
