use std::fmt::Write as _;
use std::path::Path;

use veon_protocol::{
    AdapterKind, AgentActionItem, CheckpointId, DecisionId, DecisionRecord, DecisionSyncPayload,
    MessageId, ParticipantId, RejectedOption, RoomId, SessionAttachMode,
};

/// Only team-visible fields can reach the shared files. Session references, commands and
/// action assignments belong exclusively to the participant's handoff.
pub(super) struct Contract<'a> {
    pub id: DecisionId,
    pub version: u32,
    title: &'a str,
    content: &'a str,
    source_checkpoint_id: Option<CheckpointId>,
    source_message_ids: &'a [MessageId],
    referenced_files: &'a [String],
    rejected_options: &'a [RejectedOption],
    supersedes: Option<DecisionId>,
}

impl<'a> From<&'a DecisionRecord> for Contract<'a> {
    fn from(record: &'a DecisionRecord) -> Self {
        Self {
            id: record.id,
            version: record.version.max(1),
            title: record.title.trim(),
            content: record.content.trim(),
            source_checkpoint_id: record.source_checkpoint_id,
            source_message_ids: &record.source_message_ids,
            referenced_files: &record.referenced_files,
            rejected_options: &record.rejected_options,
            supersedes: record.supersedes_decision_id,
        }
    }
}

impl<'a> From<&'a DecisionSyncPayload> for Contract<'a> {
    fn from(payload: &'a DecisionSyncPayload) -> Self {
        Self {
            id: payload.decision_id,
            version: payload.version.max(1),
            title: payload.title.trim(),
            content: payload.content.trim(),
            source_checkpoint_id: payload.source_checkpoint_id,
            source_message_ids: &payload.source_message_ids,
            referenced_files: &payload.referenced_files,
            rejected_options: &payload.rejected_options,
            supersedes: None,
        }
    }
}

impl Contract<'_> {
    pub fn path(&self) -> String {
        format!("decisions/{}/v{}.md", self.id, self.version)
    }

    fn title(&self) -> &str {
        if self.title.is_empty() {
            "团队决策"
        } else {
            self.title
        }
    }

    fn terms(&self) -> String {
        let mut body = String::new();
        if let Some(previous) = self.supersedes {
            let _ = writeln!(
                body,
                "> 已替代决策 `{previous}`，旧结论与交接指令已失效。\n"
            );
        }
        let _ = writeln!(body, "{}\n", self.content);
        if !self.rejected_options.is_empty() {
            let _ = writeln!(
                body,
                "### 明确否决项与约束\n\n{}\n",
                render_rejected_options(self.rejected_options)
            );
        }
        body
    }

    pub fn render(&self, room_id: RoomId) -> String {
        format!(
            "# {} · v{}\n\n\
             - Room ID: `{room_id}`\n\
             - Decision ID: `{}`\n\
             - Source Checkpoint ID: `{}`\n\
             - Source Message IDs: `{}`\n\n\
             > 这是确认时的契约快照。执行前请在 [当前生效决策](../../current.md) 核对决策 ID 与版本。\n\n\
             ## 团队公共契约\n\n{}\
             ### 关联文件\n\n{}\n",
            self.title(),
            self.version,
            self.id,
            self.source_checkpoint_id
                .map_or_else(|| "none".to_owned(), |id| id.to_string()),
            render_message_ids(self.source_message_ids),
            self.terms(),
            render_items(self.referenced_files, "暂无关联文件。"),
        )
    }

    pub fn summary(&self) -> String {
        format!(
            "## [{} · v{}]({}) (`{}`)\n\n{}",
            self.title(),
            self.version,
            self.path(),
            self.id,
            self.terms()
        )
    }
}

pub(super) fn render_handoff(payload: &DecisionSyncPayload) -> String {
    let resume = resume_command(payload);
    let (my_actions, other_boundaries) =
        partition_agent_actions(&payload.agent_actions, payload.participant_id);
    let contract = Contract::from(payload);
    format!(
        "# {} · v{} · 定向交接\n\n\
         - Room ID: `{}`\n\
         - Decision ID: `{}`\n\
         - Target Participant ID: `{}`\n\
         - Adapter: `{}`\n\
         - Source Session Ref: `{}`\n\
         - Runtime / Fork Session Ref: `{}`\n\
         - Attach Mode: `{}`\n\
         - Resume Command: `{}`\n\n\
         > 先查阅 [当前生效决策](../../current.md)。仅当列表中仍包含该决策 ID 和版本时，才可使用此交接。\n\n\
         ## 1. 团队公共契约\n\n[查看确认版本](../../{})\n\n\
         ## 2. 明确否决项与约束\n\n{}\n\n\
         ## 3. 仅属于当前 Agent 的行动清单\n\n{}\n\n\
         ## 4. 其他成员 / Agent 的改动边界\n\n{}\n\n\
         ## 继续执行\n\n{}\n",
        contract.title(),
        contract.version,
        payload.room_id,
        payload.decision_id,
        payload.participant_id,
        adapter_label(payload.adapter_kind),
        payload.local_session_ref.as_deref().unwrap_or("unassigned"),
        payload
            .runtime_session_ref
            .as_deref()
            .unwrap_or("unassigned"),
        attach_mode_label(payload.attach_mode),
        resume
            .as_deref()
            .unwrap_or("use the selected session surface"),
        contract.path(),
        render_rejected_options(&payload.rejected_options),
        render_action_list(&my_actions, "暂无专属行动，请等待明确分工。"),
        render_other_boundaries(&other_boundaries),
        crate::writeback::resume_instruction(payload),
    )
}

