# Engineering & Commit Guidelines

## Commit Guidelines

- Write commit subjects and bodies in English by default.
- Use `type: summary` or `type(scope): summary`, starting the summary with an imperative verb (`feat`, `fix`, `docs`, `test`, `refactor`, `chore`).
- Keep commits atomic: complete one focused feature or refactor, verify `cargo fmt`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace`, then commit immediately.
- Never mix `refactor` structural splits with `feat` behavior changes in the same commit.
- Keep [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md) in sync.

## Modularity & Extensibility Guardrails

- **File size**: Keep production code in a single `.rs` file at or below **350 lines** (excluding `#[cfg(test)]`). Split by responsibility into a submodule directory once a file grows past 400 lines.
- **Function size**: Target <= 80 lines per function (Clippy `too_many_lines` enforces <= 100).
- **Zero-compromise Rust hygiene**: Forbid `unsafe`, deny `.unwrap()` / `.expect()` / `dbg!` / `await_holding_lock` in workspace Clippy lints, and avoid `#[allow(...)]` workarounds.
- **Strict acyclic crate graph**:
  - `veon-protocol`: zero IO, single source of truth for wire types, typed IDs, and `ts-rs` bindings.
  - `veon-server` and `veon-bridge` depend on `veon-protocol` and **must never depend on each other**.
  - `veon-daemon` and desktop shells wrap `veon-bridge` thinly without duplicating business logic.
- **Open-Closed extension points (Trait + Registry)**:
  - New local AI agents implement `AgentAdapter` and register in `AdapterRegistry`.
  - New auth mechanisms implement `AuthProvider`.
  - New storage backends or test doubles implement `RoomRepository`.
  - New UI/event consumers subscribe to `BridgeClient` event broadcasts without altering transport internals.
- **Security & privacy invariants**: Source code and raw private chats never leave the local machine; group A2A turns stay strictly Read-Only; all outbound L0 drafts and streamed replies pass through local secret scrubbing.

## Example

```text
docs: update the Veon logo usage guide
```

## Optional Git Template

Run once per clone to show commit reminders in your editor:

```sh
git config --local commit.template .gitmessage
```
