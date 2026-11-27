# dsh-multiplayer

A multiplayer plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): several people, each with their own local `dsh` and private agents, collaborate in shared rooms (channels, threads, and a CAS-protected shared task board), similar to Raft.build. The captain hosts a room from their own machine with one command; teammates join with an E2EE invite URI and verify a 6-digit SAS pairing code.

**Status:** P1 MVP complete (`M0`–`M7` delivered and verified against `@deepseek-ai/dsh@0.2.3-alpha.2` & Electron 44). See [docs/](docs/README.md) and [09-P1-acceptance-report.md](docs/reviews/09-P1-acceptance-report.md).

## Quick start

```sh
# 1. Optional: start a stateless E2EE blind relay for cross-NAT rooms
node ./packages/relay/bin/relay.js --host 0.0.0.0 --port 8787

# 2. Captain hosts a room (auto-installs plugin into the target DSH profile on first run)
node ./packages/bundle/bin/cli.js host --name "Core Room" --relay ws://127.0.0.1:8787

# 3. Teammate joins (reads `dshm://...#<psk>` securely from stdin without leaking `#psk` in `ps`/history)
node ./packages/bundle/bin/cli.js join
```

Or install directly into an existing DSH profile (`web` or `desktop`) and use the **Rooms (`团队房间`)** sidebar view or `/room` slash commands:

```sh
dsh plugin --profile web add ./packages/bundle
```

## Repository layout

```text
dsh-multiplayer/
├── docs/                 Design documents, research, and review/verification history
├── packages/
│   ├── protocol/         @dsh-multiplayer/protocol (shared types, Zod frames, /node E2EE crypto)
│   ├── host/             @dsh-multiplayer/host (RoomManager, RoomHub, hub-worker, AgentBridge, BrowserChannel)
│   ├── client-ui/        @dsh-multiplayer/client-ui (React Room workspace UI + zh/en i18n)
│   ├── relay/            @dsh-multiplayer/relay (stateless zero-disk E2EE blind relay)
│   └── bundle/           dsh-multiplayer (cordis.patch.yml + CLI launcher)
├── tests/                Automated contract, unit, and multi-instance integration tests (Vitest)
├── scripts/              Setup and live Web / Multi-instance E2E / Electron 44 verification scripts
├── .dsh-commit           DeepSeek Harness commit the design is checked against
└── deepseek-harness/     Local DSH source for reference and testing (git-ignored)
```

## Development & testing

Provision the local verification toolchain (`.tools/`, git-ignored) and run all checks:

```sh
./scripts/setup-dev-tools.sh --with-electron
PATH="$PWD/.tools/node/bin:$PATH" pnpm run build
PATH="$PWD/.tools/node/bin:$PATH" pnpm run typecheck
PATH="$PWD/.tools/node/bin:$PATH" pnpm test

# Live browser & Desktop E2E verification (T3)
PATH="$PWD/.tools/node/bin:$PATH" node scripts/verify-m6-ui-playwright.mjs
PATH="$PWD/.tools/node/bin:$PATH" node scripts/verify-p1-multiplayer-e2e.mjs
PATH="$PWD/.tools/node/bin:$PATH" node scripts/verify-p1-electron.mjs
```

## Local DeepSeek Harness checkout

The DSH source is not committed. To create or update it at the pinned commit:

```sh
./scripts/setup-dsh.sh
```

## Git conventions

- `main` is the only long-lived branch. Work happens on short-lived branches (`docs/...`, `feat/...`, `fix/...`) merged back into `main`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `docs:`, `feat:`, `fix:`, `chore:`, `refactor:`, `test:`.
- When a design document changes meaningfully, bump its version in the document header.
- When the design is re-checked against a newer DSH release, update `.dsh-commit` in the same commit.