/// The original thread receives the assignment itself, never the local resume metadata.
pub(super) fn followup_material(payload: &DecisionSyncPayload, decision_file: &Path) -> String {
    let contract = payload
        .active_decisions
        .iter()
        .find(|d| {
            d.room_id == payload.room_id
                && d.id == payload.decision_id
                && d.version == payload.version
                && d.status.is_effective_baseline()
        })
        .map_or_else(|| Contract::from(payload), Contract::from);
    let (mine, others) = partition_agent_actions(&payload.agent_actions, payload.participant_id);
    let material = format!(
        "已确认决策《{}》\n\n{}\n你的分工（共 {} 项）\n{}\n\n其他成员的改动边界\n{}",
        contract.title(),
        contract.terms(),
        mine.len(),
        render_action_list(&mine, "暂无专属行动，请等待明确分工。"),
        render_other_boundaries(&others),
    );
    // The checkout can live outside the standard home directories. Keep its relative modules.
    let workspace = decision_file
        .ancestors()
        .find(|path| path.ends_with(".veon"))
        .and_then(Path::parent)
        .filter(|path| path.is_absolute() && path.parent().is_some())
        .and_then(Path::to_str);
    match workspace {
        Some(root) => material.replace(root, "[工作区]"),
        None => material,
    }
}

fn partition_agent_actions(
    actions: &[AgentActionItem],
    target_participant_id: ParticipantId,
) -> (Vec<&AgentActionItem>, Vec<&AgentActionItem>) {
    let mut mine = Vec::new();
    let mut others = Vec::new();
    for action in actions {
        match (action.participant_id, action.owner_user_id) {
            (Some(pid), Some(_)) if pid == target_participant_id => mine.push(action),
            (_, Some(_)) if !action.target_modules.is_empty() => others.push(action),
            _ => {}
        }
    }
    (mine, others)
}

fn render_action_list(actions: &[&AgentActionItem], empty_label: &str) -> String {
    if actions.is_empty() {
        return empty_label.to_owned();
    }
    actions
        .iter()
        .map(|item| {
            let modules = if item.target_modules.is_empty() {
                "未指定模块".to_owned()
            } else {
                item.target_modules.join(", ")
            };
            let boundary = item.boundary.as_deref().unwrap_or("遵循公共契约");
            format!(
                "- **{}**\n  - 目标模块：{modules}\n  - 预期产出：{}\n  - 约束边界：{boundary}",
                item.title, item.expected_output
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn render_other_boundaries(others: &[&AgentActionItem]) -> String {
    if others.is_empty() {
        return "无其他 Agent 专属边界声明。".to_owned();
    }
    others
        .iter()
        .map(|item| {
            let owner = item
                .participant_id
                .map_or_else(|| "teammate".to_owned(), |id| id.to_string());
            let modules = if item.target_modules.is_empty() {
                "其负责模块".to_owned()
            } else {
                item.target_modules.join(", ")
            };
            format!("- **请勿越界修改** `{modules}`（归属 `{owner}`）")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn adapter_label(adapter: Option<AdapterKind>) -> &'static str {
    match adapter {
        Some(AdapterKind::Antigravity) => "Antigravity",
        Some(AdapterKind::ClaudeCode) => "Claude Code",
        Some(AdapterKind::GrokBuild) => "Grok Build",
        Some(AdapterKind::Codex) => "Codex",
        Some(AdapterKind::Cursor) => "Cursor",
        Some(AdapterKind::OpenCode) => "OpenCode",
        Some(AdapterKind::Custom) => "Custom",
        None => "unknown",
    }
}

const fn attach_mode_label(mode: SessionAttachMode) -> &'static str {
    match mode {
        SessionAttachMode::ContinueInPlace => "continue_in_place",
        SessionAttachMode::ForkNewSession => "fork_new_session",
    }
}

fn resume_command(payload: &DecisionSyncPayload) -> Option<String> {
    let session_id = payload
        .local_session_ref
        .as_deref()
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && !id.starts_with('-')
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })?;
    match payload.adapter_kind {
        Some(AdapterKind::ClaudeCode) => Some(format!("claude --resume {session_id}")),
        Some(AdapterKind::Codex) => Some(format!("codex exec resume {session_id}")),
        _ => None,
    }
}

fn render_items(items: &[String], empty_label: &str) -> String {
    if items.is_empty() {
        return empty_label.to_owned();
    }
    items
        .iter()
        .map(|item| format!("- {item}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn render_message_ids(ids: &[MessageId]) -> String {
    if ids.is_empty() {
        return "none".to_owned();
    }
    ids.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

fn render_rejected_options(options: &[veon_protocol::RejectedOption]) -> String {
    if options.is_empty() {
        return "没有明确否决的方案。".to_owned();
    }
    options
        .iter()
        .map(|item| format!("- **{}**：{}", item.option, item.reason))
        .collect::<Vec<_>>()
        .join("\n")
}
