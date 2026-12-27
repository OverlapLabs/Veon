use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use veon_protocol::{
    AdapterKind, AgentActionItem, DecisionRecord, DecisionStatus, DecisionSyncPayload, MessageId,
    ParticipantId, RoomId, SessionAttachMode,
};

use crate::error::BridgeError;

/// Writes a self-contained, 4-section team decision handoff into `.veon/rooms/<room_id>/decisions/`
/// and refreshes `.veon/rooms/<room_id>/current.md` from all active (non-Superseded) decisions.
///
/// Strictly writes only Veon metadata files. Never modifies repository source files.
pub fn write_decision_file(
    workspace_root: &Path,
    payload: &DecisionSyncPayload,
) -> Result<PathBuf, BridgeError> {
    let room_dir = workspace_root
        .join(".veon")
        .join("rooms")
        .join(payload.room_id.to_string());
    let decisions_dir = room_dir.join("decisions");
    fs::create_dir_all(&decisions_dir)?;

    let version = payload.version.max(1);
    let slug_src = if payload.title.trim().is_empty() {
        payload.content.as_str()
    } else {
        payload.title.as_str()
    };
    let slug = decision_slug(slug_src);
    let target = decisions_dir.join(format!("{version:03}-{slug}.md"));
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("projection.md");

    let markdown = render_versioned_projection(payload, version, file_name);
    write_atomic(&target, &markdown)?;

    let current_md = if payload.active_decisions.is_empty() {
        markdown
    } else {
        render_current_summary(
            payload.room_id,
            payload.participant_id,
            &payload.active_decisions,
        )
    };
    write_atomic(&room_dir.join("current.md"), &current_md)?;
    Ok(target)
}

/// Losslessly rebuilds `.veon/rooms/<room_id>/decisions/*.md` and `current.md` from the server's
/// authoritative effective decisions list.
pub fn rebuild_room_projections(
    workspace_root: &Path,
    room_id: RoomId,
    participant_id: ParticipantId,
    decisions: &[DecisionRecord],
) -> Result<PathBuf, BridgeError> {
    let room_dir = workspace_root
        .join(".veon")
        .join("rooms")
        .join(room_id.to_string());
    let decisions_dir = room_dir.join("decisions");
    fs::create_dir_all(&decisions_dir)?;

    let active: Vec<DecisionRecord> = decisions
        .iter()
        .filter(|d| d.status.is_effective_baseline())
        .cloned()
        .collect();

    for decision in &active {
        let payload = DecisionSyncPayload {
            decision_id: decision.id,
            room_id,
            participant_id,
            title: decision.title.clone(),
            content: decision.content.clone(),
            source_message_ids: decision.source_message_ids.clone(),
            selected_proposals: decision.selected_proposals.clone(),
            discussion_summary: decision.discussion_summary.clone(),
            agent_conclusions: decision.agent_conclusions.clone(),
            referenced_files: decision.referenced_files.clone(),
            version: decision.version.max(1),
            status: decision.status,
            rejected_options: decision.rejected_options.clone(),
            agent_actions: decision.agent_actions.clone(),
            source_checkpoint_id: decision.source_checkpoint_id,
            active_decisions: active.clone(),
            ..Default::default()
        };
        let _ = write_decision_file(workspace_root, &payload)?;
    }

    let current_path = room_dir.join("current.md");
    let current_md = render_current_summary(room_id, participant_id, &active);
    write_atomic(&current_path, &current_md)?;
    Ok(current_path)
}

