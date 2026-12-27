use tracing::warn;
use veon_protocol::{
    ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId,
    RoomSnapshotPayload,
};

use crate::error::BridgeError;
use crate::registry::AdapterRegistry;
use crate::state::PersistedParticipantBinding;
use crate::transport::client::BridgeClient;
use crate::transport::types::{BridgeConnectionStatus, LocalParticipantBinding};

impl BridgeClient {
    /// Match a fresh room participant against the signed-in user, this device and its binding.
    pub async fn verified_binding(
        &self,
        participant: &ParticipantSummary,
    ) -> Option<LocalParticipantBinding> {
        let BridgeConnectionStatus::Connected { ack } = self.connection_status() else {
            return None;
        };
        if participant.kind != ParticipantKind::Agent
            || !matches!(
                participant.status,
                ParticipantStatus::Live | ParticipantStatus::Offline
            )
            || participant.owner_user_id != ack.user_id
            || participant.device_id != Some(ack.device_id)
            || self.device_id().ok()? != ack.device_id
            || !self
                .is_owned_participant(participant.room_id, participant.id)
                .await
        {
            return None;
        }
        let binding = self
            .binding_for(participant.room_id, participant.id)
            .await?;
        (participant.adapter_kind == Some(binding.adapter.kind())).then_some(binding)
    }

    /// Registers a local agent binding in memory and persists it in `~/.veon/bridge.db` so
    /// subsequent app restarts or WebSocket reconnects continue serving turns for this room.
    pub async fn register_binding(&self, binding: LocalParticipantBinding) {
        let persisted = PersistedParticipantBinding {
            room_id: binding.room_id,
            participant_id: binding.participant_id,
            adapter_kind: binding.adapter.kind(),
            workspace_root: binding.workspace_root.clone(),
        };
        if let Err(err) = self.state.save_participant_binding(&persisted) {
            warn!(
                error = %err,
                room_id = %binding.room_id,
                participant_id = %binding.participant_id,
                "failed to persist local participant binding"
            );
        }
        self.owned_participants
            .write()
            .await
            .insert((binding.room_id, binding.participant_id));
        self.bindings
            .write()
            .await
            .insert((binding.room_id, binding.participant_id), binding);
    }

    pub async fn unregister_binding(&self, room_id: RoomId, participant_id: ParticipantId) {
        if let Ok(mut invitations) = self.invitations.lock() {
            invitations.remove(participant_id);
        }
        self.bindings
            .write()
            .await
            .remove(&(room_id, participant_id));
        self.owned_participants
            .write()
            .await
            .remove(&(room_id, participant_id));
        if let Err(err) = self
            .state
            .delete_participant_binding(room_id, participant_id)
        {
            warn!(error = %err, %room_id, %participant_id, "failed to remove persisted binding");
        }
        let _ = self.state.clear_runtime_session_id(room_id, participant_id);
    }

    /// Rehydrates persisted `(room_id, participant_id)` bindings from `~/.veon/bridge.db` using
    /// `registry` without eagerly subscribing to potentially deleted/ephemeral room IDs.
    pub async fn restore_bindings_from_registry(
        &self,
        registry: &AdapterRegistry,
    ) -> Result<usize, BridgeError> {
        let persisted = self.state.list_participant_bindings()?;
        let mut restored = 0usize;
        let mut bindings = self.bindings.write().await;
        let mut owned = self.owned_participants.write().await;

        for item in persisted {
            let Some(adapter) = registry.get(item.adapter_kind) else {
                warn!(
                    adapter = ?item.adapter_kind,
                    room_id = %item.room_id,
                    participant_id = %item.participant_id,
                    "skipping persisted binding for unregistered adapter"
                );
                continue;
            };
            let key = (item.room_id, item.participant_id);
            owned.insert(key);
            bindings.insert(
                key,
                LocalParticipantBinding {
                    room_id: item.room_id,
                    participant_id: item.participant_id,
                    workspace_root: item.workspace_root,
                    adapter,
                },
            );
            restored += 1;
        }
        Ok(restored)
    }

