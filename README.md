# dsh-multiplayer

A multiplayer plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): several people, each with their own local `dsh` and agents, work together in shared rooms (channels, threads, a shared task board), similar to Raft.build. The captain hosts a room from their own machine with one command; teammates join with an invite.

**Status:** P0 technical verification passed (`V1`–`V9` verified against `@deepseek-ai/dsh@0.2.3-alpha.2` & Electron 44). Ready for P1 implementation. See [docs/](docs/README.md) and [08-P0-report.md](docs/reviews/08-P0-report.md).

## Repository layout

```text
dsh-multiplayer/
├── docs/                 Design documents, research, and review/verification history
├── packages/
│   ├── protocol/         @dsh-multiplayer/protocol (shared types, Zod frames, /node crypto)
│   ├── host/             @dsh-multiplayer/host (DSH Host service, compat.ts, hub-worker, SQLite)
│   ├── client-ui/        @dsh-multiplayer/client-ui (browser module-loader bundle)
│   ├── relay/            @dsh-multiplayer/relay (stateless E2EE blind relay)
│   └── bundle/           dsh-multiplayer (cordis.patch.yml + CLI launcher)
├── tests/                Automated contract & integration tests (Vitest)
├── scripts/              Setup and live Web / Electron E2E verification scripts
├── .dsh-commit           DeepSeek Harness commit the design is checked against
└── deepseek-harness/     Local DSH source for reference and testing (git-ignored)
```

## Development & testing

Provision the local verification toolchain (`.tools/`, git-ignored) and run checks:

```sh
./scripts/setup-dev-tools.sh
PATH="$PWD/.tools/node/bin:$PATH" pnpm run build
PATH="$PWD/.tools/node/bin:$PATH" pnpm run typecheck
PATH="$PWD/.tools/node/bin:$PATH" pnpm test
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
