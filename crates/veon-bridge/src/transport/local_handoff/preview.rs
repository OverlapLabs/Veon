//! Local-only lookup for an identical private preview. Neither its text, source IDs,
//! nor its session reference are persisted or sent to the room.
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use veon_protocol::{DeviceId, ParticipantId, RoomId, UserId};

use super::{BridgeClient, BridgeConnectionStatus, LocalHandoffStatus, LocalStateStore};
use crate::error::BridgeError;

#[derive(Serialize, Deserialize)]
pub struct HandoffPreview {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub expected_session_id: String,
    pub source_ids: Vec<String>,
    pub text: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct LocalReceipt {
    pub request_id: String,
    pub status: LocalHandoffStatus,
}

impl BridgeClient {
    pub async fn local_handoff_receipt(
        &self,
        preview: &HandoffPreview,
    ) -> Result<Option<LocalReceipt>, BridgeError> {
        let BridgeConnectionStatus::Connected { ack } = self.connection_status() else {
            return Err(BridgeError::Internal("bridge offline".to_owned()));
        };
        if !self
            .is_owned_participant(preview.room_id, preview.participant_id)
            .await
            || self.device_id()? != ack.device_id
        {
            return Err(BridgeError::Internal(
                "local participant unavailable".to_owned(),
            ));
        }
        preview.latest(&self.state, ack.user_id, ack.device_id)
    }
}

impl HandoffPreview {
    pub(super) fn index_key(&self, user: UserId, device: DeviceId) -> Result<String, BridgeError> {
        let encoded = serde_json::to_vec(&(user, device, self))?;
        let digest = Sha256::digest(encoded);
        Ok(format!("handoff_preview:v1:{digest:x}"))
    }

    pub(super) fn latest(
        &self,
        store: &LocalStateStore,
        user: UserId,
        device: DeviceId,
    ) -> Result<Option<LocalReceipt>, BridgeError> {
        let key = self.index_key(user, device)?;
        LocalReceipt::read(&store.connect()?, &key)
            .map_err(|e| BridgeError::Internal(format!("read local receipt: {e}")))
    }
}

impl LocalReceipt {
    fn read(conn: &rusqlite::Connection, key: &str) -> rusqlite::Result<Option<Self>> {
        conn.query_row(
            "SELECT p.value, r.value FROM bridge_meta p
             LEFT JOIN bridge_meta r ON r.key = 'private_handoff:' || p.value WHERE p.key = ?1",
            [key],
            |row| {
                let value: Option<String> = row.get(1)?;
                let status = if value
                    .as_deref()
                    .is_some_and(|v| v.starts_with("delivered:"))
                {
                    LocalHandoffStatus::Delivered
                } else {
                    LocalHandoffStatus::Unconfirmed
                };
                Ok(LocalReceipt {
                    request_id: row.get(0)?,
                    status,
                })
            },
        )
        .optional()
    }
}

pub(super) struct PreviewClaim {
    pub key: String,
    pub request_id: String,
    pub replaces: Option<LocalReceipt>,
}

impl PreviewClaim {
    // A repeat must explicitly identify the exact prior attempt the sender reviewed.
    pub fn reserve(&self, tx: &Transaction<'_>) -> rusqlite::Result<bool> {
        let rows = match &self.replaces {
            None => tx.execute(
                "INSERT OR IGNORE INTO bridge_meta (key, value) VALUES (?1, ?2)",
                params![self.key, self.request_id],
            )?,
            Some(old) => {
                // An uncertain receipt can become a success between preview and confirmation.
                if LocalReceipt::read(tx, &self.key)?.as_ref() != Some(old) {
                    return Ok(false);
                }
                tx.execute(
                    "UPDATE bridge_meta SET value = ?2 WHERE key = ?1 AND value = ?3",
                    params![self.key, self.request_id, old.request_id],
                )?
            }
        };
        Ok(rows == 1)
    }

    pub fn release(&self, tx: &Transaction<'_>) -> rusqlite::Result<bool> {
        let rows = match &self.replaces {
            None => tx.execute(
                "DELETE FROM bridge_meta WHERE key = ?1 AND value = ?2",
                params![self.key, self.request_id],
            )?,
            Some(old) => tx.execute(
                "UPDATE bridge_meta SET value = ?3 WHERE key = ?1 AND value = ?2",
                params![self.key, self.request_id, old.request_id],
            )?,
        };
        Ok(rows == 1)
    }
}
