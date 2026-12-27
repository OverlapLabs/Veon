# Veon 协作边界、上下文检查点与决策驱动路线图规范（v2 设计）

> 相关文档：[系统架构与工程规范](architecture.md) · [桌面端界面与交互规范](ui-ux-system.zh-CN.md) · [工程与提交约定](../AGENTS.md)

## 1. 文档目的与核心产品范式

这份文档定义 Veon 下一阶段的核心产品交互逻辑、上下文管理机制、决策闭环范式以及决策驱动路线图的领域与技术设计，供产品、后端（`veon-protocol` / `veon-server`）、本地引擎（`veon-bridge` / `veon-daemon`）与桌面端（`apps/desktop`）共同遵循。

### 1.1 解决的四个根本问题

对照 Veon v1 当前实现，在实际研发协作中存在四个结构性瓶颈：

1. **房间范围过宽**：缺少“任务群”与“项目”的明确分层，群聊容易演变成无限拉长的日常大群；既有表结构中的 `rooms.mode`（`ephemeral` / `persistent`）也尚未产生真实引擎行为差异（`migrations/0001_initial_schema.sql`）。
2. **上下文注入缺少语义边界**：
   - 新接入 Agent 游标从 `seq = 0` 开始，会灌入历史全量消息（`crates/veon-server/src/actor/turns.rs`）；而对长期留群的老 Agent，历史试探与废话仍持续堆积在其本地线程中。
   - 决策摘要机械截取最近 8 条消息，无法按话题或阶段收口（`crates/veon-server/src/actor/decision_context.rs`）。
3. **决策停留在普通消息层面**：任何成员都可直接发布最终决策并广播给全部 Agent；本地直接覆盖写单个 `decision.md`（`crates/veon-bridge/src/writeback.rs`），缺乏版本、分工、权限与验证追踪。
4. **决策与研发进度脱节**：群内拍板之后，结论无法自动回流到项目的里程碑、工单依赖和验收进度中，形成“聊完即忘”的断层。

### 1.2 最终收敛的产品范式

Veon 的核心差异化链路收敛为：

> **聊天产生讨论 → 讨论收敛成决策 → 决策生成路线图增量 → 路线图驱动工单 → 工单关联任务群 → 执行与验收证据回流路线图**

```mermaid
flowchart LR
    A["任务群讨论 (Read-Only)"] --> B["结构化决策草案 (Draft)"]
    B --> C["权限确认与拍板 (Confirmed)"]
    C --> D["上下文检查点落位 (Checkpoint)"]
    C --> E["定向本地交接 (Handoff)"]
    C --> F["AI 生成路线图增量 (Roadmap Patch)"]
    F --> G["人工审阅差异并应用"]
    G --> H["里程碑 / 功能级工单 (Work Items)"]
    H --> I["新任务群 (预载上游契约)"]
    E --> J["本地编码与验证 (Evidence)"]
    J --> K["决策验收 / 工单完成 (Verified)"]
    K --> H
```

### 1.3 必须守住的架构与交互护栏

新范式必须严格延续 Veon 既有红线：

1. **数据主权与本地优先**：源码、私有凭据与完整本地私聊永不上传服务端；群内 A2A 始终保持严格只读，代码修改只在决策交接后发生于本地工作区。
2. **服务端零 LLM 优先（Local-First Synthesis）**：结构化决策草案与路线图增量默认由本地 `veon-bridge` 触发只读合成回合生成（复用用户本地 Agent 或本地配置 Runner），审阅后再将结构化结果提交服务端；协议层抽象 `Synthesizer` 接口，不把服务端强耦合到特定云端模型。
3. **自底向上零摩擦（Bottom-Up First）**：绝不强制用户“先建项目和一堆工单才能拉群”。独立快速任务群依然是一等公民，支持聊出决策后再反向挂载到项目与路线图。
4. **桌面端三级导航约束**：维持 `ui-ux-system.zh-CN.md` 规定的最多三级导航，不将 Veon 变成重表单、重审批的传统 Jira/OA。

---

## 2. 组织层级与房间生命周期模型

### 2.1 六层核心数据模型

