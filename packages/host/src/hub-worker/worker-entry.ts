import { createServer } from 'node:http'
import { parentPort } from 'node:worker_threads'
import { computeSasCode, deriveNodeId } from '@dsh-multiplayer/protocol/node'

export type WorkerInbound =
  | { t: 'ping'; id: string }
  | { t: 'shutdown' }

export type WorkerOutbound =
  | { t: 'listening'; host: string; port: number; nodeIdSample: string; sasSample: string }
  | { t: 'pong'; id: string }

const port = parentPort
if (!port) {
  throw new Error('hub-worker must run inside worker_threads')
}

const server = createServer((_req, res) => {
  res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('Upgrade Required')
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  const listenPort = typeof addr === 'object' && addr !== null ? addr.port : 0
  const sampleBytes = new TextEncoder().encode('dsh-multiplayer-p0-worker')
  const outbound: WorkerOutbound = {
    t: 'listening',
    host: '127.0.0.1',
    port: listenPort,
    nodeIdSample: deriveNodeId(sampleBytes),
    sasSample: computeSasCode(sampleBytes),
  }
  port.postMessage(outbound)
})

port.on('message', (msg: WorkerInbound) => {
  if (msg.t === 'ping') {
    port.postMessage({ t: 'pong', id: msg.id } satisfies WorkerOutbound)
  } else if (msg.t === 'shutdown') {
    server.close(() => {
      port.close()
    })
  }
})
