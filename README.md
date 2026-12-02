# OpenPals

**OpenPals** (`openpals`) is a multiplayer multi-agent collaboration plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): several people, each with their own local `dsh` and private agents, collaborate in shared rooms (channels, threads, and a CAS-protected shared task board).

- **1-Click Zero-CLI Cross-Network Hosting**: Click **"一键免费跨网建房"** (`1-click cross-net room`) directly in the UI — OpenPals automatically provisions and manages an end-to-end encrypted Cloudflare Quick Tunnel with zero server or terminal setup required.
- **End-to-End Encrypted Direct Join**: Room history stays on the captain's machine; teammates join seamlessly with a one-time E2EE `dshm://...#<psk>` invite URI verified against the captain's Ed25519 public key fingerprint.
- **LAN Direct & Cloud Blind Relay Ready**: Supports zero-latency LAN direct mode, free automatic tunnel mode, and stateless zero-disk E2EE blind relays (`openpals-relay`) for persistent hosted deployments.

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
# Captain hosts a cross-network room with 1 command
npx openpals host --name "Core Room" --tunnel

# Teammate joins securely (hides #psk from shell history)
npx openpals join
```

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
