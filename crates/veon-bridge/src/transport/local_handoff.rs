//! One private delivery. No room events, decision projection or runtime-session changes.
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use rusqlite::{OptionalExtension, params};
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DeviceId, ParticipantId, ParticipantKind,
    ParticipantStatus, ParticipantSummary, RoomSnapshotPayload, UserId,
};

use super::{BridgeClient, BridgeConnectionStatus, LocalParticipantBinding};
use crate::adapter::LocalHandoffStatus;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::state::LocalStateStore;

#[cfg(test)]
mod tests;

const DELIVERY_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_TEXT_UNITS: usize = 16_000;

impl BridgeClient {
    /// The caller must load a fresh snapshot, never one supplied by the webview.
    pub async fn send_local_handoff(
        &self,
        snapshot: &RoomSnapshotPayload,
        participant_id: ParticipantId,
        expected_session_id: &str,
        request_id: &str,
        text: &str,
    ) -> LocalHandoffStatus {
        let BridgeConnectionStatus::Connected { ack } = self.connection_status() else {
            return LocalHandoffStatus::Manual;
        };
        let room_id = snapshot.room.id;
        let Some(participant) = snapshot
            .participants
            .iter()
            .find(|p| p.id == participant_id)
        else {
            return LocalHandoffStatus::Manual;
        };
        let Some(binding) = self.binding_for(room_id, participant_id).await else {
            return LocalHandoffStatus::Manual;
        };
        if self.device_id().ok() != Some(ack.device_id)
            || !valid_target(
                participant,
                &binding,
                ack.user_id,
                ack.device_id,
                expected_session_id,
            )
            || !self.is_owned_participant(room_id, participant_id).await
            || !valid_input(request_id, text)
        {
            return LocalHandoffStatus::Manual;
        }

        let receipt = Receipt::new(&self.state, request_id, participant, text);
        if let Some(result) = receipt.previous() {
            return result;
        }
        if snapshot
            .active_turn
            .as_ref()
            .is_some_and(|t| t.participant_id == participant_id)
            || snapshot
                .active_turns
                .iter()
                .any(|t| t.turn.participant_id == participant_id)
            || snapshot
                .queued_turns
                .iter()
                .any(|t| t.participant_id == participant_id)
        {
            return LocalHandoffStatus::Busy;
        }
        deliver(&binding, expected_session_id, text, &receipt).await
    }
}

fn valid_input(request_id: &str, text: &str) -> bool {
    request_id.len() == 36
        && request_id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
        && !text.trim().is_empty()
        && !text.contains('\0')
        && text.encode_utf16().count() <= MAX_TEXT_UNITS
}

fn valid_target(
    p: &ParticipantSummary,
    binding: &LocalParticipantBinding,
    owner: UserId,
    device: DeviceId,
    expected_session_id: &str,
) -> bool {
    p.room_id == binding.room_id
        && p.id == binding.participant_id
        && p.kind == ParticipantKind::Agent
        && p.owner_user_id == owner
        && p.device_id == Some(device)
        && p.status == ParticipantStatus::Live
        && p.capability_mode == Some(AdapterCapabilityMode::Active)
        && p.adapter_kind == Some(binding.adapter.kind())
        && !expected_session_id.trim().is_empty()
        && !expected_session_id.starts_with('-')
        && p.local_session_ref.as_deref() == Some(expected_session_id)
}

