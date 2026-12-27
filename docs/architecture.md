# Veon System Architecture, Boundaries & Rust Engineering Conventions (v1)

> Product repository: [Veon](../README.md) · [简体中文说明](../README.zh-CN.md)

This document defines the v1 system architecture, server/client capability boundaries, and Rust engineering conventions for **Veon** — a real-time group chat that connects developers and their ongoing local AI coding sessions.

---

## 1. Non-Negotiable Architecture Guardrails

1. **Data sovereignty & minimal cloud footprint**: Source repositories, local credentials, and full private AI chat histories **never leave the user's machine**. The server stores only room metadata, human-approved L0 context packets, public group messages (L1), and team decisions.
2. **Absolute human priority**: Whenever any human sends a message or triggers stop, the server immediately aborts active and queued agent turns (`turn.abort`), and the local bridge kills the entire child process group.
3. **Read-only group turns**. Local agents run in a read-only sandbox during group A2A turns, including on-demand L2 code inspection. Only the owner can authorize code changes in their local workspace. A discussion may end without a decision or handoff.
4. **Single-source protocol truth**: All wire frames, domain IDs, and deterministic room state transitions live in `crates/veon-protocol` and export TypeScript bindings via `ts-rs`.

---

## 2. Runtime Topology & Workspace Layout

### 2.1 Unified Authenticated WebSocket Topology

Veon Desktop (Tauri v2) embeds `veon-bridge` directly in Rust and maintains a single outbound TLS WebSocket to `veon-server` (keeping tokens in OS keychain, out of WebView JS). The exact same `veon-bridge` crate is compiled into the standalone `veon-daemon` CLI for remote SSH / headless machines.

During handshake, each connection declares its capabilities:
- Veon Desktop: `["client", "bridge"]`
- Remote `veon-daemon`: `["bridge"]`
- Future Web-only client: `["client"]`

```text
[ Desktop UI (React/TS) ] <-- Tauri IPC --> [ veon-bridge (Rust) ]
                                                     |
                                         TLS WS (client + bridge)
                                                     v
                                          [ veon-server (Axum) ]
                                          |  - Unified WS GW   |
                                          |  - AuthProvider    |
                                          |  - RoomActor (1/rm)|
                                          +---------+----------+
                                                    |
                                              [ PostgreSQL ]
                                                    ^
                                          TLS WS (bridge)
                                                    |
                                         [ veon-daemon (Rust CLI) ]
                                                    |
                                         [ Local Claude / Codex ]
```

### 2.2 Cargo Workspace Structure (Strict Acyclic Dependencies)

```text
veon/
├── Cargo.toml                  # Workspace dependencies & strict Clippy lints
├── rustfmt.toml                # Shared formatting conventions
├── docker-compose.yml          # Local PostgreSQL 17 dev environment
├── migrations/                 # Sequential SQLx PostgreSQL migrations
├── docs/
│   └── architecture.md         # This document
└── crates/
    ├── veon-protocol/          # Zero-IO shared protocol, typed IDs, deterministic RoomEngine, ts-rs exports
    ├── veon-server/            # Axum HTTP + Unified WS Gateway + RoomActor + AuthProvider + PostgreSQL store
    ├── veon-bridge/            # Local session discovery, L0 scrubber, AgentAdapter (Active/Passive), sandbox, write-back
    └── veon-daemon/            # Thin headless CLI wrapping veon-bridge for remote/SSH environments
```

Dependency rules:
- `veon-server` -> `veon-protocol`
- `veon-bridge` -> `veon-protocol`
- `veon-daemon` -> `veon-bridge`, `veon-protocol`
- Future `apps/desktop/src-tauri` -> `veon-bridge`, `veon-protocol`
- **`veon-server` and `veon-bridge` must never depend on each other.**

---

## 3. Server vs. Client Capability Matrix

