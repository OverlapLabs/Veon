use tokio::sync::mpsc;
use tracing::{debug, warn};
use veon_protocol::{WsEnvelope, WsEvent};

use super::BridgeClient;
use crate::transport::executor::{handle_decision_sync, spawn_turn_execution};

impl BridgeClient {
    pub(super) async fn handle_incoming_event(
        &self,
        event: WsEvent,
        out_tx: &mpsc::Sender<WsEnvelope>,
    ) {
        if let Ok(mut invitations) = self.invitations.lock() {
            invitations.observe(&event, &self.connection_status());
        }
        match event {
            WsEvent::Ping { timestamp_ms } => {
                let _ = out_tx
                    .send(WsEnvelope::new(WsEvent::Pong { timestamp_ms }))
                    .await;
            }
            WsEvent::RoomSnapshot(snapshot) => {
                self.sync_owned_participants(&snapshot.participants).await;
                let latest_seq = snapshot
                    .latest_seq
                    .into_iter()
                    .chain(snapshot.messages.iter().map(|m| m.seq))
                    .max();
                if let Some(max_seq) = latest_seq {
                    let _ = self.state.update_room_cursor(snapshot.room.id, max_seq);
                }
                self.restore_trusted_projections(snapshot).await;
            }
            WsEvent::ParticipantUpdated(participant) => {
                self.sync_owned_participants(&[participant]).await;
            }
            WsEvent::MessageCreated(msg) => {
                let _ = self.state.update_room_cursor(msg.room_id, msg.seq);
            }
            WsEvent::TurnStart(payload) => {
                spawn_turn_execution(self, payload, out_tx.clone()).await;
            }
            WsEvent::TurnAbort(abort) => {
                self.cancel_turn(abort.turn_run_id);
            }
            WsEvent::DecisionUpdated(record) => {
                self.refresh_contract_index(&record).await;
            }
            WsEvent::DecisionSync(payload) => {
                let client = self.clone();
                let relay = out_tx.clone();
                tokio::spawn(async move {
                    handle_decision_sync(&client, payload, relay).await;
                });
            }
            WsEvent::Error(err) => {
                warn!(code = ?err.code, message = %err.message, "received protocol error");
            }
            other => {
                debug!(event = ?other, "ignoring non-actionable ws event in bridge");
            }
        }
    }
}
