use std::fs;
use std::path::{Path, PathBuf};

use veon_protocol::{DecisionRecord, DecisionSyncPayload, ParticipantId, RoomId};

use crate::error::BridgeError;
use crate::writeback_render::{render_current_summary, render_versioned_projection};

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

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{
        AdapterKind, AgentActionItem, DecisionId, DecisionKind, DecisionStatus, MessageId,
        ParticipantId, RejectedOption, RoomId, SessionAttachMode, UserId, VerificationStatus,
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
