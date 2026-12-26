use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use veon_bridge::{
    AdapterRegistry, AntigravityAdapter, BridgeClient, BridgeConnectionConfig,
    LocalParticipantBinding, LocalStateStore,
};
use veon_protocol::{AdapterKind, ParticipantId, RoomId};

pub async fn run_connect(
    server: String,
    token: String,
    room_id: RoomId,
    participant_id: ParticipantId,
    workspace: PathBuf,
    adapter_kind: AdapterKind,
    effort: String,
) -> Result<()> {
    let state = LocalStateStore::open_default()?;
    let adapter = if adapter_kind == AdapterKind::Antigravity {
        Arc::new(AntigravityAdapter::from_system()?.with_effort(effort))
    } else {
        let registry = AdapterRegistry::from_system()?;
        registry
            .get(adapter_kind)
            .ok_or_else(|| anyhow::anyhow!("adapter {adapter_kind:?} is not registered"))?
    };

    let client = BridgeClient::new(BridgeConnectionConfig::new(server, token), state);
    client
        .register_binding(LocalParticipantBinding {
            room_id,
            participant_id,
            workspace_root: workspace,
            adapter,
        })
        .await;

    let shutdown = tokio_util::sync::CancellationToken::new();
    let shutdown_on_sig = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            shutdown_on_sig.cancel();
        }
    });

    println!(
        "Connecting veon-daemon bridge ({adapter_kind:?}) for room {room_id} / participant {participant_id} (Ctrl+C to stop)..."
    );
    client.run_with_reconnect(vec![room_id], shutdown).await;
    Ok(())
}