| Area | `veon-server` (Control Plane) | `veon-bridge` (Local Execution) | Desktop UI (Interaction) | Forbidden Crossing |
| :--- | :--- | :--- | :--- | :--- |
| **Code & Private Chats** | Approved L0 summaries & file citations only | Reads local sessions, runs L2 read-only lookup, scrubs secrets | L0 review & toggleable file pills | Server never reads local files or raw chat logs |
| **Turn Orchestration** | Sole authority: Floor Lock, `@mention` baton, 2-turn circuit breaker, `turn.abort` | Executes `turn.start` on command, streams deltas, kills process group on abort | Shows `1/2`, interrupt input, Stop / Continue +2 | Client never self-schedules public turns |
| **Agent Adapters** | Tool-agnostic (`participant_id`, `adapter_kind`, `capability_mode`) | Implements registered Active adapters and the supported Antigravity read-only shadow path | Shows ownership badges ("Lin's agent") & live/offline dots | Server never couples to local CLI flags or paths |
| **Message Ordering** | Monotonic room `seq`, persistence, `sync_since(last_seq)` | Reconnect backoff, incremental catch-up, local SQLite cache | Renders timeline, tool progress, unread state | Client never invents authoritative `seq` |
| **Decision Write-back** | Stores versioned decisions, emits `DecisionSync` and records participant acknowledgments | Builds local contract and handoff files and attempts session delivery when authorized | Separates human confirmation, file creation, session receipts and verification | Write-back never auto-edits repository source code |

---

## 4. Core Modules

### 4.1 Server (`veon-server`)
1. **Auth & Device Registry**: Pluggable `AuthProvider` trait. M0/M1 ships `DevTokenAuthProvider` (strictly gated by `VEON_AUTH_MODE=dev`) alongside a reserved `GitHubOAuthProvider` interface, plus `devices` registry and short-lived room invite tokens.
2. **Room & Participant Service**: Unified `room_participants` table for humans and agents (`owner_user_id`, `device_id`, `adapter_kind`, `capability_mode`, `status: live | offline | detached`). Disconnecting a device transitions its agents to `offline` without disrupting H2H chat.
3. **`RoomActor` Orchestrator**: One lightweight Tokio task per active room consuming `mpsc::Receiver<RoomCommand>`, wrapping the pure deterministic `RoomEngine` in `veon-protocol`:
   - Strict single-speaker **Floor Lock** with lease timeout.
   - **Zero-randomness scheduling**: explicit `@mention` handoff (baton passing) + default 2-turn budget circuit breaker (`AWAITING_HUMAN`).
   - **Instant human preemption**: any human message aborts the active turn and clears queued turns.
4. **Timeline & L1 Feed**: 4 message kinds (`chat`, `context_card`, `decision`, `system`), `referenced_files`, monotonic `(room_id, seq)` index, lazy delta injection to agents only when granted the floor.
5. **Context & Decision Sync**. The server maintains versioned L0 packets, decision checkpoints and per-participant acknowledgments (`pending`, `delivered`, `adopted`, `rejected` or `failed`).
6. **Unified WS Gateway**: Heartbeats, bounded outbound channels, in-memory streaming relay (`turn.status` / `turn.delta`), atomic persistence on `turn.done`.

### 4.2 Local Engine (`veon-bridge` / `veon-daemon`)
1. **Session Discovery**: Discovers local active sessions (M1: Claude Code & Codex CLI; M2: Cursor & Antigravity).
2. **L0 Extractor & Secret Scrubber**: Extracts concise ~500–800 token L0 drafts and scans all outbound L0/A2A payloads for API keys, private keys, tokens, and `.env` secrets. A2A findings automatically escalate to human approval before publishing.
3. **Dual-Mode `AgentAdapter` Trait**:
   - `Active`: Push-driven headless resume over stdio NDJSON / JSON-RPC (Claude Code, Codex CLI).
   - `Passive`: Pull/MCP or read-only Shadow Runner when an adapter advertises that capability. Antigravity GUI uses a read-only CLI shadow for group turns.
4. **Read-Only L2 Sandbox & Process-Group Guard**: Enforces read-only tool flags, workspace root containment, denied secret paths, status translation (`turn.status` + `referenced_files`), and OS process-group termination on abort/timeout.
5. **Decision Write-back**. The Bridge can rebuild local projections from authorized server records. Under `.veon/rooms/<room_id>/`, `current.md` indexes effective contracts in `decisions/<decision_id>/v<version>.md`. Each participant has a separate `handoffs/<participant_id>/<decision_id>-v<version>.md`. Removing a projection leaves the server record intact.

