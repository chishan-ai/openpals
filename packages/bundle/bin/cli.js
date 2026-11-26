#!/usr/bin/env node
import { spawn } from 'node:child_process'

const args = process.argv.slice(2)
const sub = args[0]

if (sub !== 'host' && sub !== 'join') {
  console.error('Usage: dsh-multiplayer <host [--name <room>] [--relay <url>] | join <invite>>')
  process.exit(1)
}

const env = { ...process.env }
if (sub === 'host') {
  const nameIdx = args.indexOf('--name')
  env.DSH_ROOM_HOST = nameIdx !== -1 && args[nameIdx + 1] ? args[nameIdx + 1] : '1'
  const relayIdx = args.indexOf('--relay')
  if (relayIdx !== -1 && args[relayIdx + 1]) env.DSH_ROOM_RELAY = args[relayIdx + 1]
} else {
  const invite = args[1]
  if (!invite) {
    console.error('Missing invite URI for dsh-multiplayer join <invite>')
    process.exit(1)
  }
  env.DSH_ROOM_JOIN = invite
}

const child = spawn('dsh', ['web'], { stdio: 'inherit', env })
child.on('exit', code => process.exit(code ?? 0))
