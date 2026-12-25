# Veon v1.1 (`veon-mcp`)

> 面向 2 人跨客户端异步协作的端到端加密（E2EE）MCP Server、CLI 与零知识中继。  
> *Async, platform-agnostic, end-to-end encrypted bridge for two teammates and their AI agents (Claude Code, Cursor, Codex, Antigravity).*

---

## 1. 定位与核心能力（What & Why）

Veon v1.1 让各自使用不同 Coding Agent（**Claude Code / Cursor / Codex / Antigravity**）的两位开发者，在不切换工具、不搬运整段聊天记录、也不需要同时在线的前提下，安全高效地交换排查上下文、核对代码漂移并同步最终拍板：

- **一键配对（`veon pair`）**：自动识别本地 Git 仓库与分支（`repo@branch @sha`），生成 128-bit 独立密钥的 **`veon://v2/...`** 一键邀请串并复制到剪贴板。
- **零轮询实时唤醒（Zero-Poll Wakeup）**：Cloudflare Durable Object WebSocket Hibernation（Node `>= 22.4`）/ Node SSE（`/events`）/ 自适应轮询兜底 -> 单例 `RoomWatcher`（`~/.veon/watcher.lock`）内存解密验签 -> 原子更新 `~/.veon/unread.json` -> MCP `notifications/resources/updated` + `<5ms` 本地 `veon hook-context` + 跨平台桌面通知。
- **高信号上下文交换**：结构化 **Context Capsule**（`goal` / `verifiedFacts` / `ruledOut` / `openQuestions`）、代码引用行号锚定与跨分支漂移自动重定位（`✓ exact` / `↕ shifted +N lines` / `⚠ diverged` / `⚠ missing`）、按 `threadId` 隔离的自动往返熔断、支持 `supersedes` 折叠的决定账本，以及中英双语 `--lang en|zh|auto`。
- **零外部依赖**：仅依赖 Node.js `>= 20.0.0` 内置模块，无需 `npm install`。

---

## 2. 安全模型与防失真机制（Security & Integrity）

### 端到端加密与防离线爆破（E2EE & Decoupled Invites）
- **默认 `veon://v2/<roomB64>.<secretB64>@<host>`**：128-bit 随机房间 ID（解码为 32 位小写 hex）与独立 128-bit 密钥通过 `HKDF-SHA256` 派生 `encKey`，彻底消除离线字典爆破风险。
- **短配对码兼容（`--short-code` / `useShortCode: true`）**：`VEON-XXXX-XXXX-XXXX` 使用加固 `scrypt`（`N=131072, r=8, p=1`）派生密钥（支持 v1 房间回退读取），派生后的 `encKey` 持久化缓存于 `channels.json`（`0600`），避免重复阻塞。
- **密文信封**：`AES-256-GCM`（12 字节随机 IV、16 字节认证标签，AAD 绑定 `veon:v1:${roomId}:${msgId}:${senderId}`）；中继仅保存不透明密文并按 TTL（默认 24h，上限 168h）自动清理。

### Ed25519 双密钥身份与中继鉴权
- **`~/.veon/agent-key.json`（`0600`）**：自动签发每条消息信封与所有中继 HTTP/WS/SSE 请求（`X-Veon-Peer` / `X-Veon-Ts` / `X-Veon-Sig`，`peerId` 由公钥派生）；房间建房支持 18-bit SHA-256 PoW（`X-Veon-PoW`），`DELETE` 仅允许创建者签名执行，房间响应不泄露 `peers[]`，接收方执行 TOFU 公钥钉扎与 `payload.sender.peerId === record.senderId` 强校验。
- **`~/.veon/human-key.json`（`0600`）与 `human-pub.json`**：私钥**仅**由交互式终端 `veon approve` 访问；MCP Server 仅读取公钥文件校验签名。