```text
Project（项目：长期容器，不承载聊天）
  └─ Milestone（里程碑：阶段交付集合与双维度进度）
      └─ Work Item（功能级工单：对应一个可验收结果）
          └─ Task Room（任务群：短周期人机对齐协作面）
              └─ Round（上下文轮次：由 Checkpoint 界定边界）
                  ├─ Decision（结构化决策：正式契约与状态机）
                  ├─ Artifact（关键工件：文档、接口契约、脚本、报告）
                  └─ Handoff（定向交接：面向单个本地会话的回写与采纳）
```

> **兼容独立快速群**：`Task Room` 的 `work_item_id` 与 `project_id` 允许为空（Standalone Quick Room）。群内产生正式 `Decision` 后，可随时关联至现有项目或通过 AI 路线图增量孵化为新工单。

### 2.2 职责边界：项目 vs 任务群

| 维度 | Project（项目层） | Task Room（任务群） |
| :--- | :--- | :--- |
| **生命周期** | 长期存在，贯穿整个产品/仓库演进 | 短周期，随目标验收完成而归档关闭 |
| **核心边界** | 一个仓库群/产品线 | **严格对应一个可验收结果（Deliverable）** |
| **承载资产** | 目标、里程碑、项目级决策账本（Decision Log）、工单、依赖关系、验收进度 | 当前任务的讨论、本地 Agent 协作、当前阶段决策、工件、定向交接 |
| **是否承载聊天** | 否（只沉淀结构化资产） | 是（所有实时人机讨论都在任务群内完成） |

### 2.3 「一个任务群 = 一个可验收结果」的拆分原则

“设计 → 开发 → 联调 → 验收”若拥有**不同的交付物、负责人或验收标准**，它们本质上是多个工单，不应长期堆叠在同一个群中：

- **群内分段（Round / Checkpoint）**：用于服务**同一个可验收目标**内部的多轮探索、交接或降噪（例如：排查根因 → 确定修复方案 → 补充边界用例）。
- **跨群拆分（New Work Item + New Task Room）**：一旦决策产生了新的交付目标（例如架构对齐群拍板后拆出“后端游标接口”与“前端无限滚动”两张工单），由路线图增量创建新工单与新任务群，通过里程碑与依赖边相连。
- **跨群继承机制**：下游任务群启动时，自动预载**上游已确认 Decision 基线 + 前置工单的 Artifact 与验收证据**，而不复制上游群的原始聊天记录。

---

## 3. 上下文分层（L0 / L1）与统一检查点机制

### 3.1 L0 上下文包规范：客观事实 + 语义摘要 + 时效校验

每个 L0 上下文包必须携带 `version` 与 `captured_at`，明确拆分为两层，避免 Agent 基于过期代码态推理：

#### A. 客观代码态（`veon-bridge` 自动采集，零 Token 成本）

| 字段 | 说明 | 隐私/边界要求 |
| :--- | :--- | :--- |
| `repo_identifier` | 仓库标识（项目名 / 脱敏远程名） | 严禁包含认证 Token 或本地私密绝对路径 |
| `branch` | 当前 Git 分支名 | — |
| `head_commit` | 当前 `HEAD` 短 SHA 及提交时间 | 用于过期检测（Staleness Guard） |
| `dirty_files` | 当前未提交修改文件列表（相对路径） | 经过敏感路径过滤（排除 `.env`、私钥等） |
| `local_session_ref` | 绑定的本地 Agent 会话 ID | — |
| `last_handoff_at` | 最近一次同步决策交接的时间 | — |
| `captured_at` | L0 采集时间戳 | — |

#### B. 语义工作态（经本地脱敏与人类审核确认）

| 字段 | 说明 |
| :--- | :--- |
| `goal` | 当前会话正在解决的目标 |
| `summary` | 2–4 行核心工作摘要 |
| `findings` | 已确认的代码事实或排查结论 |
| `contracts` | 当前假设或依赖的接口/数据契约 |
| `assumptions` | 尚未验证的前置假设 |
| `test_status` | 最近一次测试状态（`passed` / `failed` / `unknown` + 简要摘要） |
| `build_status` | 最近一次构建状态（`passed` / `failed` / `unknown` + 简要摘要） |
| `files` | 关键引用文件列表 |

