#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import {
  buildChildLaunchSpec,
  isPluginMountedInConfigDump,
  parseBundleCliArgs,
  readSecretInviteLine,
  stripInviteFragmentForLog,
} from '../lib/index.js'

const HELP_TEXT = `Usage:
  dsh-multiplayer host [--name <room>] [--relay <url>] [--profile <name>] [--port <port>] [--no-open]
  dsh-multiplayer join [invite] [--profile <name>] [--port <port>] [--no-open]

Notes:
  - Running "dsh-multiplayer join" without [invite] reads the dshm://...#<psk> URI
    from stdin with terminal echo hidden so #psk stays out of shell history and ps.
  - On first run for --profile <name> (default: "mp"), automatically initializes the
    profile from "web" and installs the dsh-multiplayer plugin bundle if missing.
`

const bundleDir = resolve(import.meta.dirname, '..')
const dshBin = process.env['DSH_BIN'] ?? 'dsh'

function ensureProfileAndPlugin(profile) {
  const probe = spawnSync(dshBin, ['--profile', profile, '--dump-config'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let configText = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`
  if (probe.status !== 0) {
    const initRes = spawnSync(
      dshBin,
      ['--profile', profile, '--from-default-profile', 'web', '--dump-config'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (initRes.status !== 0) {
      throw new Error(`Failed initializing DSH profile "${profile}": ${initRes.stderr || initRes.stdout}`)
    }
    configText = `${initRes.stdout ?? ''}\n${initRes.stderr ?? ''}`
  }

  if (!isPluginMountedInConfigDump(configText)) {
    const addRes = spawnSync(
      dshBin,
      ['plugin', '--profile', profile, 'add', bundleDir],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (addRes.status !== 0) {
      throw new Error(`Failed mounting dsh-multiplayer on profile "${profile}": ${addRes.stderr || addRes.stdout}`)
    }
  }
}

async function main() {
  const cmd = parseBundleCliArgs(process.argv.slice(2))
  if (cmd.mode === 'help') {
    process.stdout.write(HELP_TEXT)
    return
  }

  let inviteUri = cmd.inviteUri
  if (cmd.mode === 'join' && !inviteUri) {
    inviteUri = await readSecretInviteLine(process.stdin, txt => process.stderr.write(txt))
  }

  const spec = buildChildLaunchSpec(cmd, inviteUri)
  ensureProfileAndPlugin(cmd.profile)
  process.stdout.write(`${spec.safeBanner}\n`)

  const child = spawn(dshBin, spec.dshArgs, {
    stdio: 'inherit',
    env: spec.env,
  })
  child.on('exit', code => process.exit(code ?? 0))
}

main().catch((err) => {
  const raw = err instanceof Error ? err.message : String(err)
  process.stderr.write(`[dsh-multiplayer] error: ${stripInviteFragmentForLog(raw)}\n`)
  process.exit(1)
})
