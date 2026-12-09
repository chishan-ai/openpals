import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { RoomId } from 'openpals-protocol'
import { DirectTransport, RelayTransport } from '../packages/host/lib/index.js'
import { RelayRoomHostClient } from '../packages/host/src/hub-worker/relay-host-client.js'

async function startSilentTcpServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    // Intentionally accept TCP and never reply to the HTTP WebSocket upgrade
    // so client sockets remain in WebSocket.CONNECTING until timeout / abort.
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind silent TCP server')
  }
  return {
    port: addr.port,
    close: async () => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('WebSocket CONNECTING terminate error safety', () => {
  let closeServer: (() => Promise<void>) | undefined

  afterEach(async () => {
    if (closeServer) {
      await closeServer()
      closeServer = undefined
    }
  })

  it('DirectTransport does not throw uncaughtException when timing out or aborting during handshake', async () => {
    const srv = await startSilentTcpServer()
    closeServer = srv.close

    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      const transport = new DirectTransport({ connectTimeoutMs: 80 })
      const ac1 = new AbortController()
      await expect(
        transport.connect(
          { mode: 'direct', authority: `127.0.0.1:${srv.port}`, tls: false },
          ac1.signal,
        ),
      ).rejects.toThrow(/Timed out connecting/)

      const ac2 = new AbortController()
      const pending = transport.connect(
        { mode: 'direct', authority: `127.0.0.1:${srv.port}`, tls: false },
        ac2.signal,
      )
      setTimeout(() => ac2.abort(), 30)
      await expect(pending).rejects.toThrow(/aborted/i)

      // Allow any nextTick / macrotask error emissions from ws.terminate() to flush
      await new Promise((r) => setTimeout(r, 60))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('RelayTransport does not throw uncaughtException when timing out or aborting during handshake', async () => {
    const srv = await startSilentTcpServer()
    closeServer = srv.close

    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      const transport = new RelayTransport({ connectTimeoutMs: 80 })
      const endpoint = {
        mode: 'relay' as const,
        authority: `127.0.0.1:${srv.port}`,
        tls: false,
        roomId: 'room_test_timeout' as RoomId,
        relayAccessToken: 'tok_test_timeout',
      }

      const ac1 = new AbortController()
      await expect(transport.connect(endpoint, ac1.signal)).rejects.toThrow(/Timed out joining relay/)

      const ac2 = new AbortController()
      const pending = transport.connect(endpoint, ac2.signal)
      setTimeout(() => ac2.abort(), 30)
      await expect(pending).rejects.toThrow(/aborted/i)

      await new Promise((r) => setTimeout(r, 60))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('RelayRoomHostClient.close() does not throw uncaughtException while socket is CONNECTING', async () => {
    const srv = await startSilentTcpServer()
    closeServer = srv.close

    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      const client = new RelayRoomHostClient({
        url: `ws://127.0.0.1:${srv.port}`,
        roomId: 'room_test_host_close' as RoomId,
        hostToken: 'host_tok',
        joinTokenHash: 'join_hash',
        doorTokenHash: 'door_hash',
        onPeerDuplex: () => {},
      })
      await new Promise((r) => setTimeout(r, 30))
      client.close()

      await new Promise((r) => setTimeout(r, 60))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })
})