> **过期保护（Staleness Guard）**：`veon-bridge` 持续比对工作区最新 `head_commit` / 脏文件变动与已发布 L0。一旦本地代码发生实质变更，界面在该 Agent 卡片上标出「代码已变更，建议刷新 L0」，在发起新一轮对齐前提醒刷新。

### 3.2 L1 讨论态规范

L1 不再等同于“从群创建以来的全量聊天记录”，而是严格收敛为**当前轮次（Active Round）内的增量态**：

- 当前轮次的未读/增量对话消息
- 未解决的开放问题（`open_questions`）
- 最新候选方案（`candidate_proposals`）
- 最近的 Agent 关键结论（限定在当前 Round 内）

### 3.3 统一检查点（Checkpoint）类型与上下文行为

决策同步不是唯一的上下文断点。系统引入统一的一等对象 `Checkpoint`，覆盖 6 种协作转折点，并在上下文引擎中按**两种语义行为**处理：

| Checkpoint 类型 | 典型触发场景 | 上下文行为 | `resets_context` |
| :--- | :--- | :--- | :---: |
| `decision` | 正式决策确认并锁定 | **封口折叠**：此前讨论坍缩为正式 Decision 契约，开启新 Round | `true` |
| `handoff` | 发生负责人交接或阶段性交接给新 Agent | **封口折叠**：以交接摘要作为新 Round 起点 | `true` |
| `scope_change` | 讨论范围明确收窄、扩充或转向 | **封口折叠**：声明新范围，隔离旧方向噪声 | `true` |
| `manual_checkpoint` | 上下文逼近容量上限，或人工主动分段压缩 | **封口折叠**：生成带证据溯源的阶段摘要并开启新 Round | `true` |
| `artifact` | 产出了重要工件（接口文档、基准测试、设计稿） | **状态钉选**：保留当前排障脉络，将工件摘要钉选至当前 Round 头部 | `false` |
| `blocked` | 任务被外部依赖、环境或权限阻塞 | **状态钉选**：保留排查链条以便他人/新 Agent 协助解阻，同时将阻塞原因置顶 | `false` |

> **硬约束：严禁系统隐式自动截断上下文**
> 工程对齐对边界条件和否决理由极度敏感，静默自动折叠/压缩会导致 Agent 在人类不知情的情况下遗漏关键约束。系统仅允许在“讨论超过 N 轮”“上下文逼近容量阈值”或“语义趋于收敛”时发出**弱提示**（例如在输入区上方提示「看起来已接近结论，是否起草决策或创建检查点？」），最终切分与封口动作必须由人类显式确认。

### 3.4 双游标分离、四段式 Prompt 组装与本地会话防膨胀

服务端必须彻底分离两个游标：

1. **消息同步游标（`message_sync_cursor: seq`）**：仅用于客户端断线重连与时间线分页拉取（`sync_since(last_seq)`）。
2. **上下文游标（`context_cursor: { checkpoint_id, round_id, last_seen_seq }`）**：专门用于为即将发言的 Agent 组装 Prompt。

当任意 Agent 获得发言权（无论老成员续跑，还是**中途新接入的 Agent**）时，不再从 `seq = 0` 扫描，而是统一按以下 **四段式确定性结构** 组装上下文：

```text
1. [基线契约区] 上游继承决策 + 本群全部生效 Decision（自动排除 Superseded 决策）
2. [状态钉选区] 当前 Round 内激活的 Pinned Checkpoints（未解除的 Blocked、关键 Artifact、未决问题）
3. [代码现状区] 群内各活跃 Agent 最新版 L0（含 branch / head_commit / dirty_files / test & build status / 时效标记）
4. [讨论增量区] 自最近一个 resets_context=true 的 Checkpoint 之后、大于该 Agent 上下文游标的 L1 增量消息
```