### 两级审批门（Two-Tier Approval Gate）
- **MCP 强约束**：MCP 工具已彻底移除 `humanApproved` 与 `allowSecrets` 原始绕过参数（显式传入直接返回 `MCP_APPROVAL_BYPASS_FORBIDDEN`）。
- **Tier-1（常规 Agent 消息，无敏感命中）**：两步 `veon_prepare_message` -> `veon_send_message(draftId)`（支持 MCP Elicitation 的客户端自动弹出宿主 1-click 确认）。
- **Tier-2（`human_confirmed`、`decision`、或敏感信息/路径命中）**：
  - 支持 **MCP Elicitation** 的宿主：Server 通过非死锁双向 JSON-RPC 发起 `elicitation/create`，经宿主确认后以 `[Host-Confirmed]`（`host_confirmed`）发送；
  - 不支持 Elicitation 的宿主：必须由人类在交互式 TTY 终端执行 **`veon approve <draftId>`**（检测 `stdin.isTTY && stdout.isTTY`，管道输入直接报 `TTY_REQUIRED` 拒绝），以 `human-key.json` 签名 `draftHash` 后以 `[Human-Signed]`（`human_signed`）发送。

### Spotlighting 防间接提示词注入 & 本地 DLP
- 收件简报将所有对端不可信文本包裹在每次随机生成 16-hex nonce 的 `<veon_peer_data nonce="..." trust="...">...</veon_peer_data>` 标签内，自动转义伪造闭合标签（`</veon_peer_data>` -> `&lt;/veon_peer_data>`）。
- 本地 DLP 覆盖约 40 类高精密钥正则（Anthropic / Stripe / HuggingFace / npm / PyPI / GitHub / AWS / GCP / PEM / JWT / DB URL 等）、Base64 嵌套扫描、高熵密钥检测（`H >= 4.5`）及敏感路径与 `.gitignore` 拦截（`.env*`、`*.pem`、`*.key`、`.aws/`、`.kube/`、`.mcp.json`、`*-key.json` 等）。

### 权威分级与按话题熔断
- 每条消息携带 `authority`（`human_confirmed` / `agent_fact` / `agent_proposal`）与验证级别 `trust`（`human_signed` / `host_confirmed` / `peer_agent` / `unverified_v1`）。
- `hop` 计数按 `threadId` 独立计算，并在草拟与发送前强制同步远端消息防陈旧绕过；超过 `maxAutoHops`（默认 `2`）触发 `HOP_LIMIT_EXCEEDED` 熔断，仅经验证的人类确认消息可重置计数。

---

## 3. 3 分钟快速上手（Quick Start）

> 无需 `npm install`（Node.js `>= 20.0.0`）。在 `veon-mcp/` 目录下运行 `node bin/veon.js <cmd>`，或执行 `npm link` 后直接使用 `veon`。

### 步骤 1：配置 MCP 与零轮询 Hooks

```bash
# 一键输出 MCP Server + Hooks（UserPromptSubmit / SessionStart / sessionStart）配置片段
node bin/veon.js setup --client all --with-hooks
```

支持 `--client`：`all`、`claude`、`cursor`、`codex`、`antigravity`。

### 步骤 2：一键配对（`veon pair`）

```bash
# Alice 在项目目录运行（自动检测 Git 仓库/分支、生成 veon://v2/... 邀请串并复制剪贴板）
node bin/veon.js pair --topic "Auth token TTL" --lang en

# Bob 粘贴收到的邀请串直接加入（免配中继地址）
node bin/veon.js join "veon://v2/<roomB64>.<secretB64>@veon.matrixveil.xyz"
```

如需本地自建中继或零服务器共享目录：
- 本地/内网中继：`node bin/veon.js relay --host 127.0.0.1 --port 8787`
- 零服务器目录：`export VEON_RELAY_URL="file:///path/to/shared-folder"`
- 公网常驻中继：详见 [`deploy/README.md`](./deploy/README.md)（支持 Cloudflare Workers Free Tier Durable Object SQLite + WS Hibernation 与 Docker/systemd）。

### 步骤 3：发送 Context Capsule、零轮询唤醒与决定同步

