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
  openpals host [--name <room>] [--tunnel] [--relay <url>] [--profile <name>] [--port <port>] [--no-open]
  openpals join [invite] [--profile <name>] [--port <port>] [--no-open]

Notes:
  - Pass "--tunnel" to automatically establish a free zero-config Cloudflare cross-NAT tunnel.
  - Running "openpals join" without [invite] reads the dshm://...#<psk> URI
    from stdin with terminal echo hidden so #psk stays out of shell history and ps.
  - On first run for --profile <name> (default: "mp"), automatically initializes the
    profile from "web" and installs the OpenPals plugin bundle if missing.
`

const bundleDir = resolve(import.meta.dirname, '..')
const dshBin = process.env['DSH_BIN'] ?? 'dsh'

function ensureProfileAndPlugin(profile, env) {
  const probe = spawnSync(dshBin, ['--profile', profile, '--dump-config'], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (probe.error) {
    throw new Error(`Could not execute "${dshBin}" (${probe.error.message}). Install @deepseek-ai/dsh or set DSH_BIN.`)
  }

  let configText = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`
  if (probe.status !== 0) {
    const initRes = spawnSync(
      dshBin,
      ['--profile', profile, '--from-default-profile', 'web', '--dump-config'],
      { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (initRes.error || initRes.status !== 0) {
      throw new Error(`Failed initializing DSH profile "${profile}": ${initRes.error?.message ?? (initRes.stderr || initRes.stdout)}`)
    }
    configText = `${initRes.stdout ?? ''}\n${initRes.stderr ?? ''}`
  }

  if (!isPluginMountedInConfigDump(configText)) {
    const addRes = spawnSync(
      dshBin,
      ['plugin', '--profile', profile, 'add', bundleDir],
      { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (addRes.error || addRes.status !== 0) {
      throw new Error(`Failed mounting openpals on profile "${profile}": ${addRes.error?.message ?? (addRes.stderr || addRes.stdout)}`)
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
  // Pass a clean copy of `spec.env` without `DSH_ROOM_HOST`/`DSH_ROOM_JOIN` during `--dump-config` / `plugin add`
  const setupEnv = { ...spec.env }
  delete setupEnv['DSH_ROOM_HOST']
  delete setupEnv['DSH_ROOM_JOIN']
  delete setupEnv['DSH_ROOM_TUNNEL']
  ensureProfileAndPlugin(cmd.profile, setupEnv)
  process.stdout.write(`${spec.safeBanner}\n`)

  const child = spawn(dshBin, spec.dshArgs, {
    stdio: 'inherit',
    env: spec.env,
  })
  child.on('exit', code => process.exit(code ?? 0))
}

main().catch((err) => {
  const raw = err instanceof Error ? err.message : String(err)
  process.stderr.write(`[openpals] error: ${stripInviteFragmentForLog(raw)}\n`)
  process.exit(1)
})