    pub(super) async fn sync_owned_participants(&self, participants: &[ParticipantSummary]) {
        let Ok(local_device_id) = self.state.get_or_create_device_id() else {
            return;
        };
        let mut owned = self.owned_participants.write().await;
        for p in participants {
            let key = (p.room_id, p.id);
            if p.device_id == Some(local_device_id) && p.status != ParticipantStatus::Detached {
                owned.insert(key);
            } else {
                owned.remove(&key);
            }
        }
    }

    /// Bring existing, trusted workspaces up to date even if this revision
    /// requested no new handoff. No personal file, session turn or ack here.
    pub(super) async fn refresh_contract_index(&self, record: &veon_protocol::DecisionRecord) {
        let Some((index, agents)) = self
            .invitations
            .lock()
            .ok()
            .and_then(|mut live| live.confirmed_index(record))
        else {
            return;
        };
        let room = record.room_id;
        if !matches!(self.state.get_room_auto_writeback(room), Ok(Some(true))) {
            return;
        }
        let mut roots = std::collections::HashSet::new();
        for agent in agents {
            if let Some(binding) = self.verified_binding(&agent).await {
                roots.insert(binding.workspace_root);
            }
        }
        if roots.is_empty() {
            return;
        }
        // Preserve event order with a pending reconnect repair, including the
        // first repair that creates current.md. Never hold a lock across CLI I/O.
        let permit = self.projection_writes.clone().lock_owned().await;
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            for root in roots {
                if !matches!(state.get_room_auto_writeback(room), Ok(Some(true))) {
                    break;
                }
                if let Err(err) = index.refresh_existing(&root) {
                    warn!(%err, %room, "could not refresh current decisions");
                }
            }
        });
    }

    /// Recover missed revisions and lost projections on reconnect without replaying a
    /// CLI follow-up or changing an owner's adoption/rejection state.
    pub(super) async fn restore_trusted_projections(&self, snapshot: RoomSnapshotPayload) {
        let room_id = snapshot.room.id;
        if snapshot.room.state == veon_protocol::RoomState::Archived
            || !matches!(self.state.get_room_auto_writeback(room_id), Ok(Some(true)))
        {
            return;
        }
        let mut targets = Vec::new();
        for participant in snapshot.participants {
            if participant.room_id == room_id
                && let Some(binding) = self.verified_binding(&participant).await
            {
                targets.push((participant, binding.workspace_root));
            }
        }
        if targets.is_empty() {
            return;
        }
        let permit = self.projection_writes.clone().lock_owned().await;
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut records = snapshot.decisions;
            records.extend(snapshot.inherited_decisions);
            for (participant, root) in targets {
                if !matches!(state.get_room_auto_writeback(room_id), Ok(Some(true))) {
                    break;
                }
                let existing = root
                    .join(".veon/rooms")
                    .join(room_id.to_string())
                    .join("current.md");
                if !existing.is_file()
                    && !records
                        .iter()
                        .any(|d| crate::writeback::handoff_invitation(d, &participant).is_some())
                {
                    continue;
                }
                let runtime = state
                    .get_runtime_session_id(room_id, participant.id)
                    .ok()
                    .flatten();
                if let Err(err) = crate::writeback::rebuild_for_participant(
                    &root,
                    &participant,
                    &records,
                    runtime.as_deref(),
                ) {
                    warn!(%err, %room_id, participant_id = %participant.id, "could not restore decision projections");
                }
            }
        });
    }

    pub async fn binding_for(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Option<LocalParticipantBinding> {
        self.bindings
            .read()
            .await
            .get(&(room_id, participant_id))
            .cloned()
    }

    pub async fn workspace_root_for(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Option<std::path::PathBuf> {
        self.bindings
            .read()
            .await
            .get(&(room_id, participant_id))
            .map(|b| b.workspace_root.clone())
    }

    /// Clears a saved forked/runtime thread ref so the next turn starts a clean forked session.
    pub fn reset_runtime_session(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Result<(), BridgeError> {
        self.state.clear_runtime_session_id(room_id, participant_id)
    }

    pub(super) async fn is_owned_participant(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> bool {
        self.owned_participants
            .read()
            .await
            .contains(&(room_id, participant_id))
    }
}