### 4.3 Decision lifecycle and handoff boundary

**Current behavior.** A draft can reference human or Agent messages and remains editable until an authorized human confirms it. The server retains the proposal, source message IDs, bounded discussion summary, Agent conclusions and file references. A revision supersedes the effective contract only after confirmation. Consensus, participant acknowledgments and verification have separate [protocol fields](../crates/veon-protocol/src/domain/decision.rs).

On confirmation the [room actor](../crates/veon-server/src/actor/decisions.rs) closes the round and emits a sync event for every live or offline Agent, even when the decision contains no assignments. Creating a project work item requires a separate action.

The [manual projection command](../apps/desktop/src-tauri/src/commands_local_ops.rs) writes files. With automatic write-back enabled locally for the room, the [Bridge](../crates/veon-bridge/src/transport/executor.rs) invokes the bound adapter. A `delivered` acknowledgment confirms file creation. The adapter receipt distinguishes the original session, a runtime session, a new conversation and unconfirmed delivery. Adoption is a separate human action. Neither receipt establishes that code changed.

Codex and Claude Code can resume an existing thread for a follow-up. [Antigravity](../crates/veon-bridge/src/runners/antigravity_followup.rs) uses distinct GUI and CLI identifiers. For a GUI binding, it tries to create a new GUI conversation and can fall back to a CLI shadow or a file handoff.

**Proposed workflow.** The [v2 design](decision-driven-workflow.zh-CN.md#45-按需投递与跟踪) makes dispatch explicit. A user can send selected messages once to their own session without creating a shared decision, acknowledgment or workspace file. A confirmed decision can have zero recipients. Team handoffs require an explicit target and the owner's authorization. Only selected assignments participate in delivery tracking. The [acceptance scenarios](decision-driven-workflow.zh-CN.md#8-按用户任务安排交付) cover both one-off discussions and tracked work.

---

## 5. Rust Engineering Conventions

- **Typed IDs**: Newtype wrappers over UUIDv7 (`RoomId`, `UserId`, `DeviceId`, `ParticipantId`, `MessageId`, `TurnRunId`, `DecisionId`, `ContextPacketId`).
- **Wire Envelope**: Versioned `WsEnvelope { v: u8, id: Uuid, event: WsEvent }` with `#[serde(tag = "type", content = "payload", rename_all = "snake_case")]`.
- **Bindings Export**: `cargo test -p veon-protocol export_bindings` regenerates TypeScript types; CI checks for drift.
- **Concurrency**: Prefer `RoomActor` message passing over shared locks. Never hold `std::sync::Mutex` across `.await`; offload blocking file/SQLite I/O via `spawn_blocking`.
- **Errors & Lints**: `thiserror` in library crates, structured protocol error codes at server boundaries. Workspace Clippy denies `unwrap_used`, `expect_used`, `dbg_macro`, and `await_holding_lock` in non-test code.
- **Database**: PostgreSQL 17 + SQLx sequential migrations in `migrations/`, `TIMESTAMPTZ` everywhere, `UNIQUE (room_id, seq)` on `messages`.
- **Observability & Privacy**: `tracing` spans tagged with `room_id`, `turn_run_id`, and `device_id`. Never log source code contents, raw private chats, or credentials.
- **Commits**: Follow [AGENTS.md](../AGENTS.md) (English Conventional Commits; keep English and Chinese READMEs synchronized).

---

## 6. Milestones

- **M0 (Foundation & Protocol)**: Cargo workspace (4 crates), `veon-protocol` + deterministic `RoomEngine` + `ts-rs` bindings, 8-table PostgreSQL migration, `veon-server` WS gateway + `RoomActor` tests, `veon-bridge` traits/scrubber/sandbox + `veon-daemon` CLI skeleton.
- **M1 (2v2 Live Loop)**: Tauri v2 desktop app (React/TS/Vite/Tailwind) embedding `veon-bridge`, real Claude Code + Codex CLI Active adapters, end-to-end 2-human 2-agent alignment and decision sync.
- **M2 (Ecosystem & Remote)**: Standalone `veon-daemon` remote workflow, expanded adapter coverage including a future Cursor integration, server-side routing for 3+ agent rooms, optional draft-approval room policy.