fn render_versioned_projection(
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

fn render_current_summary(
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

/// Builds the short prompt used when a decision is sent directly to a local agent session.
pub fn decision_followup_prompt(payload: &DecisionSyncPayload, decision_file: &Path) -> String {
    format!(
        "Veon group decision synced for room {} (decision {}).\n\
         The human confirmed this plan:\n\n{}\n\n\
         Full handoff: {}\n\n\
         Review the decision against the current conversation and workspace. Do not edit files.\n\
         Acknowledge the plan and state the next implementation steps, then wait for confirmation.",
        payload.room_id,
        payload.decision_id,
        payload.content.trim(),
        decision_file.display()
    )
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

fn write_atomic(path: &Path, contents: &str) -> Result<(), BridgeError> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, contents)?;
    fs::rename(tmp, path)?;
    Ok(())
}

fn decision_slug(content: &str) -> String {
    let slug: String = content
        .chars()
        .flat_map(char::to_lowercase)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "decision".to_owned()
    } else {
        trimmed.chars().take(56).collect()
    }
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

#[cfg(test)]
mod tests {
    use veon_protocol::{
        AdapterKind, AgentActionItem, DecisionId, DecisionKind, MessageId, ParticipantId,
        RejectedOption, RoomId, UserId, VerificationStatus,
    };

    use super::*;

    #[test]
    fn writes_four_section_projection_with_teammate_boundaries()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let source_message_id = MessageId::new();
        let my_agent = ParticipantId::new();
        let teammate_agent = ParticipantId::new();
        let payload = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: my_agent,
            local_session_ref: Some("codex-thread-123".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            title: "Cursor Pagination Contract".to_owned(),
            content: "就按这个结果".to_owned(),
            source_message_ids: vec![source_message_id],
            selected_proposals: vec!["Use next_cursor after page 1.".to_owned()],
            discussion_summary: "- Codex: The endpoint already returns a cursor.".to_owned(),
            agent_conclusions: vec!["Codex: Preserve total on the first page.".to_owned()],
            referenced_files: vec!["api/feed.ts".to_owned()],
            runtime_session_ref: Some("codex-fork-456".to_owned()),
            adapter_kind: Some(AdapterKind::Codex),
            rejected_options: vec![RejectedOption {
                option: "Offset pagination".to_owned(),
                reason: "Drifts on live inserts".to_owned(),
            }],
            agent_actions: vec![
                AgentActionItem {
                    participant_id: Some(my_agent),
                    owner_user_id: None,
                    title: "Implement server cursor".to_owned(),
                    target_modules: vec!["crates/veon-server".to_owned()],
                    expected_output: "Cursor API".to_owned(),
                    boundary: Some("Keep protocol additive".to_owned()),
                },
                AgentActionItem {
                    participant_id: Some(teammate_agent),
                    owner_user_id: None,
                    title: "Update desktop feed".to_owned(),
                    target_modules: vec!["apps/desktop/src".to_owned()],
                    expected_output: "Infinite scroll".to_owned(),
                    boundary: None,
                },
            ],
            ..Default::default()
        };

        let path = write_decision_file(dir.path(), &payload)?;
        assert!(
            path.to_string_lossy()
                .contains("/decisions/001-cursor-pagination-contract.md")
        );
        let body = fs::read_to_string(&path)?;
        assert!(body.contains("1. 团队公共契约"));
        assert!(body.contains("2. 明确否决项与约束"));
        assert!(body.contains("Offset pagination"));
        assert!(body.contains("3. 仅属于当前 Agent 的行动清单"));
        assert!(body.contains("Implement server cursor"));
        assert!(body.contains("4. 其他成员 / Agent 的改动边界"));
        assert!(body.contains("请勿越界修改"));
        assert!(body.contains("apps/desktop/src"));
        assert!(body.contains("codex exec resume codex-fork-456"));
        Ok(())
    }

    #[test]
    fn rebuild_room_projections_excludes_superseded_decisions()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let room_id = RoomId::new();
        let pid = ParticipantId::new();
        let uid = UserId::new();
        let now = Utc::now();
        let make = |version, title: &str, status| DecisionRecord {
            id: DecisionId::new(),
            room_id,
            author_user_id: uid,
            title: title.to_owned(),
            content: format!("Body for {title}"),
            decision_kind: DecisionKind::Implementation,
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
            version,
            status,
            rejected_options: Vec::new(),
            agent_actions: Vec::new(),
            source_checkpoint_id: None,
            evidence_refs: Vec::new(),
            evidences: Vec::new(),
            ai_provenance: None,
            supersedes_decision_id: None,
            required_approver_user_ids: Vec::new(),
            approved_by_user_ids: Vec::new(),
            confirmed_by_user_id: Some(uid),
            confirmed_at: Some(now),
            emergency_override: false,
            emergency_reason: None,
            verification_status: VerificationStatus::Unknown,
            created_at: now,
            acks: Vec::new(),
        };

        let current_path = rebuild_room_projections(
            dir.path(),
            room_id,
            pid,
            &[
                make(1, "Superseded Old Plan", DecisionStatus::Superseded),
                make(2, "Active New Plan", DecisionStatus::Confirmed),
            ],
        )?;
        let content = fs::read_to_string(current_path)?;
        assert!(content.contains("Active New Plan"));
        assert!(!content.contains("Superseded Old Plan"));
        Ok(())
    }

    #[test]
    fn does_not_offer_gui_id_as_agy_resume_command() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let payload = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("gui-origin-123".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Use the agreed API contract.".to_owned(),
            runtime_session_ref: None,
            adapter_kind: Some(AdapterKind::Antigravity),
            ..Default::default()
        };

        let body = fs::read_to_string(write_decision_file(dir.path(), &payload)?)?;
        assert!(body.contains("use the selected session surface"));
        assert!(!body.contains("agy --resume gui-origin-123"));
        Ok(())
    }
}
