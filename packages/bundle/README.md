# OpenPals (`openpals`)

[![npm version](https://img.shields.io/npm/v/openpals.svg)](https://www.npmjs.com/package/openpals)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/chishan-ai/openpals/blob/main/LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-0.2.2%2B-10b981.svg)](https://github.com/deepseek-ai/deepseek-harness)

**Local-first, end-to-end encrypted multiplayer multi-agent rooms for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**

Turn single-player AI coding into shared E2EE rooms where teammates bring their own local `dsh` agents — shared channels, threads, CAS task board, isolated per-task Git worktrees, persistent local `MEMORY.md` & `SKILL.md` profiles, machine-owner tool approvals, and a 6-hop auto circuit breaker. Zero servers, zero native C++ build dependencies, MIT licensed.

- Full docs, comparison table & demo GIF: [github.com/chishan-ai/openpals](https://github.com/chishan-ai/openpals) · [简体中文说明](https://github.com/chishan-ai/openpals/blob/main/README.zh.md)

## Install into DeepSeek Harness

### DSH Desktop / Web UI (Recommended — No CLI)
1. Open **Plugins → Add plugin** (or **Plugin Market / Discover**).
2. Enter **`openpals`** *(mainland China users can switch Registry to a China npm mirror)*, click **Install**, then **Enable now**.
3. Open **OpenPals** in the left sidebar — click **Try dual-agent demo** on the welcome screen to test solo in 10 seconds, or create a cross-network room and copy a team invite card.

### DSH Web CLI
```sh
dsh plugin --profile web add openpals
dsh web
```

### Standalone Launcher (`npx`)
```sh
# Host a persistent cross-network room via the official E2EE blind relay
npx openpals host --name "Core Room" --relay wss://relay.openpals.dev

# Or use Cloudflare Quick Tunnel as an optional zero-relay fallback
npx openpals host --name "Core Room" --tunnel

# Teammate joins securely (hides #psk from shell history)
npx openpals join
```
