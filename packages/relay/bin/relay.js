#!/usr/bin/env node
import { parseRelayCliArgs, startBlindRelayServer } from '../lib/index.js'

const HELP_TEXT = `Usage: openpals-relay [options]

Stateless E2EE blind ciphertext relay for OpenPals (zero disk persistence).

Options:
  -p, --port <port>              Port to listen on (default: 8787, or RELAY_PORT)
  --host <address>               Host interface to bind (default: 127.0.0.1, or RELAY_HOST)
  --max-rooms <count>            Maximum concurrent hosted rooms (default: 1024)
  --max-peers-per-room <count>   Maximum member connections per room (default: 64)
  --trust-proxy                  Trust X-Forwarded-For / X-Real-IP from private reverse proxies (or RELAY_TRUST_PROXY=true)
  --stats-token <token>          Optional Bearer token for remote /stats and /metrics access (or RELAY_STATS_TOKEN)
  -h, --help                     Show this help message
`

async function main() {
  const cfg = parseRelayCliArgs(process.argv.slice(2))
  if (cfg.help) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const server = await startBlindRelayServer({
    host: cfg.host,
    port: cfg.port,
    maxRooms: cfg.maxRooms,
    maxPeersPerRoom: cfg.maxPeersPerRoom,
    trustProxy: cfg.trustProxy,
    ...(cfg.statsToken ? { statsToken: cfg.statsToken } : {}),
  })
  process.stdout.write(
    `[openpals-relay] listening on ${server.url} (maxRooms=${cfg.maxRooms}, maxPeersPerRoom=${cfg.maxPeersPerRoom}, trustProxy=${cfg.trustProxy}, statsToken=${cfg.statsToken ? 'configured' : 'none'})\n`,
  )

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

main().catch((err) => {
  process.stderr.write(`[openpals-relay] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
