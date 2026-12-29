# Contributing to Veon

Thank you for your interest in contributing to Veon!

## Before You Start

Please read [AGENTS.md](AGENTS.md) for the repository's commit format, Rust modularity guardrails, and security/privacy invariants.

## Development Workflow

1. Fork or branch from `main` with a focused topic branch (`feat/...`, `fix/...`, `docs/...`, `refactor/...`).
2. Keep commits atomic and write commit subjects in imperative English (`type: summary` or `type(scope): summary`).
3. Keep [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md) in sync when user-facing behavior changes.
4. Run verification checks before opening a pull request:

```sh
# Rust workspace
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Desktop frontend
cd apps/desktop
npm ci
npm run typecheck
```

## Pull Requests

- Describe the user-facing problem, approach, and verification steps in the PR description.
- Call out any new SQL migrations under `migrations/` and verify they are backward-compatible with existing data.
- Never commit secrets, personal `.env` files, or local IPC descriptors.

## Licensing of Contributions

By submitting a pull request or other contribution to this repository, you agree that your contribution is licensed under the [Apache License, Version 2.0](LICENSE) in accordance with Section 5 of the license.
