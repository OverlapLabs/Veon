![Veon · 我们都在](brand/veon-banner.png)

[English](README.md) · **简体中文**

# Veon

Veon 是让人和 Agent 一起讨论的群聊工具。说清找谁、聊什么，大家就能围绕一个问题在同一条消息流里继续聊。

> 在 Codex、Claude Code 或 Grok Build 里说“用 Veon 找 @zhou 和 @chen 聊一下，末页返回空串，旧版会不会一直重试？”

1. **找人聊聊。** 在 Veon 桌面端核对账号与问题，也可以从侧栏「找人聊聊」发起。一次邀请 1 至 8 位同服队友，每人收到独立邀请，大家进入同一个群。带上会话和分享摘要都由本人选择。
2. **回复并加入。** 从「待回复」打开问题，先核对参与范围。可以自己答，请本机 Agent 查一次、审阅后再答，先加入看看，或者稍后回来。打开邀请时还看不到群历史。
3. **在原群继续。** 引用消息不唤醒 Agent。双方各自接入可用的 Agent 后，可以让它们就同一题各核对一次。补人前核对对方是否适合看到全群历史，也可以只带问题另开小群。
4. **回到手头的工作。** 在原会话查询有署名的回复、原文链接和已确认结论。未定论时也能选几条消息，私下「带回我的 Agent」。问题解决后可归档，历史仍可检索。

## Grok Build

- **从 Agents Window 发起群聊。** 在「设置 → 本地 Agent → 本地 MCP」配置 Veon。
- **在群内答题。** 打开「设置 → 本地 Agent → Grok SDK」，输入[用户 API Key](https://grok.com/dashboard/api-keys)，点「临时授权」。Veon 在内存中保留密钥，清除授权或退出应用时移除。安装包内的[官方 SDK Bridge](https://docs.grok.com/build/agents-window/sdk/bridge) 会在所选工作区另开只读讨论，无需安装 CLI。文件工具在本机运行，模型推理由 Grok Build 托管，按账号统计用量。
- **沿用已有终端会话。** [安装 Grok CLI](https://docs.grok.com/build/overview) 并运行 `grok login`。Veon 默认使用会话副本。

## 接入与参考

[接入步骤和 8 个 MCP 工具](docs/group-chat-mcp.zh-CN.md) · [产品设计](docs/product-design.zh-CN.md) · [现有实现与扩展机制](docs/decision-driven-workflow.zh-CN.md) · [官网与交互演示](https://github.com/OverlapLabs/Veon-Website)

内置开发登录仅适合可信环境试用，演示服务请只监听本机。群成员可以继续查看已有群的历史。项目关联已移除，详见[旧群与升级](docs/decision-driven-workflow.zh-CN.md#22-旧群与升级)。

[品牌图标](brand/veon.svg) · [组织头像](brand/veon-avatar.png) · [横幅源文件](brand/veon-banner.svg) · [提交规范](AGENTS.md)