async fn deliver(
    binding: &LocalParticipantBinding,
    session_id: &str,
    text: &str,
    receipt: &Receipt<'_>,
) -> LocalHandoffStatus {
    let adapter = &binding.adapter;
    let Some(_lease) = SessionLease::acquire(adapter.kind(), session_id) else {
        return LocalHandoffStatus::Busy;
    };
    let Ok(policy) = ReadOnlySandboxPolicy::new(binding.workspace_root.clone()) else {
        return LocalHandoffStatus::Manual;
    };
    let Ok(sessions) = adapter.discover_sessions().await else {
        return LocalHandoffStatus::Manual;
    };
    let Some(session) = sessions
        .iter()
        .find(|s| s.session_id == session_id && s.adapter_kind == adapter.kind())
    else {
        return LocalHandoffStatus::Manual;
    };
    if session.active_writer_detected {
        return LocalHandoffStatus::Busy;
    }
    if session
        .workspace_path
        .as_deref()
        .and_then(|path| path.canonicalize().ok())
        .as_deref()
        != Some(policy.workspace_root())
    {
        return LocalHandoffStatus::Manual;
    }
    if !receipt.reserve() {
        return receipt
            .previous()
            .unwrap_or(LocalHandoffStatus::Unconfirmed);
    }
    let status = tokio::time::timeout(
        DELIVERY_TIMEOUT,
        adapter.send_local_handoff(policy.workspace_root(), &session.session_id, text),
    )
    .await
    .unwrap_or(LocalHandoffStatus::Unconfirmed);
    receipt.finish(status)
}

// One original session can be mounted in multiple rooms. Hold no OS mutex across an await.
type SessionKey = (AdapterKind, String);
static ACTIVE: LazyLock<Mutex<HashSet<SessionKey>>> = LazyLock::new(Mutex::default);

struct SessionLease(SessionKey);

impl SessionLease {
    fn acquire(kind: AdapterKind, session: &str) -> Option<Self> {
        let key = (kind, session.to_owned());
        ACTIVE.lock().ok()?.insert(key.clone()).then(|| Self(key))
    }
}

impl Drop for SessionLease {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock() {
            active.remove(&self.0);
        }
    }
}

/// Reserve before launching a CLI. If the app crashes, the ambiguous attempt must
/// survive restart. Store neither the prompt nor session identifiers.
struct Receipt<'a> {
    store: &'a LocalStateStore,
    key: String,
    delivered: String,
}

impl<'a> Receipt<'a> {
    fn new(store: &'a LocalStateStore, id: &str, p: &ParticipantSummary, text: &str) -> Self {
        let key = format!("private_handoff:{}", id.to_ascii_lowercase());
        // A changed target or preview must not reuse a previous success indication.
        let mut hash = DefaultHasher::new();
        (
            &key,
            p.room_id,
            p.id,
            p.owner_user_id,
            &p.local_session_ref,
            text,
        )
            .hash(&mut hash);
        Self {
            store,
            key,
            delivered: format!("delivered:{:016x}", hash.finish()),
        }
    }

    fn previous(&self) -> Option<LocalHandoffStatus> {
        let Ok(conn) = self.store.connect() else {
            return Some(LocalHandoffStatus::Unconfirmed);
        };
        match conn
            .query_row(
                "SELECT value FROM bridge_meta WHERE key = ?1",
                [&self.key],
                |row| row.get::<_, String>(0),
            )
            .optional()
        {
            Ok(None) => None,
            Ok(Some(value)) if value == self.delivered => Some(LocalHandoffStatus::Delivered),
            _ => Some(LocalHandoffStatus::Unconfirmed),
        }
    }

    fn reserve(&self) -> bool {
        self.store.connect().is_ok_and(|conn| {
            matches!(
                conn.execute(
                    "INSERT OR IGNORE INTO bridge_meta (key, value) VALUES (?1, 'unconfirmed')",
                    [&self.key],
                ),
                Ok(1)
            )
        })
    }

    fn finish(&self, status: LocalHandoffStatus) -> LocalHandoffStatus {
        let Ok(conn) = self.store.connect() else {
            return LocalHandoffStatus::Unconfirmed;
        };
        let updated = match status {
            LocalHandoffStatus::Delivered => conn.execute(
                "UPDATE bridge_meta SET value = ?2 WHERE key = ?1",
                params![self.key, self.delivered],
            ),
            LocalHandoffStatus::Manual | LocalHandoffStatus::Busy => {
                conn.execute("DELETE FROM bridge_meta WHERE key = ?1", [&self.key])
            }
            LocalHandoffStatus::Unconfirmed => return status,
        };
        if matches!(updated, Ok(1)) {
            status
        } else {
            LocalHandoffStatus::Unconfirmed
        }
    }
}
