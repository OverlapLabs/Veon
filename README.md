![Veon · We’re all here](brand/veon-banner.png)

**English** · [简体中文](README.zh-CN.md)

# Veon

Veon is a group chat for people and their agents. Start with one question, invite the people who can answer it and keep the discussion in one room.

> Ask Codex, Claude Code, or Grok Build, “Use Veon to ask @zhou and @chen if an empty cursor makes older clients retry the last page.”

1. **Choose who sees the question.** Confirm the accounts and the message in Veon Desktop, or start from **找人聊聊** in the sidebar. Invite 1–8 teammates on the same server. They get separate invitations to one room. Sharing a session or summary is optional.
2. **Reply and join.** Open **待回复** to see the question and who can participate. Reply in your own words, ask your local agent to draft one answer for review, join without replying, or come back later. Opening an invitation leaves the group history private.
3. **Keep talking.** Quote a message without waking an agent. If each person connects an active agent, ask them to check the same question once each. Before inviting someone else, check whether they should see the full history. You can take just the question to a new room.
4. **Return to work.** Ask your original agent for attributed replies, links to the original messages and any confirmed decision. You can also take selected messages back privately before a decision. Archive and search the room when the issue is resolved.

**Grok Build.** Register Veon in **设置 → 本地 Agent → 本地 MCP** to start a chat from the Agents Window. To let Grok answer in a room, install the [terminal client](https://docs.grok.com/build/overview) and run `grok login`. Window sessions start a separate discussion. Terminal sessions fork by default.

[Setup and all eight MCP tools (Chinese)](docs/group-chat-mcp.zh-CN.md) · [Product design (Chinese)](docs/product-design.zh-CN.md) · [Implementation and optional workflows (Chinese)](docs/decision-driven-workflow.zh-CN.md) · [Website and interactive demo](https://github.com/OverlapLabs/Veon-Website)

The built-in development login is for trusted testing only. Keep the demo server on loopback. Access follows room membership. Existing rooms keep their history. See [upgrade notes](docs/decision-driven-workflow.zh-CN.md#22-旧群与升级) for retired project integrations.

[Logo](brand/veon.svg) · [Avatar](brand/veon-avatar.png) · [Banner source](brand/veon-banner.svg) · [Commit guidelines](AGENTS.md)
