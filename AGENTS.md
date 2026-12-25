# Engineering & Commit Guidelines · 工程与提交规范

## English

### Commit Guidelines

- Write commit subjects and bodies in English by default.
- Use `type: summary` or `type(scope): summary`. Start the summary with an imperative verb. Choose a type such as `feat`, `fix`, `docs`, `test`, `refactor`, or `chore`.
- Keep commits atomic: complete one small focused feature or refactor, verify `cargo fmt`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace`, then commit immediately.
- Never mix `refactor` structural splits with `feat` behavior changes in the same commit.
- Keep [the English README](README.md) and [the Chinese README](README.zh-CN.md) in sync.

### Modularity & Extensibility Guardrails

- **File size**: Keep production code in a single `.rs` file at or below **350 lines** (excluding `#[cfg(test)]`). Split by responsibility into a submodule directory once a file grows past 400 lines.
- **Function size**: Keep functions concise (target <= 80 lines; Clippy `too_many_lines` enforces <= 100).
- **Zero-compromise Rust hygiene**: Forbid `unsafe`, deny `.unwrap()` / `.expect()` / `dbg!` / `await_holding_lock` in workspace Clippy lints, and avoid `#[allow(...)]` workarounds.
- **Strict acyclic crate graph**:
  - `veon-protocol`: zero IO, single source of truth for wire types, typed IDs, and `ts-rs` bindings.
  - `veon-server` and `veon-bridge` depend on `veon-protocol` and **must never depend on each other**.
  - `veon-daemon` and future desktop shells wrap `veon-bridge` thinly without duplicating business logic.
- **Open-Closed extension points (Trait + Registry)**:
  - New local AI agents implement `AgentAdapter` and register in `AdapterRegistry`.
  - New auth mechanisms implement `AuthProvider`.
  - New storage backends or test doubles implement `RoomRepository`.
  - New client UI/event consumers subscribe to `BridgeClient` event streams without altering transport internals.
- **Security & privacy invariants**: Source code and raw private chats never leave the local machine; group A2A turns stay strictly Read-Only; all outbound L0 drafts and streamed replies pass through local secret scrubbing.

## 简体中文

### 提交规范

- 提交标题和正文默认使用英文。
- 格式为 `type: summary` 或 `type(scope): summary`。摘要用动词原形开头，类型可选 `feat`、`fix`、`docs`、`test`、`refactor` 或 `chore` 等。
- 保持原子提交：每完成一个单一小功能或小重构，跑通 `cargo fmt`、`cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace` 后立即提交。
- `refactor` 结构拆分与 `feat` 新功能严格分 commit，不混装。
- 同步维护[英文 README](README.md) 和[中文 README](README.zh-CN.md)。

### 模块化与可扩展性红线

- **单文件长度**：单个 `.rs` 文件的生产代码（不含 `#[cfg(test)]`）控制在 **350 行以内**；超过 400 行必须按职责拆成子模块目录。
- **单函数长度**：函数尽量精简（目标 <= 80 行，Clippy 硬限 <= 100 行）。
- **零妥协 Rust 基线**：禁用 `unsafe`，Workspace Clippy 禁止非测试代码中的 `.unwrap()` / `.expect()` / `dbg!` / `await_holding_lock`，避免用 `#[allow(...)]` 掩盖问题。
- **严格无环依赖图**：
  - `veon-protocol` 零 IO，是协议帧、强类型 ID 与 `ts-rs` 绑定的唯一真相源；
  - `veon-server` 与 `veon-bridge` 均只依赖 `veon-protocol`，**严禁互相依赖**；
  - `veon-daemon` 与未来桌面端薄包装 `veon-bridge`，不重复写业务逻辑。
- **开闭原则扩展点（Trait + Registry）**：
  - 新增本地 AI 工具：实现 `AgentAdapter` 并注册到 `AdapterRegistry`；
  - 新增认证方式：实现 `AuthProvider`；
  - 新增存储后端/测试替身：实现 `RoomRepository`；
  - 新增桌面 UI 等消费者：订阅 `BridgeClient` 事件广播，不侵入底层传输逻辑。
- **安全与隐私红线**：源码与完整私聊永不出本机；群聊 A2A 严格 Read-Only；所有外发 L0 草稿与流式回复强制经过本地密钥脱敏。

## Example · 示例

```text
docs: update the Veon logo usage guide
```

## Optional Git template · 可选的 Git 提交模板

Run once per clone to show these reminders in the commit editor. 每次克隆后在仓库内执行一次，即可在提交编辑器中看到提示。

```sh
git config --local commit.template .gitmessage
```
