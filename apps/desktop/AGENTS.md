# Veon Desktop UI Agent Guidelines

## Scope

This file adds UI and interaction rules for `apps/desktop`. The product-level source of truth is [`../../docs/ui-ux-system.zh-CN.md`](../../docs/ui-ux-system.zh-CN.md). Follow the repository root `AGENTS.md` for engineering and commit rules.

## Current information architecture

```text
项目
├── 项目列表
└── 当前项目
    ├── 概览
    ├── 路线图
    ├── 工单
    ├── 决策
    ├── 群聊
    └── 项目设置（仅项目负责人）

群聊（默认工作面）
├── 按项目分组 / 独立快速群
├── 已归档
└── 当前房间
    ├── 标题栏与消息流
    ├── 成员（含决策 Agent 与治理）
    ├── 上下文（L0 与检查点）
    └── 决策（含交接回执）

设置
├── 连接与账号
├── 本地 Agent
└── 外观与行为
```

## Non-negotiable UI rules

- Keep the visible navigation depth at three levels or fewer.
- Do not add a top-level navigation item for a future feature that has no usable workflow.
- Put each new feature into the smallest existing level that can explain it.
- Keep one primary task and one primary action in each visible region.
- Keep the room feed in the center work surface. Context drawers stay closed by default and open from the room header.
- Use progressive disclosure for long forms, L0 details, files, and advanced controls.
- Use section headers and disclosure controls for growing lists.
- Keep Agent, project, and session selection in the `Agent → Project → Session` tree.
- Make the mention menu support human members, mounted Agents, and quick-invite local sessions.
- When an Agent mentions a human, pause automatic handoff and surface a clear "提到你" state.
- Render human, Agent, and streaming messages with the same safe Markdown renderer.
- Keep code blocks scrollable and preserve mention highlighting inside Markdown text.
- Keep selected sessions in a separate summary area from available sessions.
- Show ownership, source, privacy, and sync state close to the related object.
- Use labels, counts, badges, and status dots before adding explanatory paragraphs.
- Keep helper text to two lines when possible. Move longer guidance into details or a help surface.
- Reuse existing layout components before creating another sidebar, drawer, or modal.
- Add styles to `src/styles/app.css` and tokens to `src/styles/tokens.css` instead of adding long inline style objects.
- Use token colors. Do not introduce a new hard-coded brand color.
- Every icon-only control needs an accessible name and a tooltip.
- Every new screen needs empty, loading, error, disabled, and success states where applicable.
- Do not change `Veon-Website` while working on the desktop App.

## Required implementation note

Before changing a page, leave a short note in the task or pull request with:

1. The current information architecture
2. The new item and its target level
3. The region's primary task
4. The progressive disclosure choice
5. The states that were added or verified

## Review commands

Run the following from `apps/desktop` before considering a UI change complete:

```bash
npm run build
```

Then review the page in both themes and confirm that the first viewport does not become a wall of text or a flat list of controls.
