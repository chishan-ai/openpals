# OpenPals

**OpenPals** (`openpals`) is a multiplayer multi-agent collaboration plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): several people, each with their own local `dsh` and private agents, collaborate in shared rooms (channels, threads, and a CAS-protected shared task board).

- **1-Click Zero-CLI Cross-Network Hosting**: Click **"一键云端跨网建房"** (`1-click cloud cross-net room`) directly in the UI — connects through the official stateless E2EE blind relay (`wss://relay.openpals.dev`) with persistent room links and zero server or terminal setup required.
- **End-to-End Encrypted Direct Join**: Room history stays on the captain's machine; teammates join seamlessly with a one-time E2EE `dshm://...#<psk>` invite URI verified against the captain's Ed25519 public key fingerprint.
- **Self-Hosted Relay, LAN Direct & Tunnel Fallback**: Supports zero-latency LAN direct mode, self-hosted stateless E2EE blind relays (`openpals-relay`, see [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md)), and Cloudflare Quick Tunnel (`--tunnel`) as an optional zero-relay fallback.

## Install into DeepSeek Harness

### Option A: Zero-CLI (inside DeepSeek Harness Web or Desktop)
Ask your DeepSeek Harness agent in chat:
> Install the `openpals` bundle plugin from npm

Or install via the Plugins panel. OpenPals mounts immediately in the left sidebar (**OpenPals**) without restarting.

### Option B: DSH CLI
```sh
dsh plugin --profile web add openpals
dsh --profile web
```

### Option C: Standalone Launcher (`npx`)
```sh
# Captain hosts a persistent cross-network room via the official blind relay
npx openpals host --name "Core Room" --relay wss://relay.openpals.dev

# Or use Cloudflare Quick Tunnel as an optional zero-relay fallback
npx openpals host --name "Core Room" --tunnel

# Teammate joins securely (hides #psk from shell history)
npx openpals join
```

## Self-Hosting `openpals-relay`

`openpals-relay` is a stateless, zero-disk E2EE ciphertext forwarder (`packages/relay`):

```sh
# Standalone (direct or behind Caddy/Nginx with --trust-proxy)
npx openpals-relay --host 0.0.0.0 --port 8788 --trust-proxy
```

For production Docker + Caddy TLS deployment (including resource limits and real-IP rate-limiting behind a reverse proxy), see [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md).

## Repository layout

```text
OpenPals/
├── docs/                 Design documents, research, and review/verification history
├── packages/
│   ├── protocol/         openpals-protocol (shared types, Zod frames, /node E2EE crypto)
│   ├── host/             openpals-host (RoomManager, RoomHub, hub-worker, AgentBridge, BrowserChannel, CloudflaredQuickTunnelManager)
│   ├── client-ui/        openpals-client-ui (React OpenPals workspace UI + zh/en i18n)
│   ├── relay/            openpals-relay (stateless zero-disk E2EE blind relay)
│   └── bundle/           openpals (cordis.patch.yml + CLI launcher)
├── tests/                Automated contract, unit, and multi-instance integration tests (Vitest)
├── scripts/              Setup and live Web / Multi-instance E2E / Electron 44 verification scripts
└── .dsh-commit           DeepSeek Harness commit the design is checked against
```

## Development & Publishing

```sh
./scripts/setup-dev-tools.sh --with-electron
pnpm install
pnpm run build
pnpm run typecheck
pnpm test

# Publish all OpenPals packages to npm (after running `npm login`)
pnpm run release:npm
```
