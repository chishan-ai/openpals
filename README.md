# dsh-multiplayer

A multiplayer plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): several people, each with their own local `dsh` and agents, work together in shared rooms (channels, threads, a shared task board), similar to Raft.build. The captain hosts a room from their own machine with one command; teammates join with an invite.

**Status:** design phase. No code yet. See [docs/](docs/README.md).

## Repository layout

```text
dsh-multiplayer/
├── docs/                 Design documents, research, and review history
├── scripts/              Developer scripts
├── .dsh-commit           DeepSeek Harness commit the design is checked against
└── deepseek-harness/     Local DSH source for reference and testing (git-ignored)
```

Source packages (`packages/protocol`, `packages/host`, `packages/client-ui`, `packages/relay`, `packages/bundle`) will be added when implementation starts; see the [L0 design](docs/design/L0-architecture.md).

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
