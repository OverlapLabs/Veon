use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use veon_protocol::DecisionSyncPayload;

use crate::error::BridgeError;

/// Writes an agreed team decision into `<workspace>/.veon/rooms/<room_id>/decision.md`.
///
/// Strictly writes only Veon metadata files; never modifies repository source files.
pub fn write_decision_file(
    workspace_root: &Path,
    payload: &DecisionSyncPayload,
) -> Result<PathBuf, BridgeError> {
    let room_dir = workspace_root
        .join(".veon")
        .join("rooms")
        .join(payload.room_id.to_string());
    fs::create_dir_all(&room_dir)?;

    let target = room_dir.join("decision.md");
    let tmp = room_dir.join(format!(".decision.{}.tmp", payload.decision_id));

    let markdown = format!(
        "# Veon Group Decision\n\n\
         - **Room ID**: `{}`\n\
         - **Decision ID**: `{}`\n\
         - **Participant ID**: `{}`\n\
         - **Session Ref**: `{}`\n\
         - **Attach Mode**: `{:?}`\n\
         - **Synced At**: `{}`\n\n\
         ## Agreed Decision\n\n\
         {}\n",
        payload.room_id,
        payload.decision_id,
        payload.participant_id,
        payload.local_session_ref.as_deref().unwrap_or("unassigned"),
        payload.attach_mode,
        Utc::now().to_rfc3339(),
        payload.content.trim(),
    );

    fs::write(&tmp, markdown)?;
    fs::rename(&tmp, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use veon_protocol::{DecisionId, ParticipantId, RoomId, SessionAttachMode};

    use super::*;

    #[test]
    fn writes_structured_decision_markdown_atomically() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let payload = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("codex-thread-123".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Keep total on page 1, use next_cursor for subsequent pages.".to_owned(),
        };

        let path = write_decision_file(dir.path(), &payload)?;
        assert!(path.exists());
        let body = fs::read_to_string(&path)?;
        assert!(body.contains("Keep total on page 1"));
        assert!(body.contains("codex-thread-123"));
        Ok(())
    }
}