> **本地会话自身膨胀治理（Session Handoff / 休眠 / 换棒）**：
> 仅在服务端截断 L1 Prompt 不足以解决长期留群的老 Agent 上下文污染——在 `ContinueInPlace` 或复用同一 `runtime_session_ref` 时，此前轮次的试探与被否决方案已留存在本地 Claude Code / Codex 线程内部。因此，每当发生封口型 `decision` 或 `handoff` 检查点后：
> - 支持将已完成上一阶段任务的 Agent 会话标记为**「已交接 / 休眠（`dormant`）」**，避免继续混入后续轮次；
> - 需要继续下一轮协作或进入编码时，引导拥有者选择**沿用原会话 / Fork 干净新会话 / 更换新本地会话并刷新 L0**。

---

## 4. 结构化决策范式与治理模型

### 4.1 结构化决策卡（Canonical Decision Bundle）

决策从“一条带确认文案的聊天消息”升级为正式的领域对象，包含以下核心字段：

| 字段 | 类型 | 职责说明 |
| :--- | :--- | :--- |
| `id` / `version` | `DecisionId` / `u32` | 全局唯一标识与版本号 |
| `title` & `conclusion` | `String` | 核心结论与确定的接口/数据/行为契约 |
| `rejected_options` | `Vec<RejectedOption>` | **明确否决的方案与排除原因**（防止本地 Agent 后续绕回已被证伪的路径） |
| `agent_actions` | `Vec<AgentActionItem>` | **按参与 Agent / 拥有者拆分的定向行动清单**（目标模块、关键文件、预期产出、禁止越界说明） |
| `source_checkpoint_id` | `Option<CheckpointId>` | 本决策所属的上下文检查点起点 |
| `source_message_ids` | `Vec<MessageId>` | 支撑该决策的原始讨论消息溯源 |
| `referenced_files` | `Vec<String>` | 去重后的关联代码文件（草案审阅时支持人工勾选剔除无关文件） |
| `evidence_refs` | `Vec<EvidenceRef>` | 关联的工件、日志或测试证据 |
| `ai_provenance` | `Option<AiProvenance>` | 若由 AI 起草，记录推断字段、置信度与变更差异 |
| `supersedes_decision_id` | `Option<DecisionId>` | 若替代旧决策，建立双向血缘追踪 |

#### 决策起草入口与修订锚点

- **三种自然起草入口**：
  1. **消息锚点起草**：在任意人类或 Agent 方案消息上点击「以此起草决策」；
  2. **轮次汇总起草**：在工具栏点击「汇总本轮次起草决策」，由本地只读合成器提取当前 Checkpoint 之后的讨论生成草案；
  3. **Agent 主动建议定案**：当 Agent 判断讨论已收敛时，可发出可点击的「建议定案」结构化卡片（需人类点击后才正式进入 `Draft` 审阅态）。
- **修订与推翻（Amend / Supersede）闭环**：在已有决策卡上点击「发起修订」时，系统自动将该旧决策锚定为新讨论轮次的上下文起点；新决策确认生效后，旧决策自动置灰并标记为 `Superseded`，**立即退出所有后续 Agent 的基线契约注入**，确保不会出现前后矛盾的历史契约污染。

### 4.2 状态机与「三态严格分离」

系统严禁把“群内拍板”“推送给本地”“代码验证通过”混为一谈，必须拆分为**三个正交状态机**：

#### 1. 团队决策共识态（`DecisionStatus`）

```mermaid
stateDiagram-v2
    [*] --> Draft: 起草/AI提炼草案
    Draft --> Draft: 编辑/补充证据/驳回修改
    Draft --> Confirmed: 授权决策者确认拍板
    Confirmed --> HandedOff: 生成定向交接包
    HandedOff --> Verified: 关联验收证据齐备并验证通过
    Confirmed --> Superseded: 出现新证据，被新决策替代
    HandedOff --> Superseded: 实施中发现不可行，被新决策替代
    Verified --> Superseded: 后续需求演进，被新决策替代
```

#### 2. 单会话本地交接态（`HandoffStatus`，按每个目标 Agent 独立维护）

- `pending`：服务端已生成交接包，等待本地 `veon-bridge` 接收
- `delivered`：本地已写入版本化投影文件（只代表文件落盘，不代表已采纳或已改代码）
- `adopted`：对应拥有者/本地会话已明确确认采纳并开始按此实施
- `rejected`：对应拥有者拒绝该交接（附原因，触发群内告警或复议）
- `failed`：设备离线、绑定丢失或写入失败（支持幂等重推）

