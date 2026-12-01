import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

function isLocalOrPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  // Loopback, RFC1918 private LAN, Link-local, and RFC2544/TUN Fake-IP ranges
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

function matchesNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw) return false
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const rules = noProxyRaw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  for (const rule of rules) {
    if (rule === '*') return true
    if (rule.includes('/')) continue // CIDR private ranges already covered by isLocalOrPrivateHost
    const cleanRule = rule.replace(/^\*\./, '.')
    if (cleanRule.startsWith('.')) {
      if (h.endsWith(cleanRule) || h === cleanRule.slice(1)) return true
    } else if (h === cleanRule || h.endsWith(`.${cleanRule}`)) {
      return true
    }
  }
  return false
}

/**
 * Create a zero-dependency Node `http.Agent` / `https.Agent` tunneling WebSocket connections
 * through `HTTPS_PROXY` / `HTTP_PROXY` (via HTTP `CONNECT`) when configured in `env`.
 * Automatically bypasses loopback, private LAN IPs, and `NO_PROXY` hosts.
 */
export function resolveWebSocketProxyAgent(
  wsUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): http.Agent | undefined {
  let target: URL
  try {
    target = new URL(wsUrl)
  } catch {
    return undefined
  }
  const isSecure = target.protocol === 'wss:' || target.protocol === 'https:'
  const targetHost = target.hostname
  if (!targetHost || isLocalOrPrivateHost(targetHost)) {
    return undefined
  }
  if (matchesNoProxy(targetHost, env['NO_PROXY'] ?? env['no_proxy'])) {
    return undefined
  }

  const rawProxy = isSecure
    ? (env['HTTPS_PROXY'] ?? env['https_proxy'] ?? env['HTTP_PROXY'] ?? env['http_proxy'])
    : (env['HTTP_PROXY'] ?? env['http_proxy'])
  if (!rawProxy?.trim()) return undefined

  let proxy: URL
  try {
    proxy = new URL(rawProxy.trim())
  } catch {
    return undefined
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    return undefined
  }

  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80)
  const targetPort = Number(target.port) || (isSecure ? 443 : 80)
  const proxyAuth = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined

  const agent = isSecure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
  ;(agent as unknown as {
    createConnection: (
      opts: { host?: string; hostname?: string; port?: number; servername?: string },
      cb: (err: Error | null, stream?: import('node:stream').Duplex) => void,
    ) => undefined
  }).createConnection = (opts, cb) => {
    const connectHost = opts.hostname || opts.host || targetHost
    const connectPort = opts.port || targetPort
    const authority = connectHost.includes(':') && !connectHost.startsWith('[')
      ? `[${connectHost}]:${connectPort}`
      : `${connectHost}:${connectPort}`

    const reqModule = proxy.protocol === 'https:' ? https : http
    const req = reqModule.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        Host: authority,
        ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
      },
    })

    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        cb(new Error(`HTTP proxy CONNECT failed with status ${String(res.statusCode)}`))
        return
      }
      if (head && head.length > 0) {
        socket.unshift(head)
      }
      if (isSecure) {
        const servername = (opts.servername || connectHost).replace(/^\[|\]$/g, '')
        const tlsSocket = tls.connect({
          socket,
          servername,
        })
        cb(null, tlsSocket)
      } else {
        cb(null, socket)
      }
    })

    req.once('error', err => cb(err))
    req.end()
    return undefined
  }

  return agent
}
