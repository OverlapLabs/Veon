use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use veon_protocol::{
    AdapterKind, DecisionStatus, DecisionSyncPayload, MessageId, SessionAttachMode,
};

use crate::error::BridgeError;

/// Writes a self-contained team decision handoff into the workspace Veon room directory.
///
/// Strictly writes only Veon metadata files. It never modifies repository source files.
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
    let slug = decision_slug(&payload.content);
    let target = decisions_dir.join(format!("{version:03}-{slug}.md"));
    let legacy_target = room_dir.join("decision.md");
    let current_target = room_dir.join("current.md");
    let resume = resume_command(payload);
    let markdown = format!(
        "# Veon Decision Handoff\n\n\
         - **Room ID**: `{}`\n\
         - **Decision ID**: `{}`\n\
         - **Version**: `{}`\n\
         - **Status**: `{}`\n\
         - **Source Checkpoint ID**: `{}`\n\
         - **Participant ID**: `{}`\n\
         - **Adapter**: `{}`\n\
         - **Source Session Ref**: `{}`\n\
         - **Runtime / Fork Session Ref**: `{}`\n\
         - **Source Message IDs**: `{}`\n\
         - **Attach Mode**: `{}`\n\
         - **Resume Command**: `{}`\n\
         - **Synced At**: `{}`\n\n\
         ## Human Confirmation\n\n\
         {}\n\n\
         ## Selected Proposal(s)\n\n\
         {}\n\n\
         ## Recent Room Alignment\n\n\
         {}\n\n\
         ## Agent Conclusions\n\n\
         {}\n\n\
         ## Rejected Options\n\n\
         {}\n\n\
         ## Assigned Actions\n\n\
         {}\n\n\
         ## Referenced Files\n\n\
         {}\n\n\
         ## Continue\n\n\
         Read this handoff before changing code. For a GUI session, paste the following instruction\n\
         into the original conversation:\n\n\
         > Read `@.veon/rooms/{}/decision.md`. It contains the human-confirmed team plan,\n\
         > discussion context, Agent conclusions, and referenced files. Review it against the\n\
         > current conversation, explain the implementation steps, then wait for confirmation\n\
         > before making changes.\n",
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
        render_rejected_options(payload),
        render_agent_actions(payload),
        render_items(&payload.referenced_files, "暂无关联文件。"),
        payload.room_id,
    );

    write_atomic(&target, &markdown)?;
    write_atomic(&current_target, &markdown)?;
    // Keep the v1 path as a compatibility pointer containing the same immutable snapshot.
    write_atomic(&legacy_target, &markdown)?;
    Ok(target)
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
            // Antigravity GUI IDs live in a separate store and cannot be resumed by `agy`.
            // The adapter may promote a verified CLI shadow ID into runtime_session_ref.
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

fn render_rejected_options(payload: &DecisionSyncPayload) -> String {
    if payload.rejected_options.is_empty() {
        return "没有明确否决的方案。".to_owned();
    }
    payload
        .rejected_options
        .iter()
        .map(|item| format!("- **{}**：{}", item.option, item.reason))
        .collect::<Vec<_>>()
        .join("\n")
}

fn render_agent_actions(payload: &DecisionSyncPayload) -> String {
    if payload.agent_actions.is_empty() {
        return "暂无定向行动清单。".to_owned();
    }
    payload
        .agent_actions
        .iter()
        .map(|item| {
            let owner = item
                .participant_id
                .map_or_else(|| "unassigned".to_owned(), |id| id.to_string());
            let modules = if item.target_modules.is_empty() {
                "未指定模块".to_owned()
            } else {
                item.target_modules.join(", ")
            };
            let boundary = item.boundary.as_deref().unwrap_or("未指定");
            format!(
                "- **{}**（owner `{owner}`）\n  - 模块：{modules}\n  - 产出：{}\n  - 边界：{boundary}",
                item.title, item.expected_output
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use veon_protocol::{AdapterKind, DecisionId, MessageId, ParticipantId, RoomId};

    use super::*;

    #[test]
    fn writes_self_contained_decision_handoff_atomically() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let source_message_id = MessageId::new();
        let payload = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("codex-thread-123".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "就按这个结果".to_owned(),
            source_message_ids: vec![source_message_id],
            selected_proposals: vec!["Use next_cursor after page 1.".to_owned()],
            discussion_summary: "- Codex: The endpoint already returns a cursor.".to_owned(),
            agent_conclusions: vec!["Codex: Preserve total on the first page.".to_owned()],
            referenced_files: vec!["api/feed.ts".to_owned()],
            runtime_session_ref: Some("codex-fork-456".to_owned()),
            adapter_kind: Some(AdapterKind::Codex),
            ..Default::default()
        };

        let path = write_decision_file(dir.path(), &payload)?;
        assert!(path.exists());
        assert!(path.to_string_lossy().contains("/decisions/001-"));
        assert!(
            dir.path()
                .join(".veon")
                .join("rooms")
                .join(payload.room_id.to_string())
                .join("current.md")
                .exists()
        );
        assert!(
            dir.path()
                .join(".veon")
                .join("rooms")
                .join(payload.room_id.to_string())
                .join("decision.md")
                .exists()
        );
        let body = fs::read_to_string(&path)?;
        assert!(body.contains("就按这个结果"));
        assert!(body.contains("codex-thread-123"));
        assert!(body.contains("codex-fork-456"));
        assert!(body.contains(&source_message_id.to_string()));
        assert!(body.contains("api/feed.ts"));
        assert!(body.contains("Use next_cursor after page 1."));
        assert!(body.contains("codex exec resume codex-fork-456"));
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
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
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