#### 3. 交付物验收态（`VerificationStatus`）

独立挂载于工单与决策，**只能由显式验收证据驱动**：测试通过记录、PR 合并记录、已生成工件、负责人验收确认或线上验证结果。

### 4.3 决策治理：DRI 与授权兜底机制

为兼顾小团队低摩擦与中大型研发团队的权责可控，治理模型由 **“基础原语（一期必做）+ 兜底策略（数据预留、分期启用）”** 组成：

- **基础原语（v1）**：
  - **单人直通**：房间内仅有 1 位人类时自动生效，一步确认。
  - **单一决策者（DRI）**：多人房间默认房主为 DRI，可随时转交；仅 DRI（或其授权代理人）可执行 `Draft → Confirmed`。
  - **指定关键人会签**：创建决策或配置房间策略时，可勾选必须同意的受影响成员，全员点头后解锁确认。
- **授权与兜底规则（Policy Schema 预留，Phase 3 完善界面）**：
  - **缺席代理（Delegate）**：DRI 离线/休假时可指定临时代理人。
  - **按决策类型授权**：区分一般实现决策、跨模块接口契约、架构/数据迁移决策的不同审批级别。
  - **组件必审人映射（Codeowners-like）**：当 `referenced_files` 命中核心模块路径时，自动提示/要求对应组件负责人参与评审。
  - **超时升级（Escalation）**：草案处于待确认状态超过阈值后提醒代理人或项目负责人。
  - **紧急变更（Emergency Override）**：线上故障等高优场景允许具备紧急权限的成员绕过会签立即生效，同时自动打上 `emergency` 审计标签并要求事后复核。

### 4.4 服务端真相源与版本化本地投影

本地文件**绝不作为唯一事实来源**，而是服务端正式记录的**可重建只读投影**：

- **服务端真相源**：PostgreSQL 持久化不可变的正式决策正文、版本血缘、检查点归属以及可变的各会话 `HandoffStatus` 和 `Evidence`。
- **本地目录结构**（取代覆盖写单个 `decision.md`）：
  ```text
  .veon/rooms/<room_id>/
  ├── decisions/
  │   ├── 001-cursor-pagination-contract.md
  │   └── 002-fallback-rate-limit.md
  └── current.md          # 由服务端当前所有生效（非 Superseded）决策自动生成
  ```
- **投影文件必备头信息与四段正文**：
  - 头信息携带 `decision_id`、`version`、`status`、`source_checkpoint_id`、`target_participant_id`、`resume_command`；
  - 正文显式划分为四部分：**① 团队公共契约**、**② 明确否决项与约束**、**③ 仅属于当前 Agent 的行动清单**、**④ 其他成员/Agent 的改动边界（显式声明“请勿越界修改”）**，减少多人并发编码时的模块冲突。
- **本地签收与目标会话策略**：
  - 默认在队友端展示清晰的本地签收确认，并允许用户针对**信任的任务群或项目**开启「决策定案后自动写入投影文件」以降低高频协作摩擦；
  - 签收落地时提供三种本地会话承接方式：**沿用原会话（Continue）**、**Fork 干净新会话执行编码**、或 **仅生成 Handoff 指令供 GUI 会话粘贴**。
- **状态回传**：本地确认采纳后通过 `handoff.ack(adopted)` 回传服务端；若本地离线误改或删除投影文件，下次同步可直接从服务端无损重建 `current.md` 与对应版本文件。

---

## 5. AI 合成规范与决策驱动路线图

### 5.1 AI 合成的证据透明与差异预览协议

凡是由 AI 生成的**结构化决策草案、阶段检查点摘要、交接清单、路线图增量补丁**，必须统一遵循以下透明性契约，**严禁静默落库**：

```json
{
  "provenance": {
    "synthesizer": "local_agent | local_runner",
    "source_checkpoint_id": "chk_...",
    "source_message_ids": ["msg_101", "msg_104", "msg_109"],
    "evidence_refs": ["api/feed.ts", "test:cargo test feed_pagination (passed)"],
    "inferred_fields": ["work_items[1].uncertainty", "work_items[1].depends_on"],
    "confidence": 0.84,
    "diff_summary": "新增 2 张工单，调整 WI-04 依赖关系，关闭 WI-02"
  }
}
```

