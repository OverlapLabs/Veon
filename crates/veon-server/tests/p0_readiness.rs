use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use veon_protocol::{
    ClientCapability, DeviceId, HelloPayload, MessageSendPayload, ParticipantSummary, RoomId,
    RoomSnapshotPayload, RoomState, RoomSubscribePayload, RoomSummary, TurnAbortReason,
    TurnDeltaPayload, WsEnvelope, WsEvent,
};
use veon_server::actor::{RoomInvite, RoomRegistry};
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};
use veon_server::http_rooms::RoomListResponse;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct P0Server {
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
}

impl P0Server {
    async fn start(turn_lease: Duration) -> Result<Self> {
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::new().with_turn_lease(turn_lease),
            db: None,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let app = build_router(state);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            addr,
            client: Client::new(),
            task,
        })
    }

    fn http_url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    async fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: &Value,
    ) -> Result<T> {
        let parsed = self
            .client
            .post(self.http_url(path))
            .bearer_auth(token)
            .json(body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(parsed)
    }

    async fn list_rooms(&self, token: &str, query: &str) -> Result<Vec<RoomSummary>> {
        let resp: RoomListResponse = self
            .client
            .get(self.http_url(&format!("/api/v1/rooms{query}")))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(resp.rooms)
    }
}

impl Drop for P0Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn send_ws(ws: &mut WsStream, event: WsEvent) -> Result<()> {
    let text = serde_json::to_string(&WsEnvelope::new(event))?;
    ws.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn wait_for_event<T>(
    ws: &mut WsStream,
    wait: Duration,
    mut matcher: impl FnMut(WsEvent) -> Option<T>,
) -> Result<T> {
    timeout(wait, async {
        while let Some(item) = ws.next().await {
            let msg = item?;
            if let Message::Text(text) = msg {
                let env: WsEnvelope = serde_json::from_str(&text)?;
                if let Some(matched) = matcher(env.event) {
                    return Ok::<T, anyhow::Error>(matched);
                }
            }
        }
        bail!("websocket closed before matching event")
    })
    .await
    .context("timed out waiting for matching websocket event")?
}

async fn open_ws(
    url: &str,
    token: &str,
    device_id: DeviceId,
    capabilities: Vec<ClientCapability>,
) -> Result<WsStream> {
    let (mut ws, _) = connect_async(url).await?;
    send_ws(
        &mut ws,
        WsEvent::Hello(HelloPayload {
            token: token.to_owned(),
            device_id,
            hostname: "p0-test-host".to_owned(),
            os: "macos".to_owned(),
            capabilities,
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::HelloAck(_)).then_some(())
    })
    .await?;
    Ok(ws)
}

async fn subscribe_ws(ws: &mut WsStream, room_id: RoomId) -> Result<()> {
    send_ws(
        ws,
        WsEvent::RoomSubscribe(RoomSubscribePayload {
            room_id,
            last_seq: None,
        }),
    )
    .await?;
    wait_for_event(ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::RoomSnapshot(snap) if snap.room.id == room_id).then_some(())
    })
    .await
}

async fn verify_archive_aborts_active_turn(
    server: &P0Server,
    room_id: RoomId,
    invite_token: &str,
    remaining_room_id: RoomId,
) -> Result<()> {
    let dev_a = DeviceId::new();
    let _: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;
    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex inspect logs".to_owned(),
            mentions: Vec::new(),
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::TurnStart(_)).then_some(())
    })
    .await?;

    let archived: RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/archive")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(archived.state, RoomState::Archived);

    let abort = wait_for_event(&mut ws, Duration::from_secs(3), |ev| match ev {
        WsEvent::TurnAbort(a) => Some(a),
        _ => None,
    })
    .await?;
    assert_eq!(abort.reason, TurnAbortReason::ManualStop);

    let active_only = server
        .list_rooms("dev:lin:Lin", "?include_archived=false")
        .await?;
    assert_eq!(active_only.len(), 1);
    assert_eq!(active_only[0].id, remaining_room_id);

    let join_archived = server
        .client
        .post(server.http_url("/api/v1/rooms/join"))
        .bearer_auth("dev:other:Other")
        .json(&json!({ "invite_token": invite_token }))
        .send()
        .await?;
    assert!(matches!(
        join_archived.status(),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT
    ));
    Ok(())
}

