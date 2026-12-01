import type { Readable } from 'node:stream'

export interface BundleCliCommand {
  readonly mode: 'host' | 'join' | 'help'
  readonly roomName?: string
  readonly relayUrl?: string
  readonly tunnel?: 'cloudflared'
  readonly inviteUri?: string
  readonly profile: string
  readonly port?: string
  readonly host?: string
  readonly noOpen: boolean
}

export function stripInviteFragmentForLog(text: string): string {
  return text.replace(/(dshm:\/\/[^\s#]+)#[^\s]+/gi, '$1#[REDACTED]')
}

export function parseBundleCliArgs(argv: readonly string[]): BundleCliCommand {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    return { mode: 'help', profile: 'mp', noOpen: false }
  }

  const sub = argv[0]
  if (sub !== 'host' && sub !== 'join') {
    throw new Error(`Unknown subcommand "${sub}". Expected "host" or "join".`)
  }

  let roomName: string | undefined
  let relayUrl: string | undefined
  let tunnel: 'cloudflared' | undefined
  let inviteUri: string | undefined
  let profile = process.env['DSH_PROFILE'] ?? 'mp'
  let port: string | undefined
  let host: string | undefined
  let noOpen = false

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--name' || arg === '-n') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --name')
      roomName = next
    } else if (arg === '--relay' || arg === '-r') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --relay')
      relayUrl = next
    } else if (arg === '--tunnel' || arg === '-t') {
      const peek = argv[i + 1]
      if (peek === 'cloudflared') {
        i++
      }
      tunnel = 'cloudflared'
    } else if (arg === '--profile') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --profile')
      profile = next
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --port')
      port = next
    } else if (arg === '--host') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --host')
      host = next
    } else if (arg === '--no-open') {
      noOpen = true
    } else if (sub === 'join' && !arg.startsWith('-') && inviteUri === undefined) {
      inviteUri = arg
    } else if (sub === 'host' && !arg.startsWith('-') && roomName === undefined) {
      roomName = arg
    } else {
      throw new Error(`Unexpected argument: ${stripInviteFragmentForLog(arg)}`)
    }
  }

  return {
    mode: sub,
    ...(roomName !== undefined ? { roomName } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(tunnel !== undefined ? { tunnel } : {}),
    ...(inviteUri !== undefined ? { inviteUri } : {}),
    profile,
    ...(port !== undefined ? { port } : {}),
    ...(host !== undefined ? { host } : {}),
    noOpen,
  }
}

export function isPluginMountedInConfigDump(configDump: string): boolean {
  return configDump.includes('openpals-host') || configDump.includes('openpals')
}

export function buildChildLaunchSpec(
  cmd: BundleCliCommand,
  resolvedInviteUri?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { dshArgs: string[]; env: NodeJS.ProcessEnv; safeBanner: string } {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  if (cmd.mode === 'host') {
    const targetName = cmd.roomName?.trim() || 'Team Room'
    env['DSH_ROOM_HOST'] = targetName
    delete env['DSH_ROOM_JOIN']
    if (cmd.relayUrl?.trim()) {
      env['DSH_ROOM_RELAY'] = cmd.relayUrl.trim()
      delete env['DSH_ROOM_TUNNEL']
    } else if (cmd.tunnel === 'cloudflared') {
      env['DSH_ROOM_TUNNEL'] = 'cloudflared'
      delete env['DSH_ROOM_RELAY']
    }
  } else if (cmd.mode === 'join') {
    const inv = (resolvedInviteUri ?? cmd.inviteUri ?? '').trim()
    if (!inv.startsWith('dshm://') || !inv.includes('#')) {
      throw new Error('Join requires a valid dshm://...#<psk> invite URI')
    }
    env['DSH_ROOM_JOIN'] = inv
    delete env['DSH_ROOM_HOST']
    delete env['DSH_ROOM_TUNNEL']
  }

  const dshArgs = ['--profile', cmd.profile]
  if (cmd.noOpen) dshArgs.push('--no-open')
  if (cmd.host) dshArgs.push('--host', cmd.host)
  if (cmd.port) dshArgs.push('--port', cmd.port)

  const viaDesc = cmd.relayUrl
    ? ` via relay ${cmd.relayUrl}`
    : cmd.tunnel === 'cloudflared'
      ? ' via free cross-net tunnel (cloudflared)'
      : ''
  const safeBanner = cmd.mode === 'host'
    ? `[openpals] launching profile "${cmd.profile}" hosting "${cmd.roomName?.trim() || 'Team Room'}"${viaDesc}`
    : `[openpals] launching profile "${cmd.profile}" joining ${stripInviteFragmentForLog(resolvedInviteUri ?? cmd.inviteUri ?? '')}`

  return { dshArgs, env, safeBanner }
}

/** Read a single line from `stream` (hiding terminal echo when `stream` is a TTY) so `#psk` stays out of shell history. */
export async function readSecretInviteLine(
  input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => void },
  promptWriter?: (text: string) => void,
): Promise<string> {
  promptWriter?.('Paste dshm:// invite URI (input hidden): ')
  const wasRaw = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  if (wasRaw) {
    input.setRawMode!(true)
  }
  input.resume()

  return await new Promise<string>((resolve, reject) => {
    let acc = ''
    const cleanup = () => {
      if (wasRaw) {
        input.setRawMode!(false)
        promptWriter?.('\n')
      }
      input.pause()
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onErr)
    }

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup()
          reject(new Error('Interrupted'))
          return
        }
        if (ch === '\r' || ch === '\n') {
          cleanup()
          resolve(acc.trim())
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          acc = acc.slice(0, -1)
        } else {
          acc += ch
        }
      }
    }
    const onEnd = () => {
      cleanup()
      resolve(acc.trim())
    }
    const onErr = (err: Error) => {
      cleanup()
      reject(err)
    }

    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onErr)
  })
}
