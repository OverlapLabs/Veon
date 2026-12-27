//! One private delivery. No room events, decision projection or runtime-session changes.
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use rusqlite::{OptionalExtension, params};
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DeviceId, ParticipantKind, ParticipantStatus,
    ParticipantSummary, RoomSnapshotPayload, UserId,
};

use super::{BridgeClient, BridgeConnectionStatus, LocalParticipantBinding};
use crate::adapter::LocalHandoffStatus;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::state::LocalStateStore;

mod preview;
use preview::PreviewClaim;
pub use preview::{HandoffPreview, LocalReceipt};

#[cfg(test)]
mod tests;

const DELIVERY_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_TEXT_UNITS: usize = 16_000;

impl BridgeClient {
    /// The caller must load a fresh snapshot, never one supplied by the webview.
    pub async fn send_local_handoff(
        &self,
        snapshot: &RoomSnapshotPayload,
        preview: &HandoffPreview,
        request_id: &str,
        replaces: Option<LocalReceipt>,
    ) -> LocalHandoffStatus {
        let participant_id = preview.participant_id;
        let expected_session_id = preview.expected_session_id.as_str();
        let text = preview.text.as_str();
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
        if preview.room_id != room_id
            || self.device_id().ok() != Some(ack.device_id)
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

        let Ok(key) = preview.index_key(ack.user_id, ack.device_id) else {
            return LocalHandoffStatus::Manual;
        };
        let mut receipt = Receipt::new(&self.state, request_id, participant, text);
        receipt.preview = Some(PreviewClaim {
            key,
            request_id: request_id.to_ascii_lowercase(),
            replaces,
        });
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
        deliver(&binding, expected_session_id, text, &receipt, || true).await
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

pub(super) async fn deliver(
    binding: &LocalParticipantBinding,
    session_id: &str,
    text: &str,
    receipt: &Receipt<'_>,
    still_allowed: impl Fn() -> bool,
) -> LocalHandoffStatus {
    let adapter = &binding.adapter;
    let Some(_lease) = SessionLease::acquire(adapter.kind(), session_id) else {
        return LocalHandoffStatus::Busy;
    };
    let Ok(policy) = ReadOnlySandboxPolicy::new(binding.workspace_root.clone()) else {
        return LocalHandoffStatus::Manual;
    };
    let lookup = adapter.clone();
    let id = session_id.to_owned();
    let Ok(Some(target)) =
        tokio::task::spawn_blocking(move || lookup.local_handoff_target(&id)).await
    else {
        return LocalHandoffStatus::Manual;
    };
    if target.active_writer_detected {
        return LocalHandoffStatus::Busy;
    }
    if target.workspace.canonicalize().ok().as_deref() != Some(policy.workspace_root())
        || !still_allowed()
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
        adapter.send_local_handoff(policy.workspace_root(), session_id, text),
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
pub(super) struct Receipt<'a> {
    store: &'a LocalStateStore,
    key: String,
    delivered: String,
    preview: Option<PreviewClaim>,
}

impl<'a> Receipt<'a> {
    pub(super) fn new(
        store: &'a LocalStateStore,
        id: &str,
        p: &ParticipantSummary,
        text: &str,
    ) -> Self {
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
            preview: None,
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
        let Ok(mut conn) = self.store.connect() else {
            return false;
        };
        let Ok(tx) = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        else {
            return false;
        };
        if let Some(preview) = &self.preview
            && !matches!(preview.reserve(&tx), Ok(true))
        {
            return false;
        }
        matches!(
            tx.execute(
                "INSERT OR IGNORE INTO bridge_meta (key, value) VALUES (?1, 'unconfirmed')",
                [&self.key],
            ),
            Ok(1)
        ) && tx.commit().is_ok()
    }

    fn finish(&self, status: LocalHandoffStatus) -> LocalHandoffStatus {
        let Ok(mut conn) = self.store.connect() else {
            return LocalHandoffStatus::Unconfirmed;
        };
        let Ok(tx) = conn.transaction() else {
            return LocalHandoffStatus::Unconfirmed;
        };
        let updated = match status {
            LocalHandoffStatus::Delivered => tx.execute(
                "UPDATE bridge_meta SET value = ?2 WHERE key = ?1",
                params![self.key, self.delivered],
            ),
            LocalHandoffStatus::Manual | LocalHandoffStatus::Busy => {
                if let Some(preview) = &self.preview
                    && !matches!(preview.release(&tx), Ok(true))
                {
                    return LocalHandoffStatus::Unconfirmed;
                }
                tx.execute("DELETE FROM bridge_meta WHERE key = ?1", [&self.key])
            }
            LocalHandoffStatus::Unconfirmed => return status,
        };
        if matches!(updated, Ok(1)) && tx.commit().is_ok() {
            status
        } else {
            LocalHandoffStatus::Unconfirmed
        }
    }
}