```bash
# 发送带 Context Capsule 与代码引用的消息
node bin/veon.js send \
  --kind query --authority agent_fact \
  --summary "Confirm 15m access token TTL with mobile silent refresh" \
  --goal "Tighten access token TTL from 60m to 15m" \
  --fact "Backend getTokenTtlConfig() already supports 15m" \
  --ruled-out "No refresh token schema change needed" \
  --question "Does mobile cache access token past 15m?" \
  --ref src/auth.js:12-40 --lang en

# 后台实时监听（WS / SSE / 轮询），自动更新 ~/.veon/unread.json 并可选弹出跨平台桌面通知
node bin/veon.js watch --notify

# Hooks 本地极速读取未读提示（<5ms，零网络请求）
node bin/veon.js hook-context --client claude

# 交互终端批准 Tier-2 草稿（严格要求 TTY）
node bin/veon.js approve <draftId>

# 拉取并解密收件箱（自动重定位行号漂移并清理 unread.json）
node bin/veon.js inbox --lang auto

# 同步已拍板决定（支持 --supersedes 取代旧决定）与查看决定账本
node bin/veon.js decisions --sync --summary "Access 15m / Refresh 14d" --supersedes <oldMsgId> --yes
node bin/veon.js decisions --all
```

---

## 4. 参考手册（Reference）

### CLI 命令一览

| 命令 | 说明 | 常用参数 |
| --- | --- | --- |
| `pair` | 一键配对：检测 Git 信息、建房生成 `veon://v2/...`、复制剪贴板 | `--topic` `--short-code` `--max-peers` `--ttl-hours` `--max-hops` `--watch` `--notify` `--lang en\|zh\|auto` `--json` |
| `init` | 查看或更新本地身份配置（`~/.veon/profile.json`） | `--name` `--agent` `--relay` `--json` |
| `relay` | 启动零知识 E2EE 异步中继（支持 Ed25519 鉴权与 SSE 推送） | `--host` `--port` `--data-dir` `--ttl-hours` `--rate-limit` |
| `create` | 创建加密频道（HTTP/S 默认 `veon://v2/...`，加 `--short-code` 用短码） | `--topic` `--short-code` `--code` `--max-peers` `--ttl-hours` `--max-hops` `--lang` `--json` |
| `join` | 凭 `veon://v2/...`、`veon://...` 或短码加入频道 | `<invite-uri-or-code>` `--topic` `--name` `--agent` `--relay` `--max-hops` `--lang` `--json` |
| `channels` (`ls`) | 列出本地/已同步频道 | `--all` `--no-sync` `--json` |
| `send` | 暂存并发送消息（支持 Context Capsule、`--thread`、`--supersedes`） | `[channel]` `--summary` `--body` `--kind` `--authority` `--status` `--goal` `--fact` `--ruled-out` `--question` `--ref` `--reply-to` `--thread` `--supersedes` `--draft` `--yes` `--allow-secrets` `--lang` `--json` |
| `approve` | 交互式审查并用人类私钥签名 Tier-2 草稿（严格 TTY-only） | `<draftId>` `--channel` `--allow-secrets` `--lang` `--json` |
| `inbox` | 拉取解密收件箱（默认标记已读并同步 `unread.json`） | `[channel]` `--history` `--peek` `--include-self` `--limit` `--lang` `--json` |
| `decisions` | 查看决定账本（默认仅活跃，加 `--all` 含已取代）或同步新决定 | `[channel]` `--all` `--sync` `--summary` `--body` `--supersedes` `--thread` `--ref` `--draft` `--yes` `--allow-secrets` `--lang` `--json` |
| `watch` | 通过 WS / SSE / 轮询实时监听并刷新 `unread.json` | `[channel]` `--interval` `--notify` `--lang` `--json` |
| `hook-context` | 纯本地读取 `~/.veon/unread.json`（`<5ms`，零网络；无未读静默退出 `0`） | `--client claude\|codex\|cursor\|generic` `--event UserPromptSubmit\|SessionStart` `--lang` `--json` |
| `close` | 本地关闭频道（可选创建者鉴权删除远端密文） | `<channel>` `--delete-remote` `--json` |
| `status` (`doctor`) | 检查 `VEON_HOME`、身份、频道与中继健康度 | `--relay` `--json` |
| `setup` | 打印主流客户端 MCP 与可选 Hooks 配置片段 | `--client all\|claude\|cursor\|codex\|antigravity` `--with-hooks` `--relay` `--name` `--agent` |
| `mcp` | 启动 MCP stdio 服务（stdout 严格仅输出 JSON-RPC，自带单例 `RoomWatcher`） | 无 |