#[tokio::test]
async fn list_rooms_and_archive_api_enforces_membership_and_aborts_active_turn() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let r1: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Room One" }),
        )
        .await?;
    let r2: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Room Two" }),
        )
        .await?;

    let invite: RoomInvite = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{}/invites", r1.room.id)))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let _: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            "dev:zhou:Zhou",
            &json!({ "invite_token": invite.invite_token }),
        )
        .await?;

    let lin_rooms = server.list_rooms("dev:lin:Lin", "").await?;
    assert_eq!(lin_rooms.len(), 2);
    let zhou_rooms = server.list_rooms("dev:zhou:Zhou", "").await?;
    assert_eq!(zhou_rooms.len(), 1);
    assert_eq!(zhou_rooms[0].id, r1.room.id);

    let denied = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{}/archive", r1.room.id)))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    verify_archive_aborts_active_turn(&server, r1.room.id, &invite.invite_token, r2.room.id).await
}

#[tokio::test]
async fn single_websocket_receives_live_events_from_multiple_subscribed_rooms() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();

    let r1: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Multi Room A" }),
        )
        .await?;
    let r2: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Multi Room B" }),
        )
        .await?;

    let a1: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{}/participants", r1.room.id),
            "dev:lin:Lin",
            &json!({
                "display_name": "Alpha",
                "device_id": dev_bridge,
                "adapter_kind": "antigravity",
                "capability_mode": "active"
            }),
        )
        .await?;
    let a2: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{}/participants", r2.room.id),
            "dev:lin:Lin",
            &json!({
                "display_name": "Beta",
                "device_id": dev_bridge,
                "adapter_kind": "antigravity",
                "capability_mode": "active"
            }),
        )
        .await?;

    // Single bridge WS subscribes to BOTH Room 1 and Room 2.
    let mut ws_bridge = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws_bridge, r1.room.id).await?;
    subscribe_ws(&mut ws_bridge, r2.room.id).await?;

    let mut ws_human = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        vec![ClientCapability::Client],
    )
    .await?;
    send_ws(
        &mut ws_human,
        WsEvent::MessageSend(MessageSendPayload {
            room_id: r1.room.id,
            content: "@Alpha check room one".to_owned(),
            mentions: Vec::new(),
        }),
    )
    .await?;
    send_ws(
        &mut ws_human,
        WsEvent::MessageSend(MessageSendPayload {
            room_id: r2.room.id,
            content: "@Beta check room two".to_owned(),
            mentions: Vec::new(),
        }),
    )
    .await?;

    let mut saw_room_1 = false;
    let mut saw_room_2 = false;
    wait_for_event(&mut ws_bridge, Duration::from_secs(3), |ev| {
        if let WsEvent::TurnStart(start) = ev {
            if start.room_id == r1.room.id && start.participant_id == a1.id {
                saw_room_1 = true;
            }
            if start.room_id == r2.room.id && start.participant_id == a2.id {
                saw_room_2 = true;
            }
            if saw_room_1 && saw_room_2 {
                return Some(());
            }
        }
        None
    })
    .await?;
    assert!(saw_room_1 && saw_room_2);
    Ok(())
}

#[tokio::test]
async fn turn_lease_watchdog_extends_on_delta_and_reclaims_floor_on_expiry() -> Result<()> {
    let server = P0Server::start(Duration::from_millis(120)).await?;
    let dev_a = DeviceId::new();

    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Lease Watchdog" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;

    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;

    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex start work".to_owned(),
            mentions: Vec::new(),
        }),
    )
    .await?;
    let turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) => Some(t),
        _ => None,
    })
    .await?;

    // Send a delta at 70ms to extend the 120ms lease past its initial deadline.
    tokio::time::sleep(Duration::from_millis(70)).await;
    send_ws(
        &mut ws,
        WsEvent::TurnDelta(TurnDeltaPayload {
            turn_run_id: turn.turn_run_id,
            room_id,
            participant_id: agent.id,
            delta: "still working...".to_owned(),
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(1), |ev| {
        matches!(ev, WsEvent::TurnDelta(_)).then_some(())
    })
    .await?;

    // Now go silent; watchdog must automatically expire the lease and reclaim the floor.
    let abort = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnAbort(a) if a.turn_run_id == turn.turn_run_id => Some(a),
        _ => None,
    })
    .await?;
    assert_eq!(abort.reason, TurnAbortReason::LeaseExpired);

    wait_for_event(&mut ws, Duration::from_secs(2), |ev| {
        matches!(ev, WsEvent::RoomStateChanged(s) if s.state == RoomState::AwaitingHuman)
            .then_some(())
    })
    .await?;

    // Floor is reclaimed: a follow-up @Codex turn starts cleanly.
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex retry after timeout".to_owned(),
            mentions: Vec::new(),
        }),
    )
    .await?;
    let next_turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) => Some(t),
        _ => None,
    })
    .await?;
    assert_ne!(next_turn.turn_run_id, turn.turn_run_id);
    Ok(())
}