前端审阅视图必须向用户明确呈现：
1. 生成内容引用了哪些群消息、代码文件与测试结果（支持一键跳回原文）；
2. 哪些字段是 AI **推断补全**而非群里明文提及的（视觉弱标记提醒人工复核）；
3. 置信度提示以及**相比上一版本的结构化 Diff**；
4. 完整的人工控制权：**编辑、逐项勾选采纳、整体拒绝、回滚恢复上一版本**。

### 5.2 决策驱动的路线图增量变更（Roadmap Patch）

每次正式决策确认后，系统不重新生成整个项目计划，而是仅产出一份 **增量补丁（`RoadmapPatch`）**，包含以下 7 种原子操作：

| 操作类型 | 说明 |
| :--- | :--- |
| `create_milestone` | 在项目下新增一个阶段里程碑 |
| `create_work_item` | 新增功能级工单，并自动关联来源 `decision_id` |
| `update_work_item_scope` | 变更已有工单的目标结果或验收标准 |
| `update_dependencies` | 新增或调整工单之间的前置依赖边 |
| `reassign_owner` | 变更工单负责人 |
| `mark_blocked` | 将受影响工单标记为阻塞并附原因 |
| `close_or_cancel_work_item` | 随旧决策被替代而关闭或取消废弃工单 |

> **渐进展开原则（Progressive Elaboration）**：AI 首次根据决策生成路线图时，**只生成里程碑、功能级工单、关键依赖与验收目标**，绝不一次性拆出几十条细碎子任务。只有当开发者认领某张工单并进入其任务群后，再由本地 Agent 按实际代码库展开具体实施步骤。

### 5.3 工单结构与基于证据的双维度进度

#### 工单（`WorkItem`）核心字段

- `id`、`project_id`、`milestone_id`
- `title` & `target_outcome`（目标结果：明确单一可验收交付物）
- `acceptance_criteria`（验收标准清单）
- `status`（`backlog` / `ready` / `in_progress` / `in_review` / `blocked` / `verified` / `cancelled`）
- `owner_user_id`（负责人）
- `linked_decision_ids`（关联决策列表）
- `task_room_id`（关联任务群 ID，支持按需懒创建）
- `depends_on_work_item_ids`（前置依赖）
- `deliverables`（交付物/工件引用）
- `verification_evidences`（测试/构建/PR/人工确认/线上验证证据）
- `effort_estimate` & `uncertainty`（工作量与不确定性等级：`low` / `medium` / `high`）

#### 双维度进度度量（避免“虚假完成”）

工单进入 `verified` 状态**必须绑定至少一条有效验收证据**（测试通过、PR 合并、工件生成、负责人签收或线上验证完成）。里程碑页面始终同时呈现两条进度条：

1. **执行完成度（Execution Progress）**：已产出交付物/提交待验的工单占比。
2. **验收完成度（Verification Progress）**：真正具备验收证据并达到 `verified` 的工单占比。

---

## 6. 桌面端信息架构对齐

