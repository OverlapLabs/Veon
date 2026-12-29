# Veon System Architecture, Boundaries & Rust Engineering Conventions (v1)

> [Veon](../README.md) · [简体中文说明](../README.zh-CN.md) · [Product design (Chinese)](product-design.zh-CN.md)

This document defines the v1 system architecture, server/client capability boundaries, and Rust engineering conventions for **Veon** — a real-time group chat that connects developers and their ongoing local AI coding sessions.

The primary collaboration unit is one room for one feature or issue. A room has one timeline. Quoted replies refer to messages on that timeline, and checkpoints bound the context for successive rounds. Returning selected material to a local session, sealing a round and archiving the room are independent actions. A separate issue starts with a new room, fresh invitations and a new choice of local sessions. Room membership determines access. [Legacy rooms](decision-driven-workflow.zh-CN.md#22-旧群与升级) keep their history and no longer import decisions or evidence from other rooms.

---

## 1. Non-Negotiable Architecture Guardrails

1. **Data boundaries.** Veon keeps private session logs, repository access and model credentials out of the room service. The server receives room metadata, approved L0 context, group messages (L1) and team decisions. Model providers may process prompts and relevant context for inference. Grok Build hosts inference even when the file tools run on the user's machine.
2. **Human priority**. People can add context, queue a follow-up or explicitly stop an Agent. A stop targeting the active turn aborts it and defers the queue. The local bridge terminates the running process group.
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
                                         [ Local Claude / Codex / Grok ]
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
| **Decision Write-back** | Stores versioned decisions and emits `DecisionSync` only for invited participants | Builds local contract and handoff files and attempts session delivery when authorized | Separates human confirmation, file creation, session receipts and verification | Write-back never auto-edits repository source code |

---

## 4. Core Modules

### 4.1 Server (`veon-server`)
1. **Auth & Device Registry**: Pluggable `AuthProvider` trait. M0/M1 ships `DevTokenAuthProvider` (strictly gated by `VEON_AUTH_MODE=dev`) alongside a reserved `GitHubOAuthProvider` interface, plus `devices` registry and short-lived room invite tokens.
2. **Room & Participant Service**: Unified `room_participants` table for humans and agents (`owner_user_id`, `device_id`, `adapter_kind`, `capability_mode`, `status: live | offline | detached`). Disconnecting a device transitions its agents to `offline` without disrupting H2H chat.
3. **`RoomActor` Orchestrator**: One lightweight Tokio task per active room consuming `mpsc::Receiver<RoomCommand>`, wrapping the pure deterministic `RoomEngine` in `veon-protocol`:
   - Strict single-speaker **Floor Lock** with lease timeout.
   - **Zero-randomness scheduling**: explicit `@mention` handoff (baton passing) + default 2-turn budget circuit breaker (`AWAITING_HUMAN`).
   - **Human input during a turn**. A message without an active Agent mention pauses automatic handoff after the current speaker finishes. Explicit Agent mentions queue follow-ups in the [room engine](../crates/veon-protocol/src/orchestrator/mod.rs). The [summary endpoint](../crates/veon-server/src/actor/checkpoints.rs) appends a reviewed note with source sequence numbers without interrupting the current speaker, scheduling mentions or sealing the round.
4. **Timeline & L1 Feed**. The five message kinds are `chat`, `opening_card`, `context_card`, `decision` and `system`. The timeline uses a monotonic `(room_id, seq)` index and records `referenced_files`. Agents receive deltas when granted the floor.
5. **Context & Decision Sync**. The server maintains versioned L0 packets, decision checkpoints and per-participant acknowledgments (`pending`, `delivered`, `adopted`, `rejected` or `failed`).
6. **Unified WS Gateway**: Heartbeats, bounded outbound channels, in-memory streaming relay (`turn.status` / `turn.delta`), atomic persistence on `turn.done`.
7. **Room creation and recovery.** `POST /api/v1/rooms` accepts an optional `creation_id`. The [repository](../crates/veon-server/src/repo_pg/rooms.rs) commits the room and its creator together. A retry with the same creator and request ID resolves to that room. `GET /api/v1/rooms/creations/{creation_id}` looks up the signed-in creator's result and returns a snapshot or null. The server rejects obsolete binding fields and has no project routes. SQLx migrations and historical rows remain intact.

**Group invitations.** A [dispatch](../crates/veon-server/src/http_rooms/calls/create.rs) stores one opening and up to eight independent invitations with the room. A creator-scoped ID and a digest of the reviewed request prevent retries from changing the question or recipients. [First replies](../crates/veon-server/src/http_rooms/calls/reviewed.rs) use the invitation ID as the message ID. Admission and publication can succeed separately. The desktop checks the author, content, original message and receipt before confirming delivery. Access to the room timeline requires current membership.

### 4.2 Local Engine (`veon-bridge` / `veon-daemon`)
1. **Session Discovery**: Discovers local sessions for Claude Code, Codex, Antigravity and Grok Build.
2. **L0 Extractor & Secret Scrubber**: Extracts concise ~500–800 token L0 drafts and scans all outbound L0/A2A payloads for API keys, private keys, tokens, and `.env` secrets. A2A findings automatically escalate to human approval before publishing.
3. **Dual-Mode `AgentAdapter` Trait**:
   - `Active` adapters use stdio NDJSON or JSON-RPC for Claude Code, Codex CLI and Grok Build CLI. Grok Build also supports local Connect RPC through its SDK Bridge.
   - `Passive`: Pull/MCP or read-only Shadow Runner when an adapter advertises that capability. Antigravity GUI uses a read-only CLI shadow for group turns.
4. **Read-Only L2 Sandbox & Process-Group Guard**: Enforces read-only tool flags, workspace root containment, denied secret paths, status translation (`turn.status` + `referenced_files`), and OS process-group termination on abort/timeout.
5. **Decision Write-back**. The Bridge can rebuild local projections from authorized server records. Under `.veon/rooms/<room_id>/`, `current.md` indexes effective contracts in `decisions/<decision_id>/v<version>.md`. Each participant has a separate `handoffs/<participant_id>/<decision_id>-v<version>.md`. Removing a projection leaves the server record intact.
6. **Reconnection.** The [Bridge client](../crates/veon-bridge/src/transport/client.rs) restores subscriptions with the last saved room cursors while keeping the bounded send queue available for live changes and heartbeats. The [reconnect test](../crates/veon-bridge/src/transport/client/tests/reconnect.rs) covers more rooms than the queue can hold. The desktop [scopes workspace state](../apps/desktop/src/utils/workspaceIdentity.ts) to the server, device and authenticated user. While disconnected, the login surface removes the chat editors from the DOM. Their unsaved values stay in memory until the same identity resumes, the user signs out, the identity changes or the window closes.

**Local MCP.** The [stdio server](../crates/veon-daemon/src/commands/mcp.rs) talks to the signed-in desktop over authenticated loopback HTTP. [Review requests](../apps/desktop/src-tauri/src/local_ipc_bridge/confirm.rs) bind to the connection, account and destination. Aliases and originating session links are scoped to the server and user. The desktop keeps invitation drafts locally until expiry or completion. A [private check](../crates/veon-bridge/src/private_check.rs) returns an editable draft. Publishing it creates a one-time attribution without a live session binding. Paired checks require two separately mounted active Agents.

**Grok Build in a room.** A user can start a discussion from the room's Agent picker. Leaving the workspace blank runs Grok in an isolated empty directory with file tools disabled. Choosing a workspace enables read-only checks. The [adapter](../crates/veon-bridge/src/runners/grok/mod.rs) reads index metadata from `~/.grok/sessions` and `~/.grok/agent-host-daemon`. Selecting an Agents Window starts a separate discussion in the chosen workspace. Veon cannot read that window's conversation or the desktop app's private login. MCP registration lets the user start a group or pull results from the original window independently.

**Runtime selection.** New discussions and window selections prefer the authorized [Grok Build SDK Bridge](https://docs.grok.com/build/agents-window/sdk/bridge). A signed-in `grok` CLI also works when SDK access is unavailable. Existing terminal sessions, private checks, session summaries and direct delivery to original terminals require the CLI. CLI forks must return a new UUID. Resumes must match the saved runtime and ID. Failed SDK turns do not retry through the CLI.

**Browser sign-in.** When the user chooses **登录 Grok Build**, the bundled helper calls the official TypeScript SDK's [`Cursor.auth.login()`](https://docs.grok.com/build/agents-window/sdk/typescript#cursorauth). Browser approval issues a user key named `Veon` with a default lifetime of 90 days. The [Rust login handler](../crates/veon-bridge/src/runners/grok/sdk/browser.rs) receives the grant over a private child-process pipe and stores only the key and expiry in `~/.veon/grok/auth.json`. Unix permissions are `0700` for the directory and `0600` for the file. Users can sign in again after expiry. Signing out removes Veon's local grant. It leaves provider-side revocation to the user and preserves local discussion state.

**Credential selection.** The [SDK adapter](../crates/veon-bridge/src/runners/grok/sdk/access.rs) checks the in-memory session key, `VEON_GROK_API_KEY`, `CURSOR_API_KEY` and the unexpired Veon browser grant in that order. An optional manually entered key is checked with `Me` in a temporary directory before use. Status reports availability, connection state and credential source without exposing the key. The SDK accepts user or service account keys. Team Admin API keys are unsupported.

**SDK turns.** The [local process](../crates/veon-bridge/src/runners/grok/sdk/transport.rs) listens on loopback and authenticates `sdk.v1` Connect requests with a per-process bearer token. The provider API key is separate. The adapter checks `ListModels` and selects Grok Build Router in Balance mode when the account allows it. Otherwise it uses the service’s Auto selection. Each create or resume reapplies the room's tool restrictions. With a workspace, only `read`, `grep`, `glob` and `ls` are available. Project and user MCP servers stay disabled. The [stream parser](../crates/veon-bridge/src/runners/grok/sdk/stream.rs) checks agent and run IDs and successful completion before sending the final text through Veon's outbound checks. Tool output and reasoning stay out of the room. [Grok Build](https://docs.grok.com/build/agents-window/sdk/typescript) handles inference and usage accounting.

**Desktop packaging.** In `apps/desktop`, `npm run tauri -- build` runs the [sidecar preparation script](../apps/desktop/scripts/sidecars.mjs). Tauri bundles `veon-grok-login`, [`cursor-sdk-bridge` v1.7.0](https://github.com/cursor/sdk-bridge/releases/tag/v1.7.0) and `veon-daemon`. The SDK archive is verified against the pinned SHA-256 for its platform. The compiled login helper includes its runtime, so users need no Node.js, Bun or Grok CLI installation. Cross-builds require a target-specific helper via `VEON_GROK_LOGIN_BIN`.

**Local builds.** Development builds skip sidecar preparation. Run `npm run tauri -- --prepare-only` to stage the binaries. Set `VEON_GROK_LOGIN_BIN` and `VEON_GROK_SDK_BIN` to the absolute paths of the trusted helper and bridge when launching a development build. Otherwise Veon looks next to the running executable. For offline builds, cache the npm dependencies and SDK archive first. `VEON_SDK_BRIDGE_ARCHIVE` and `VEON_DAEMON_BIN` can supply the original archive and a prebuilt daemon. See the [build instructions](group-chat-mcp.zh-CN.md#从源码打包-grok-sdk-bridge).

### 4.3 Decision lifecycle and handoff boundary

**Current behavior.** A draft can reference human or Agent messages and remains editable until an authorized human confirms it. The server retains the proposal, source message IDs, bounded discussion summary, Agent conclusions and file references. A revision supersedes the effective contract only after confirmation. Consensus, participant acknowledgments and verification have separate [protocol fields](../crates/veon-protocol/src/domain/decision.rs).

**Private follow-up.** A user can leave a conversation, save a summary, or take selected messages, a note or a decision to their own session. The [desktop command](../apps/desktop/src-tauri/src/commands_handoff.rs) rechecks the room and any referenced decision. The [Bridge](../crates/veon-bridge/src/transport/local_handoff.rs) checks the local binding and records a per-request receipt. It attempts a single read-only turn on the original Codex, Claude Code or Grok Build CLI thread. This path creates no team acknowledgment, workspace projection or work item. When delivery is uncertain, check the original conversation before retrying. The browser offers manual copying.

**Decision synthesis.** The first Agent to join is the default. A room owner or DRI can change the choice. When the selected Agent is a locally bound, available Codex, the [synthesizer](../crates/veon-bridge/src/synthesizer/runner.rs) uses an isolated read-only process with [scoped inputs](../crates/veon-bridge/src/synthesizer/sources.rs). Otherwise, or if the attempt fails, local rules generate the draft. The recorded provenance identifies the method used.

**Draft concurrency.** An optional `creation_id` on the first save supplies the decision primary key. An identical retry can recover a first revision by the same author in the same room, including signatures received since the first save. The [draft handler](../crates/veon-server/src/actor/drafts.rs) requires edits to use `decision_id` and checks the supplied `expected_revision`. A [DraftWrite](../crates/veon-server/src/repo_pg_decisions/write.rs) compares the prior draft revision, signatures and discussion position under a row lock before updating. Confirmation checks the stored draft and preserves concurrent approvals or rejects the stale transaction. It commits the replacement, checkpoint, message and invitations together.

**Uncertain submissions.** The [desktop reconciliation step](../apps/desktop/src/utils/draftRecovery.ts) reads a room snapshot and checks the record ID and terms. Approval requires the user's signature on the reviewed revision. Publication also checks the confirming user, emergency override and recipient set. The UI can recover an already published record without issuing another invitation. If only the draft was saved, the user confirms again before publication. An unchanged draft can be confirmed directly using its reviewed revision and the reader's current discussion position.

**Confirmation and invitations.** The [room actor](../crates/veon-server/src/actor/decisions.rs) validates every requested participant and assignment owner before superseding a version or sealing the round. An omitted or empty `handoff_participant_ids` list means zero invitations. Each distinct invited Agent gets one acknowledgment and one `DecisionSync` covering its assignments. The desktop [groups receipts by owner](../apps/desktop/src/utils/handoffSignoffs.ts) for each revision. One explicit adoption from any of that person’s invited sessions satisfies their sign-off. All other session receipts and delivery targets remain unchanged. A confirmed revision becomes part of the room baseline regardless of invitation count. The Bridge scopes prompt context and local decision files to this room.

**Local delivery.** Manual acceptance records the person's choice. Copying, [writing local files](../apps/desktop/src-tauri/src/commands_local_ops.rs) and sending to a session are separate operations. If the owner enables automatic write-back for the room, a [fresh invitation](../crates/veon-bridge/src/transport/automatic.rs) triggers file creation and an attempt to deliver to the original session. Reconnecting can restore files without replaying a turn. A `delivered` receipt confirms file creation. The detail code identifies the session outcome. Older codes for runtime or new sessions remain readable. Delivery, adoption and verification are independent.

**Upgrade order.** Back up PostgreSQL and upgrade the server through [0028](../migrations/0028_grok_build.sql) before rolling out the desktop and daemon. Migration 0028 permits Grok Build participants (`grok_build`). Migrations 0023–0027 add personal invitations, opening cards, invitation history, dispatch receipts and reply anchors. Migration [0019](../migrations/0019_room_creation_requests.sql) adds a nullable room creation ID and a unique index scoped to its creator. Draft creation uses the existing decision key. Servers from before [0013](../migrations/0013_message_decision_id.sql) may still invite every Agent. New decision messages reference the exact revision with a room-scoped foreign key. Older messages retain a null reference.

**Scope.** The [product scenarios](product-design.zh-CN.md#怎么判断设计有效) focus on small groups taking the right context back to their own sessions. The [implementation notes](decision-driven-workflow.zh-CN.md#45-按需投递与跟踪) and [regression scenarios](decision-driven-workflow.zh-CN.md#8-回归场景与扩展方案) also cover directed handoffs and recovery after reconnecting.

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
