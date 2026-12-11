# Documents

## Current design (source of truth)

| Document | Version | Content |
| :--- | :--- | :--- |
| [L0 architecture](design/L0-architecture.md) | v2.9 | Topology, five layers, entry points, connectivity and encryption, agent rules, root-bundle package layout, MVP phases |
| [L1 domain and protocol](design/L1-domain-and-protocol.md) | v6.11 | Identifiers, storage schema, handshake and relay protocol (incl. privacy-safe relay telemetry bounds), sync, domain events, task states, agent identity, mounts and wakeup |
| [L2 interfaces](design/L2-interfaces.md) | v3.17 | Module signatures, root `openpals` bundle layout (`github:` & npm installable), `openpals-relay` telemetry & `/dashboard` endpoints, room tool schemas, console UI components (`BindAgentDialog` / `ExecutionDrawer` / responsive 3-column layout / solo sandbox & invite sharing), P0 plan |
| [Development plan](design/development-plan.md) | v1.2 | P1/P2 scope cut, P0 stub retirement schedule, M0–M7 milestones, and test DoD |
| [Workspace & lifecycle](design/workspace-and-lifecycle.md) | v1.1 | Four-layer decoupling (Room / LocalRepoMount / Agent Identity / Task Worktree), in-room approval, execution drawer, room repo mount UI & `BindAgentDialog` 3-state spec |
| [Conversation & threading](design/conversation-and-threading.md) | v1.0 | Auto-threading for channel `@mention` replies, single-agent thread implicit wakeup, Hub dedup/coalescing, Thread Preview Strip, Smart ThreadPane, and Markdown rendering |
| [Responsive 3-column layout](design/responsive-three-column-layout.md) | v1.0 | Auto-collapse DSH host sidebar on room entry with macOS clearance, mutually exclusive resizable `ContextDrawer` (`RoomInspector` / `ThreadPane`), 3-tier responsive breakpoints, and collapsible slim `RoomSidebar` |
| [Agent detail page](design/agent-detail-page.md) | v1.1 | Agent capability taxonomy & OpenPals tradeoffs, Owner vs Teammate dual-view 5-Tab detail page, Skills (`SKILL.md`) discovery & progressive injection, `MEMORY.md` editor, security modes & protocol extensions |
| [Onboarding & invite sharing](design/onboarding-and-invite-sharing.md) | v1.0 | 1-click local dual-agent sandbox room on `EmptyState`, viral bilingual team invite card copy in `InviteDialog`, and smart `dshm://` URI extraction in `JoinRoomDialog` |
| [Relay telemetry](design/relay-telemetry.md) | v1.1 | Stateless, zero-disk privacy-safe telemetry & built-in `/dashboard` for `openpals-relay` (daily-salted ephemeral HMAC deduplication, `/stats` JSON, `/metrics` Prometheus, token-gated dashboard with npm bot-baseline comparison) |
| [Companion room thread tab](design/companion-room-thread.md) | v1.0 | P2.4 编码会话右侧伴随栏 `RoomThreadTab`：绑定解析、Thread 选择优先级、active-room 约束与显式激活语义 |

Read L0 first, then L1, then L2. When documents disagree, the more detailed one wins (L2 > L1 > L0); fix the others in the same change.

## Operations & Deployment

| Document | Content |
| :--- | :--- |
| [`openpals-relay` deployment guide](../packages/relay/deploy/README.md) | Production deployment for `wss://relay.openpals.dev` (Spaceship DNS, Docker Compose with resource isolation, Caddy TLS, `--trust-proxy` real-IP rate limiting) |

## Research

| Document | Content |
| :--- | :--- |
| [Competitive landscape](research/competitive-landscape.md) | Raft.build, related open-source projects, and existing DSH plugins |
| [Network traversal](research/network-traversal.md) | Options for joining a room across networks; basis for the direct / tunnel / relay design |

These are snapshots from web search on 2026-11-26. Figures such as star counts were not independently verified.

## Review history

Each review describes the version it reviewed; its fixes are already merged into the current design. Kept for the reasoning behind decisions.

| Review | Reviewed |
| :--- | :--- |
| [01 L0 review](reviews/01-L0-review.md) | L0 v1 |
| [02 L1 review](reviews/02-L1-review.md) | L1 v1 |
| [03 L1 second review](reviews/03-L1-second-review.md) | L1 v2 |
| [04 DSH native alignment](reviews/04-dsh-native-alignment.md) | L1 v4 agent identity, discovery, and collaboration |
| [05 L0/L1 fourth review](reviews/05-L0-L1-fourth-review.md) | L0 v2.4, L1 v4/v5 |
| [06 L2 review](reviews/06-L2-review.md) | L2 v1, plus L0/L1/L2 cross-layer consistency |
| [07 L2 second review](reviews/07-L2-second-review.md) | L2 v2, L1 v6.1, L0 v2.6; re-check of review 06 |
| [08 P0 report](reviews/08-P0-report.md) | Live runtime verification of V1–V9 against DSH 0.2.3-alpha.2 & Electron 44; findings merged into L2 v3.1 |
| [09 P1 acceptance report](reviews/09-P1-acceptance-report.md) | P1 MVP end-to-end acceptance (`M0`–`M7`), layered test matrix, security audit, and manual cross-network / Desktop runbooks |

## DeepSeek Harness baseline

The design was checked against DeepSeek Harness commit `4b399c3` (release 0.2.3-alpha.2, 2026-11-22), recorded in [`.dsh-commit`](../.dsh-commit). Source links in these documents point to that commit on GitHub.
