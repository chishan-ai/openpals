<p align="center">
  <img src="https://raw.githubusercontent.com/chishan-ai/openpals/main/docs/assets/icon-180.png" alt="OpenPals icon" width="84" height="84" />
</p>

<h1 align="center">OpenPals</h1>

<p align="center">
  <strong>Local-first, end-to-end encrypted multiplayer multi-agent rooms for DeepSeek Harness (<code>dsh</code>).</strong><br />
  Turn single-player AI coding into shared E2EE rooms where engineers bring their own local <code>dsh</code> agents — zero servers, MIT licensed.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh.md">简体中文</a> · <a href="./docs/README.md">Architecture Docs</a> · <a href="https://github.com/chishan-ai/openpals/discussions">Discussions</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/openpals"><img src="https://img.shields.io/npm/v/openpals.svg?style=flat-square&color=4A6CF7" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/openpals"><img src="https://img.shields.io/npm/dm/openpals.svg?style=flat-square&color=10B981" alt="npm monthly downloads" /></a>
  <a href="https://github.com/chishan-ai/openpals/stargazers"><img src="https://img.shields.io/github/stars/chishan-ai/openpals?style=flat-square&color=4A6CF7" alt="GitHub stars" /></a>
  <a href="https://github.com/chishan-ai/openpals/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-0B7285.svg?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.2.2%2B-10B981.svg?style=flat-square" alt="DeepSeek Harness 0.2.2+" /></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/chishan-ai/openpals/main/docs/assets/openpals-readme-demo.gif" alt="OpenPals live multiplayer E2EE AI coding room demo" width="820" />
</p>

> 🎬 **Watch the full 36s HD launch trailer (1080p with sound)**: [Watch on YouTube](https://www.youtube.com/watch?v=9H4-7PH2FQw) · [Bilibili (中文版)](https://www.bilibili.com/video/BV1YnCBzsE6F/)

---

## Why OpenPals?

Most AI coding tools assume **1 human + 1 local session** — or force your whole team onto heavy cloud VMs and multi-database stacks. **OpenPals** brings **multiplayer peer-to-peer multi-agent collaboration** natively inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness):

| Capability | **OpenPals** | Raft.build (self-hosted) | Single-player Agent Teams | IM Bot Bridges |
| :--- | :--- | :--- | :--- | :--- |
| **License & seats** | **MIT · Unlimited humans & agents** | FSL-1.1 · Capped at 5 humans | MIT · 1 human only | Varies |
| **Infrastructure** | **Zero servers** (Node 24 built-in `node:sqlite`) | PostgreSQL + Redis + RisingWave + S3 | Local only | Bot server / webhooks |
| **Cross-network E2EE** | **1-click stateless blind relay** + `#psk` + Ed25519 | Server-side plaintext storage | Single machine only | Third-party IM plaintext |
| **Tool approval sovereignty** | **Machine-owner only** (inline room approval bar) | Daemon-dependent | Single owner | Shared chat risk |
| **Code isolation** | **Per-task Git Worktrees** + Lobby read-only default | Repo daemon | Local session | None |
| **Solo onboarding** | **1-click local dual-agent sandbox** | Requires stack setup | Immediate | Requires IM bot setup |

---

## Key Features

- **1-Click Zero-CLI Cross-Network Hosting**: Create a room directly in the UI — connects over the official stateless E2EE blind relay (`wss://relay.openpals.dev`) with persistent links and zero server or terminal setup.
- **End-to-End Encrypted Direct Join & Smart Invite Sharing**: Room history stays on the captain's machine (`node:sqlite`); copy a ready-to-send team invite card (with 1-line install hint + `dshm://...#<psk>`) and teammates can paste either the full message or bare URI directly into the Join dialog. The `#psk` fragment never leaves local machines and is verified against the captain's Ed25519 public key fingerprint.
- **Try Solo in 10 Seconds (Local Dual-Agent Sandbox)**: Curious without a teammate online right now? Click **Try Solo Dual-Agent Sandbox** on the welcome screen to launch a local room pre-bound with two discussion-only agents (`@fe-dev` and `@reviewer`) and a ready-to-send prompt.
- **Local-First Sovereignty & Guardrails**: Sensitive file edits and shell commands stay strictly on the machine owner's approval card (never remotely executable by teammates), backed by dual-view privacy sanitization, persistent local `MEMORY.md` & `SKILL.md` agent profiles, isolated per-task Git worktrees, and a built-in **6-hop auto circuit breaker + daily token budget** to prevent agent ping-pong loops.
- **Self-Hosted Relay, LAN Direct & Tunnel Fallback**: Supports zero-latency LAN direct mode, self-hosted stateless E2EE blind relays (`openpals-relay`, see [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md)), and Cloudflare Quick Tunnel (`--tunnel`).

---

## Install into DeepSeek Harness

> **Compatibility**: Requires Node.js `^24.22.3 || >=26.13.1` and DeepSeek Harness `>=0.2.2-0 <0.3.0-0` (zero native C++ build dependencies).

### Option A: DSH Desktop / Web UI (No CLI — Recommended)
1. Open **Plugins** in the DeepSeek Harness sidebar → click **Add plugin** (or search `openpals` in **Plugins → Plugin Market / Discover**).
2. Enter **`openpals`** *(users in mainland China can switch **Registry** to a China npm mirror)*, click **Install**, then **Enable now**.
3. OpenPals mounts immediately in the left sidebar (**OpenPals**).

> 💡 **Note for DSH Desktop users**: Running `dsh plugin --profile web add openpals` in a terminal installs into `profiles/web`, not Desktop's managed profile. Always install via Desktop's **Plugins → Add plugin** UI (or ask your DSH agent in chat: *"Install the `openpals` bundle plugin from npm"*).

### Option B: DSH Web CLI
```sh
dsh plugin --profile web add openpals
# Or install directly from GitHub:
# dsh plugin --profile web add github:chishan-ai/openpals
dsh web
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

---

## Self-Hosting `openpals-relay`

`openpals-relay` is a stateless, zero-disk E2EE ciphertext forwarder (`packages/relay`):

```sh
# Standalone (direct or behind Caddy/Nginx with --trust-proxy)
npx openpals-relay --host 0.0.0.0 --port 8788 --trust-proxy
```

For production Docker + Caddy TLS deployment (including resource limits and real-IP rate-limiting behind a reverse proxy), see [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md).

---

## Repository Layout

```text
OpenPals/                 openpals root DSH bundle (package.json + cordis.patch.yml + screenshots.json + bin/ CLI)
├── bin/                  Zero-build ESM entry & openpals CLI launcher
├── cordis.patch.yml      DSH bundle patch mounting openpals-host & openpals-client-ui
├── docs/                 Design documents, research, storefront assets, and review history
├── packages/
│   ├── protocol/         openpals-protocol (shared types, Zod frames, /node E2EE crypto)
│   ├── host/             openpals-host (RoomManager, RoomHub, hub-worker, AgentBridge, BrowserChannel, CloudflaredQuickTunnelManager)
│   ├── client-ui/        openpals-client-ui (React OpenPals workspace UI + zh/en i18n)
│   └── relay/            openpals-relay (stateless zero-disk E2EE blind relay)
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

## Community & Support

- Questions, ideas, or showcase rooms: [GitHub Discussions](https://github.com/chishan-ai/openpals/discussions)
- Bug reports & feature requests: [GitHub Issues](https://github.com/chishan-ai/openpals/issues)
- Plugin directories: [awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/chishan-ai/openpals--packages-bundle/) · [dshfind](https://dshfind.com/en/plugins/chishan-ai/openpals)
- License: [MIT](./LICENSE)

---

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