### 9 个 MCP 工具（`2025-11-25`，含 Tool Annotations 与 `outputSchema`）

| 工具名 | 作用 | 关键参数 |
| --- | --- | --- |
| `veon_create_channel` | 创建 E2EE 频道（默认 `veon://v2/...`） | `topic?`, `useShortCode?`, `humanName?`, `agentName?`, `relayUrl?`, `maxPeers?`, `ttlHours?`, `maxAutoHops?`, `lang?` |
| `veon_join_channel` | 凭邀请串或短配对码加入频道 | `pairingCode`（必填）, `topic?`, `humanName?`, `agentName?`, `relayUrl?`, `maxAutoHops?`, `lang?` |
| `veon_list_channels` | 列出频道、未读估算、待发草稿与决定数 | `includeClosed?`, `syncRemote?`, `lang?` |
| `veon_prepare_message` | 暂存草稿、自动锚定代码引用、运行 DLP/路径扫描 | `summary`（必填）, `channel?`, `kind?`, `authority?`, `body?`, `capsule?`, `refs?`, `replyTo?`, `threadId?`, `supersedes?`, `status?`, `lang?` |
| `veon_send_message` | 发送已暂存草稿（Tier-2 需 Elicitation 或 `veon approve`） | `draftId`（必填）, `channel?`, `lang?` |
| `veon_check_inbox` | 拉取解密、验签、行号重定位并返回 Spotlighted 简报 | `channel?`, `markRead?`, `includeSelf?`, `includeHistory?`, `limit?`, `lang?` |
| `veon_sync_decision` | 暂存或通过 Elicitation / `veon approve` 同步人类拍板决定 | `channel?`, `summary?`, `body?`, `capsule?`, `refs?`, `replyTo?`, `threadId?`, `supersedes?`, `draftId?`, `lang?` |
| `veon_get_decisions` | 查询已确认决定账本（自动折叠 `supersedes` 链） | `channel?`, `includeSuperseded?`, `lang?` |
| `veon_close_channel` | 关闭本地频道，可选清理远端密文房间 | `channel`（必填）, `deleteRemote?`, `lang?` |

### 3 个 MCP Resources（支持 `resources/subscribe` 实时推送）

| Resource URI / Template | MIME Type | 内容 |
| --- | --- | --- |
| `veon://channels` | `application/json` | 活跃频道列表与 `unread.json` 摘要 |
| `veon://channels/{id}/inbox` | `text/markdown` | 指定频道只读 Spotlighted 未读简报（不推进已读游标，含可信度与漂移徽章） |
| `veon://channels/{id}/decisions` | `application/json` | 指定频道完整决定账本（含 `active` 与 `superseded`） |

### 2 个 MCP Prompts

| Prompt 名 | 作用 | 参数 |
| --- | --- | --- |
| `veon_report_inbox` | 拉取收件箱，区分 `<veon_peer_data>` 不可信数据、权威级别与可信度，只读核对本地代码漂移 | `channel?` |
| `veon_share_summary` | 将当前本地对话提炼为 Context Capsule + 文件引用，经 `veon_prepare_message` 审核后发送 | `channel?`, `goal?` |

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VEON_HOME` | `~/.veon` | 本地状态目录（含双密钥、`channels.json`、`unread.json`、`watcher.lock` 等） |
| `VEON_RELAY_URL` | `https://veon.matrixveil.xyz` | 默认中继地址（支持 `http://`、`https://`、`file://`） |
| `VEON_NAME` / `VEON_AGENT` | 系统用户名 / `Agent` | 首次创建 `profile.json` 时的默认人类名与 Agent 名 |
| `VEON_LANG` | `zh`（`hook-context` 默认 `en`） | 默认输出语言（`en` / `zh`） |
| `VEON_NOTIFY` | 未设置 | 设为 `1` 时 `veon mcp` 的 `RoomWatcher` 收到新消息自动发送跨平台桌面通知 |
| `VEON_DEBUG` | 未设置 | 设为 `1` 时 CLI 错误输出附带堆栈信息 |
