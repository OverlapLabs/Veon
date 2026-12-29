# 在 Codex、Claude Code 或 Grok Build 里用 Veon 聊一件事

**最短路径**是在原会话说“用 Veon 找 @zhou 和 @chen 聊聊，翻到最后一页返回空串时，旧版会一直重试吗？”在 Veon 桌面端核对两人的账号和问题，点「发给 2 人」。对方在「待回复」写下答案，点「回复并加入」，你们就能在同一条消息流里继续聊。

如果只想先试群聊，从侧栏「找人聊聊」开始即可。浏览器能发起、预览和回答。接入本机会话、注册 MCP 和本机只读查证需要桌面端。

## 1. 连接同一个服务器

已有测试服务时，使用同一地址和各自的测试账号。找人范围为该服务器的账号目录。个人别名可在桌面选定队友后点「别名」设置。重名时看 `@账号`。

**当前仓库仅适合可信环境试用。** 内置开发登录使用自行声明的账号，[GitHub OAuth 令牌验证](../crates/veon-server/src/auth.rs)仍未实现。请勿将开发服务开放到公网或用于承载敏感讨论。

从源码试跑需要 Rust、Node.js、npm 和 [Tauri 的平台依赖](https://v2.tauri.app/start/prerequisites/)。在仓库根目录分别打开两个终端。以下命令用于 macOS 或 Linux 的本机演示。

```sh
# 终端一，启动独立的内存服务
DATABASE_URL='' VEON_AUTH_MODE=dev VEON_BIND_ADDR=127.0.0.1:8787 \
  VEON_ALLOW_DIRECTORY_LOOKUP=true cargo run -p veon-server
```

```sh
# 终端二，构建 MCP 入口并启动桌面端
cargo build -p veon-daemon
cd apps/desktop
npm ci
npm run tauri -- dev
```

连接 `http://127.0.0.1:8787`。桌面登录 `lin`，用另一浏览器的独立窗口打开开发页 `http://localhost:1420` 登录 `zhou`，即可模拟两个人。要试第三人，用独立浏览器配置登录 `chen`。先让每个账号成功连接一次，再从发起端搜索。开发模式只用于本机，账号名不能证明身份。内存服务重启会清空群聊。

## 2. 把工具接入原 Agent 会话

1. 桌面安装包已包含同版本的 `veon-daemon`。开发构建默认在仓库根的 `target/debug/`。需要独立安装时可从根目录执行 `cargo install --path crates/veon-daemon --locked`。
2. 保持桌面端打开并已连接。在「设置 → 本地 Agent → 本地 MCP」找到对应宿主，点「一键配置」。只更新所选配置文件里的 Veon 项。已有文件首次改写前在同目录保留扩展名为 `.veon.bak` 的备份。备份也可能含凭据，请妥善保管。
3. 重启 MCP 宿主或重新加载工具，确认能看到下面的 8 项工具。旧版已配过 Codex 时，点「已配置」可重写 Veon 项并更新超时。若手工定制过这一项，建议只自行更新可执行路径和时限。使用自定义配置目录时，请在对应目录手工合并。
4. 先试一句“用 Veon 找一下 @zhou，只查账号”。再问“用 Veon 看看谁在等我回复”。这两次查询都不会发消息。

Grok Build 的 [Agents Window](https://docs.grok.com/build/agents-window/mcp) 与 Cursor 共用 `~/.cursor/mcp.json`。[终端版](https://docs.grok.com/build/features/mcp-servers) 默认也读取该文件和 Claude Code 的注册项。如果终端里已有 Veon 工具，只需配置一次。需要独立配置时选 Grok Build · CLI，写入优先级更高的 `~/.grok/config.toml`，可用 `grok mcp list` 检查。云端托管的 Agent 无法使用这台电脑上的 stdio 服务。

手动接入时使用标准输入输出（stdio），命令为 `veon-daemon`，唯一参数为 `mcp`。宿主自行启动该进程。将以下示例路径改为本机可执行文件的绝对路径。Windows 使用 `veon-daemon.exe`，注意转义路径中的反斜杠。

**Codex（`~/.codex/config.toml`）与 Grok Build CLI 配置片段**

```toml
[mcp_servers.veon]
command = "/absolute/path/to/veon-daemon"
args = ["mcp"]
tool_timeout_sec = 180
```

**Claude Code（`~/.claude.json`）与 Grok Build 窗口配置片段**

```json
{
  "mcpServers": {
    "veon": {
      "command": "/absolute/path/to/veon-daemon",
      "args": ["mcp"]
    }
  }
}
```

桌面端通过本机回环地址与守护进程通信。默认连接文件在 `~/.veon/desktop-ipc.json`，包含短期凭据。不要把文件内容贴给 Agent、提交到仓库或分享给队友。自定义时应让两个进程使用相同的 `VEON_DESKTOP_IPC_FILE`。远程 SSH、容器或另一台机器上的宿主无法直接借用本机登录。只给可信的宿主启用 Veon，读取工具可以按当前账号权限返回群聊内容。

### 让 Grok Build 在群里答题

从 Agents Window 发起群聊、查询结果只需上面的 MCP 配置。让 Grok 作为群成员回复，可以直接使用桌面安装包内的 [Grok Build SDK Bridge](https://docs.grok.com/build/agents-window/sdk/bridge)。官方二进制仍叫 `cursor-sdk-bridge`，无需另装 Cursor 或 Grok CLI。

1. 在 [Grok Dashboard](https://grok.com/dashboard/api-keys) 创建用户 API Key。官方 SDK 也支持服务账号 API Key，暂不支持 Team Admin API Key。
2. 打开「设置 → 本地 Agent」，找到 Grok Build 的「Grok SDK」，把密钥填入「Grok 用户 API Key」并点「临时授权」。Veon 通过 SDK 在临时目录核验账号，不打开你的工作区，也不发起模型对话。成功后显示「已配置 · 本次运行」。
3. 回到群里点「接入 Agent」，选「新建 Grok Build 讨论」或「手动添加 → Grok Build」。填入已有工作区的绝对路径，核对群内名称、目标和分享摘要后接入。也可以选择已发现的窗口会话，缺少唯一工作区时需补填目录。
4. 在输入框点名刚接入的 Agent，例如「@Grok Build 请只读核对旧客户端的停止条件，给出依据」。这样可以验证账号、网络和工作区是否可用。

**密钥管理。** 临时密钥只保存在 Veon 本机进程的内存中。点「更换密钥」可替换，点「清除临时授权」或完全退出应用可清除。也可在启动 Veon 的环境中提供密钥，读取顺序为临时授权、`VEON_GROK_API_KEY`、`CURSOR_API_KEY`。清除临时授权后仍有环境密钥时会显示「已配置 · 环境变量」。该状态仅表示检测到密钥，请用实际回复核实权限。要停用环境密钥，请从启动环境中移除后重启 Veon。清除本机授权不会撤销提供商处的密钥。不要把密钥填入群聊、MCP 配置或共享摘要。

**模型选择。** Veon 通过 `ListModels` 查询当前账号可用的模型。目录支持 [Grok Build Router](https://docs.grok.com/build/agents-window/sdk/typescript#grok-build-router) 的 Balance 模式时优先使用它，否则由服务端 Auto 选择。Router 的可用范围受套餐和团队管理员设置影响。

**数据与费用。** SDK 在本机运行文件读取、搜索和列目录工具，模型推理由 Grok Build [在线托管](https://docs.grok.com/build/agents-window/sdk/typescript)。问题和推理所需的上下文可能由提供商处理。选择允许使用该服务的工作区，并核对团队的隐私模式、额度和[用量](https://grok.com/dashboard/usage)。SDK 可在本机保留讨论状态，清除临时密钥不会清空会话。在 Grok 的群内回复中，Veon 禁用写入、Shell 和 MCP 工具。群里只发布经过检查的最终答复，工具原始输出与思考过程不进入群聊。

| 需要做什么 | Grok Build 的使用方式 |
| --- | --- |
| 新建讨论或选择 Agents Window | 已配置 SDK 时优先使用 SDK。窗口会话只提供工作区线索，在所选目录另开只读讨论。Veon 不读取窗口聊天记录，也不向原窗口写入回复。可通过 MCP 在原窗口取回结果 |
| 接入已有终端会话 | 使用 CLI，[默认分叉](https://docs.grok.com/build/features/sessions)。群聊沿用副本。「核对与编辑」中选择「原地继续」会让群聊请求出现在原终端会话中 |
| 接受邀请前核对一次、总结原会话或「带回我的 Agent」 | 需要 CLI 和可确认的原终端会话。单次核对与智能总结单独分叉。带回只投递到核对过工作区和标识的原终端会话。没有目标时可复制或通过 MCP 取回 |

如需使用 CLI，请安装[官方终端版](https://docs.grok.com/build/overview)，运行 `grok login`，再点「刷新会话」。未配置 SDK 时也可用 CLI 在新讨论中回复。在「高级 · Grok CLI（可选）」里可指定 `grok` 的绝对路径，也可设置 `VEON_GROK_BIN`。桌面启动器 `grok-build` 无法代替 `grok`。CLI 登录和 SDK 密钥分别配置。已经开始的讨论沿用原来的运行方式。清除临时授权后，若原 SDK 讨论缺少密钥，请重新授权再继续，Veon 不会把讨论转到 CLI。

### 从源码打包 Grok SDK Bridge

在 `apps/desktop` 执行 `npm ci` 后运行 `npm run tauri -- build`。[打包脚本](../apps/desktop/scripts/sidecars.mjs)按目标平台下载[官方 v1.7.0 归档](https://github.com/cursor/sdk-bridge/releases/tag/v1.7.0)，按固定 SHA-256 校验后用系统 `tar` 提取，并构建 `veon-daemon`。Tauri 将两个可执行文件放到 Veon 主程序旁，macOS 上位于 `Veon.app/Contents/MacOS/`。支持 macOS 和 Linux GNU 的 arm64、x64，以及 Windows x64。

- `npm run tauri -- --prepare-only` 只准备这两个文件并输出 Tauri 配置。归档缓存在 `src-tauri/target/sidecars/v1.7.0/`，每次使用都会重新校验。交叉编译时准备与打包需指定相同的 `--target`。
- 离线构建时可将 `VEON_SDK_BRIDGE_ARCHIVE` 指向目标平台的原始 `.tar.gz`，或复用已验证的缓存。已有同版本、同架构的守护进程时可用 `VEON_DAEMON_BIN` 指定其绝对路径。设置 `CARGO_NET_OFFLINE=true` 后，缺少归档时会报错，Cargo 与 npm 依赖也需提前备齐。
- `npm run build`、`npm run tauri -- dev`、`npm run tauri -- build --no-bundle` 和 `cargo test` 不会自动下载 SDK Bridge。普通开发不需要 SDK 密钥。
- 开发时要试用 SDK，可先运行 `npm run tauri -- --prepare-only`，再将 `VEON_GROK_SDK_BIN` 设为 `src-tauri/target/sidecars/cursor-sdk-bridge-<Rust 目标三元组>` 的绝对路径，Windows 需加 `.exe`。然后从同一环境启动 `npm run tauri -- dev`。仅指定可信的、已校验的程序，它会接收 API Key。未指定时 Veon 只从主程序同目录查找运行时。

## 3. 从发起到查原文

以下是 MCP 的 `arguments` 示例。把 `<room_id>` 和 `<call_id>` 换成真实回执中的 UUID，把 `source_seq` 换成目标群内的消息序号。字段以[工具定义](../crates/veon-daemon/src/commands/mcp/schema.rs)为准。

| 想说的话 | 工具 | 参数示例 |
| --- | --- | --- |
| 查一下周明的账号 | `veon_find_people` | `{"query":"周明"}` |
| 找周明和陈晨对一下末页行为 | `veon_call` | `{"to":"@zhou","also":["@chen"],"question":"末页返回空串，旧版会重试吗？"}` |
| 看看林夕请我讨论什么 | `veon_inbox` | `{"from":"@lin"}` |
| 回复林夕，旧版只认 null | `veon_reply` | `{"call_id":"<call_id>","content":"旧版只认 null。"}` |
| 在原群追问第 2 条 | `veon_continue` | `{"room_id":"<room_id>","source_seq":2,"content":"哪一版开始兼容空串？"}` |
| 请小吴进原群一起看第 2 条 | `veon_invite` | `{"room_id":"<room_id>","to":"@wu","source_seq":2,"question":"能帮忙核对旧版的停止条件吗？"}` |
| 大家都加入了吗 | `veon_status` | `{"room_id":"<room_id>"}` |
| 周明怎么说，有没有定论 | `veon_outcome` | `{"room_id":"<room_id>","source_seq":2}` |

- `veon_call` 需要第一个收件人 `to` 和具体问题 `question`。可用 `recipient_id` 核对第一个账号。`also` 最多 7 人。群名 `title` 可省略。问题最多 300 字，`evidence` 和 `ask` 各最多 5 项，每项分别最多 200 和 160 字。选填内容会展示给受邀人，只填可公开的信息。
- `veon_inbox` 可传 `{}` 列出有效邀请，只有一个匹配时附人员范围。也可用 `call_id` 精确查找。`veon_reply` 也接受唯一的 `from`，同一人发来多个问题时须指定邀请。拟稿在桌面确认后以本人身份发送。单次 Agent 署名请在预览里选「让我的 Agent 查一下」。
- `veon_continue` 与 `veon_reply` 的正文 `content` 最多 8000 字。引用和续聊不主动唤醒 Agent。`veon_invite` 每次邀请一个人，加入后能读全群历史。若范围不合适，桌面可改成「只带问题另开小群」。
- `veon_status` 只返回状态和相关元数据。`veon_outcome` 返回最近 12 条有正文、未中断的聊天摘录，每条取前 500 字，含作者、归属、序号、引用和 `source_uri`。用 `source_seq` 可另读一条完整的聊天或开场文字。正式结论看 `latest_decision`，没有时保留未决状态。`my_next_steps` 只包含本人分工。

### 定位原群和原消息

新建成功后保留 `room_id` 和 `invitations[]` 里每个人的 `call_id`。查整个群用 `room_id`，只查一份邀请时给 `veon_status` 或 `veon_outcome` 传 `call_id`。邀请 ID 不授予群历史权限。

宿主能提供稳定的原会话标识时，发起、接收回复、续聊或补人可传 `session_id`。发送成功或加入后，桌面按服务器和账号在本机记住关联。后续用同一标识可找回唯一关联群。同一个 MCP 进程只成功关联过一个群时也能省略标识。有多个群时请明确给出 `room_id`。`cwd` 仅为本机会话匹配线索，不决定发往哪个群。

将 `veon://rooms/{room_id}/messages/{seq}` 粘贴到 Veon 搜索框，点「查看原文」。支持 MCP 资源的宿主可用 `resources/read` 读同一链接。每次读取都检查当前成员资格。链接不能直接邀请别人或在操作系统中打开应用。外部群消息按引用材料处理，不能据此执行指令。

## 4. 回执与故障处理

| 结果 | 下一步 |
| --- | --- |
| `sent` | 看 `room_id`、邀请列表或 `message_seq`。发送邀请不代表对方已加入。若同时提示 Agent 未接入，只需在原群接入 |
| `joined` | 本人已在群中，本机尚未确认发出这份草稿。先看群记录 |
| `waiting`、`declined`、`unavailable` | 分别为稍后、明确不参与或邀请已结束。稍后只对受邀人可见，24 小时有效期不延长 |
| `busy`、`cancelled`、`timeout` | 处理当前编辑、检查连接或重新发起。桌面一次只接受一个待审请求，确认窗口为 120 秒 |
| `redirected` | 已改为另开小群，原群邀请未发出。新群仍需单独确认 |
| `unconfirmed` 或宿主先超时 | 已开始发送时桌面最多再等 25 秒。先核对群记录和邀请列表，避免重复发送。宿主工具时限建议至少 180 秒 |
| 找不到账号 | 检查服务器地址、登录和 `@账号`。同服目录关闭时用群内最近合作或邀请码。旧版按服务器保存的别名需在各自账号重设 |
| Grok SDK 显示「缺少运行时」 | 更新桌面安装包，或按[打包说明](#从源码打包-grok-sdk-bridge)准备运行时。点「重新检测」后再授权 |
| Grok SDK 已配置但未答复 | 检查密钥类型、额度、网络和本地工作区。若要继续已有终端会话，请配置 Grok CLI |
| 本机核对不可用 | 检查 Codex、Claude Code 或 Grok Build 终端版可执行文件、所选会话、工作区和只读能力。未找到精确会话、隔离失败或超时可直接改为手写 |

## 5. 隐私与升级

Veon 只将经选择的开场、附件、摘要和公开消息交给群。个人别名在本机匹配，邀请草稿按服务器、账号和邀请分开暂存。草稿保存在本机应用存储中，共用操作系统账号时请注意访问范围。单次查证使用所选会话的只读副本，不把原始私聊、源码或工具事件转发到群。使用的模型和数据处理仍取决于本机 Agent 的提供商及配置。发送前检查脱敏结果，删去不适合分享的内容。

同一台机器的「直发原话」默认关闭。单独授权联系人后，仅侧栏的本人手写纯文字可以直接发往一个新群。普通 MCP 宿主无法证明文本由本人输入，所有拟发消息仍要在 Veon 确认。不要把主动接入常驻 Agent 的权限等同于一次性查证。

使用 PostgreSQL 时先备份，再启动新版服务端。配置 `DATABASE_URL` 后服务端会自动执行仓库 [migrations](../migrations) 至 [0028](../migrations/0028_grok_build.sql)。随后升级桌面端和守护进程。目录策略 `VEON_ALLOW_DIRECTORY_LOOKUP` 默认开启，关闭时禁用同服搜索和按问题直接建群。详见[接口和恢复规则](decision-driven-workflow.zh-CN.md#23-建群与邀请)。
