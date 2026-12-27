use std::fmt::Write as _;

use chrono::Utc;
use veon_protocol::{
    AdapterKind, AgentActionItem, DecisionRecord, DecisionStatus, DecisionSyncPayload, MessageId,
    ParticipantId, RoomId, SessionAttachMode,
};

pub(crate) fn render_versioned_projection(
    payload: &DecisionSyncPayload,
    version: u32,
    file_name: &str,
) -> String {
    let resume = resume_command(payload);
    let title = if payload.title.trim().is_empty() {
        "Veon Decision Handoff"
    } else {
        payload.title.trim()
    };
    let (my_actions, other_boundaries) =
        partition_agent_actions(&payload.agent_actions, payload.participant_id);

    format!(
        "# {title}\n\n\
         - **Room ID**: `{}`\n\
         - **Decision ID**: `{}`\n\
         - **Version**: `v{}`\n\
         - **Status**: `{}`\n\
         - **Source Checkpoint ID**: `{}`\n\
         - **Target Participant ID**: `{}`\n\
         - **Adapter**: `{}`\n\
         - **Source Session Ref**: `{}`\n\
         - **Runtime / Fork Session Ref**: `{}`\n\
         - **Source Message IDs**: `{}`\n\
         - **Attach Mode**: `{}`\n\
         - **Resume Command**: `{}`\n\
         - **Synced At**: `{}`\n\n\
         ## 1. 团队公共契约 (Team Contract)\n\n\
         {}\n\n\
         ### Selected Proposal(s)\n\n\
         {}\n\n\
         ### Recent Room Alignment\n\n\
         {}\n\n\
         ### Agent Conclusions\n\n\
         {}\n\n\
         ### Referenced Files\n\n\
         {}\n\n\
         ## 2. 明确否决项与约束 (Rejected Options & Constraints)\n\n\
         {}\n\n\
         ## 3. 仅属于当前 Agent 的行动清单 (Your Assigned Actions)\n\n\
         {}\n\n\
         ## 4. 其他成员 / Agent 的改动边界 — 请勿越界修改 (Other Boundaries — Do Not Modify)\n\n\
         {}\n\n\
         ## Continue\n\n\
         Read this handoff before changing code. For a GUI session, paste the following instruction\n\
         into the original conversation:\n\n\
         > Read `@.veon/rooms/{}/decisions/{file_name}` (and `@.veon/rooms/{}/current.md`). It contains\n\
         > the human-confirmed team contract, rejected options, your assigned actions, and teammates'\n\
         > off-limits boundaries. Review it against the current conversation, explain the\n\
         > implementation steps, then wait for confirmation before making changes.\n",
        payload.room_id,
        payload.decision_id,
        version,
        decision_status_label(payload.status),
        payload
            .source_checkpoint_id
            .map_or_else(|| "unassigned".to_owned(), |id| id.to_string()),
        payload.participant_id,
        adapter_label(payload.adapter_kind),
        payload.local_session_ref.as_deref().unwrap_or("unassigned"),
        payload
            .runtime_session_ref
            .as_deref()
            .unwrap_or("unassigned"),
        render_message_ids(&payload.source_message_ids),
        attach_mode_label(payload.attach_mode),
        resume
            .as_deref()
            .unwrap_or("use the selected session surface"),
        Utc::now().to_rfc3339(),
        payload.content.trim(),
        render_items(&payload.selected_proposals, "没有单独选中的方案消息。"),
        if payload.discussion_summary.trim().is_empty() {
            "暂无可附带的群聊摘要。"
        } else {
            payload.discussion_summary.trim()
        },
        render_items(&payload.agent_conclusions, "暂无 Agent 结论。"),
        render_items(&payload.referenced_files, "暂无关联文件。"),
        render_rejected_options(&payload.rejected_options),
        render_action_list(&my_actions, "暂无专属定向行动，请遵循上方团队公共契约。"),
        render_other_boundaries(&other_boundaries),
        payload.room_id,
        payload.room_id,
    )
}

pub(crate) fn render_current_summary(
    room_id: RoomId,
    participant_id: ParticipantId,
    decisions: &[DecisionRecord],
) -> String {
    let active: Vec<_> = decisions
        .iter()
        .filter(|d| d.status.is_effective_baseline())
        .collect();
    let mut out = String::new();
    let _ = writeln!(out, "# Veon Active Decisions Projection");
    let _ = writeln!(out, "- **Room ID**: `{room_id}`");
    let _ = writeln!(out, "- **Target Participant ID**: `{participant_id}`");
    let _ = writeln!(out, "- **Active Decisions**: `{}`", active.len());
    let _ = writeln!(out, "- **Generated At**: `{}`\n", Utc::now().to_rfc3339());

    if active.is_empty() {
        out.push_str("当前没有生效决策（已替代的旧决策已自动排除）。\n");
        return out;
    }

    for decision in active {
        let title = if decision.title.trim().is_empty() {
            "Decision"
        } else {
            decision.title.trim()
        };
        let _ = writeln!(
            out,
            "## [v{} · {}] {title} (`{}`)\n",
            decision.version.max(1),
            decision_status_label(decision.status),
            decision.id
        );
        let _ = writeln!(out, "{}\n", decision.content.trim());
        if !decision.rejected_options.is_empty() {
            let _ = writeln!(
                out,
                "### 明确否决项\n{}\n",
                render_rejected_options(&decision.rejected_options)
            );
        }
        let (mine, others) = partition_agent_actions(&decision.agent_actions, participant_id);
        if !mine.is_empty() {
            let _ = writeln!(out, "### 你的行动清单\n{}\n", render_action_list(&mine, ""));
        }
        if !others.is_empty() {
            let _ = writeln!(
                out,
                "### 其他成员边界（请勿越界修改）\n{}\n",
                render_other_boundaries(&others)
            );
        }
    }
    out
}

fn partition_agent_actions(
    actions: &[AgentActionItem],
    target_participant_id: ParticipantId,
) -> (Vec<&AgentActionItem>, Vec<&AgentActionItem>) {
    let mut mine = Vec::new();
    let mut others = Vec::new();
    for action in actions {
        match action.participant_id {
            Some(pid) if pid != target_participant_id => others.push(action),
            _ => mine.push(action),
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
            format!(
                "- **请勿越界修改** `{modules}`（归属 `{owner}`：{} — 产出：{}）",
                item.title, item.expected_output
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn adapter_label(adapter: Option<AdapterKind>) -> &'static str {
    match adapter {
        Some(AdapterKind::Antigravity) => "Antigravity",
        Some(AdapterKind::ClaudeCode) => "Claude Code",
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
        .runtime_session_ref
        .as_deref()
        .or_else(|| {
            (payload.adapter_kind != Some(AdapterKind::Antigravity))
                .then_some(payload.local_session_ref.as_deref())
                .flatten()
        })
        .map(str::trim)
        .filter(|id| !id.is_empty())?;
    match payload.adapter_kind {
        Some(AdapterKind::Antigravity) => Some(format!("agy --resume {session_id}")),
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

const fn decision_status_label(status: DecisionStatus) -> &'static str {
    match status {
        DecisionStatus::Draft => "draft",
        DecisionStatus::Confirmed => "confirmed",
        DecisionStatus::HandedOff => "handed_off",
        DecisionStatus::Verified => "verified",
        DecisionStatus::Superseded => "superseded",
    }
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