严格遵循 [ui-ux-system.zh-CN.md](file:///Users/james/repo/Veon/Veon/docs/ui-ux-system.zh-CN.md) 的**三级导航硬约束**，仅在 `LeftRail` 一级导航新增「项目」入口（总数 3 项，远低于 5 项上限）：

```text
Veon Desktop
├── 项目                         一级导航（新增）
│   ├── 项目列表                 二级列表：切换项目/仓库
│   └── 当前项目工作区           三级详情（Tab 切换，单屏单一主任务）
│       ├── 路线图与工单         里程碑双进度、功能级工单、依赖关系、一键开群
│       └── 决策账本             项目级生效/已替代决策全量索引与溯源
├── 群聊                         一级导航（现有）
│   ├── 任务群列表               二级列表：按项目分组 + 独立快速群 + 已归档
│   └── 当前任务群               三级详情
│       ├── 消息流               按 Checkpoint 视觉分段，可折叠已结项历史轮次
│       ├── 成员与会话           右侧抽屉 Tab 1（含 DRI 标记与交接状态）
│       ├── 上下文与检查点       右侧抽屉 Tab 2（L0 事实态/过期告警 + Checkpoint 时间轴）
│       └── 决策与证据           右侧抽屉 Tab 3（结构化决策卡、三态回执、验收证据）
└── 设置                         一级导航（现有）
    ├── 连接与账号
    ├── 本地 Agent
    └── 外观与行为
```

**交互边界补充**：
- 「起草结构化决策」与「审阅 Roadmap Patch」统一采用单一侧栏/模态 Diff 审阅面，**禁止连续弹出多层弹窗**。
- 新开群聊时，默认支持直接创建「快速任务群」，项目与工单绑定为可选项而非必填阻塞项。

---

## 7. 对现有代码库的工程落地映射

严格遵循 [AGENTS.md](file:///Users/james/repo/Veon/Veon/AGENTS.md) 的无环依赖与单文件 `<= 350` 行约束：

### 7.1 `crates/veon-protocol`（单一协议真相源）

- **新增 Typed IDs**：`ProjectId`、`MilestoneId`、`WorkItemId`、`CheckpointId`、`ArtifactId`、`EvidenceId`、`RoadmapPatchId`。
- **新增/升级领域类型**：
  - `RoomMode` 清理历史歧义：从无实际行为差异的 `ephemeral | persistent` 迁移重定义为 `standalone | work_item`（区分独立快速任务群与工单绑定任务群）。
  - `ParticipantStatus` 扩展 `dormant`（已交接 / 休眠），支持阶段封板后对旧本地会话进行换棒管理。
  - `ContextPacket` 增加 `repo_identifier`、`head_commit`、`dirty_files`、`test_status`、`build_status`、`last_handoff_at`、`captured_at`。
  - `Checkpoint`、`CheckpointKind`、`RoundContextCursor`。
  - `DecisionRecord` 升级为结构化决策卡（增加 `status`、`version`、`rejected_options`、`agent_actions`、`source_checkpoint_id`、`ai_provenance`、`supersedes_decision_id`）。
  - `DecisionAckStatus` 扩展为 `HandoffStatus`（`pending | delivered | adopted | rejected | failed`）。
  - `Project`、`Milestone`、`WorkItem`、`EvidenceRecord`、`RoadmapPatch` 与 `RoadmapPatchOp`。
- **新增核心领域事件（`WsEvent`）**：
  - `checkpoint_created`
  - `decision_draft_updated`
  - `decision_confirmed`
  - `handoff_created` / `handoff_status_updated`
  - `roadmap_patch_generated` / `roadmap_patch_applied`
  - `decision_verified` / `decision_superseded`
  - `work_item_updated`

### 7.2 `crates/veon-server`（控制面与持久化）

- **`actor/turns.rs`**：
  - 将 `last_seen_seq_by_agent` 升级为 `context_cursor_by_agent`（记录 `(checkpoint_id, last_seen_seq)`），与 `sync_since(last_seq)` 解耦。
  - `on_grant_floor` 组装 `TurnStartPayload` 时，改用四段式基线+增量窗口；新加入 Agent 从最近一个 `resets_context=true` 的 Checkpoint 开始加载，不再扫描 `seq = 0`。
- **`actor/decision_context.rs`**：
  - 废除固定 `recent_messages.take(8)`，改为组装：`最新封口 Checkpoint + 当前 Round 增量 + 关联生效 Decision 基线 + 激活 Artifact/Blocked + 最新 L0 代码态 + 未决问题`。
- **`actor/effects.rs`（建议拆分为 `actor/decisions.rs`、`actor/checkpoints.rs` 以守住 350 行限制）**：
  - `on_create_decision` 拆分为 `create_or_update_decision_draft` 与受权限校验的 `confirm_decision`、`verify_decision`、`supersede_decision`。
  - 确认决策时原子完成：锁定版本快照 → 自动创建 `decision` 类型 Checkpoint → 生成按 Agent 定向分发的 `Handoff` → 派发 `decision_confirmed` / `checkpoint_created` / `handoff_created` 事件。
- **新增项目与路线图服务模块**：
  - `migrations/` 增量迁移表：`projects`、`milestones`、`work_items`、`work_item_dependencies`、`checkpoints`、`decision_agent_actions`、`evidences`、`roadmap_patches`；迁移 `rooms` 表增加可选外键 `project_id` / `work_item_id` 并将既有 `rooms.mode` 平滑迁移为 `standalone | work_item`。
  - 实现 `RoadmapPatch` 的事务化应用与版本回滚接口。

### 7.3 `crates/veon-bridge`（本地执行与投影）

- **`extractor.rs`**：新增零 Token Git 探测器，自动采集 `branch`、`head_commit`、`dirty_files` 并驱动 L0 过期告警。
- **`runners/prompt.rs`**：升级 `render_turn_prompt`，结构化渲染四段式上下文（生效决策基线 / Pinned Signals / L0 代码现状 / L1 轮次增量）。
- **`writeback.rs`**：
  - 写入版本化投影 `.veon/rooms/<room_id>/decisions/<NNN>-<slug>.md` 并原子刷新 `current.md`。
  - 针对每个目标 Agent 定向高亮其专属 `agent_actions`、`rejected_options` 以及**其他成员/Agent 的改动边界（禁止越界）**。
  - 支持本地签收时的三种会话承接策略（沿用原会话 / Fork 干净新会话 / GUI 仅生成 Handoff）、信任房间自动写入偏好，以及 `adopted / rejected` 状态回传钩子。
- **新增 `synthesizer/` 模块**：复用现有只读 Runner 执行受限 JSON Schema 合成，生成带 `AiProvenance` 的结构化决策草案与 `RoadmapPatch` 供前端预览。

---

## 8. 分阶段交付路线图

为保证每个阶段都能独立闭环上线、不引入重流程负担，按三个垂直切片推进：

### Phase 1：房间内闭环升级（地基优先）
- **交付范围**：
  1. 结构化决策卡（核心结论、明确否决项、分 Agent 行动、队友改动边界、可剔除 `referenced_files`、三种起草入口、修订锚点、`Draft → Confirmed → Handed Off → Verified / Superseded`）。
  2. 统一 Checkpoint（6 类枚举 + 封口/钉选两类上下文语义 + 禁止隐式自动截断仅弱提示）与消息/上下文双游标分离。
  3. L0 客观代码态自动采集与过期检测；决策后本地会话 `dormant` 休眠/换棒与 Fork 承接。
  4. 版本化本地投影（`decisions/NNN-*.md` + `current.md`）、信任房间自动写入偏好与三态分离（含 `adopted / rejected` 回传）。
  5. 轻量 DRI 权限（单人直通 / 指定 DRI 与转交 / 可选会签），同步清理既有 `rooms.mode` 语义。
- **阶段验收标准**：长讨论群接入新 Agent 不再灌入全量历史；决策可评审、可版本化回写、可推翻替代，不再覆盖旧文件。

### Phase 2：决策驱动路线图（核心差异化）
- **交付范围**：
  1. `Project → Milestone → Work Item ↔ Task Room` 完整数据层与服务端 API。
  2. 本地只读 AI 生成结构化决策草案与 **Roadmap Patch（含来源、推断标注、置信度与 Diff 预览）**，支持编辑、勾选应用与回滚。
  3. 桌面端 `LeftRail` 新增「项目」一级视图（路线图与工单、项目决策账本），支持工单懒创建预载上游契约的任务群，同时保留独立快速群入口。
- **阶段验收标准**：从一次群聊对齐产出的 Decision，经人工确认 Diff 后自动生成里程碑与功能级工单，并一键开启预载上游契约的下游任务群。

### Phase 3：证据闭环与团队治理（规模化演进）
- **交付范围**：
  1. 标准化 `Evidence` 接入（本地测试结果、commit/PR 链接、工件、人工签收、线上验证），驱动工单 `Verified` 与里程碑双进度条。
  2. 启用完整治理策略配置：DRI 缺席代理、按决策类型授权范围、组件必审人映射、决策超时升级与紧急变更审计通道。
- **阶段验收标准**：里程碑完成度完全由可追溯的验收证据支撑，多人跨团队协作具备清晰授权与兜底机制。
