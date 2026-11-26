# Documents

## Current design (source of truth)

| Document | Version | Content |
| :--- | :--- | :--- |
| [L0 architecture](design/L0-architecture.md) | v2.6 | Topology, five layers, entry points, connectivity and encryption, agent rules, package layout, MVP phases |
| [L1 domain and protocol](design/L1-domain-and-protocol.md) | v6.1 | Identifiers, storage schema, handshake and relay protocol, sync, task states, agent identity and wakeup |
| [L2 interfaces](design/L2-interfaces.md) | v2 | Module signatures, room tool schemas, console UI components, P0 plan |

Read L0 first, then L1, then L2. When documents disagree, the more detailed one wins (L2 > L1 > L0); fix the others in the same change.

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

## DeepSeek Harness baseline

The design was checked against DeepSeek Harness commit `4b399c3` (release 0.2.3-alpha.2, 2026-11-22), recorded in [`.dsh-commit`](../.dsh-commit). Source links in these documents point to that commit on GitHub.
