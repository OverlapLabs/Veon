use super::*;
use futures_util::SinkExt;
use tokio::net::TcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
async fn reconnect_restores_more_rooms_than_the_send_queue_can_hold() -> TestResult {
    let dir = tempfile::tempdir()?;
    let store = LocalStateStore::open(dir.path().join("state.db"))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let config =
        BridgeConnectionConfig::new(format!("ws://{}", listener.local_addr()?), "dev:test");
    let rooms: Vec<_> = (0..=OUTBOUND_CAPACITY).map(|_| RoomId::new()).collect();
    let saved = rooms[0];
    store.update_room_cursor(saved, 42)?;
    let client = BridgeClient::new(config, store);
    for &room in &rooms {
        client.subscribe_room(room, None).await?;
    }
    let restored = async {
        let (socket, _) = listener.accept().await?;
        let (mut tx, mut rx) = accept_async(socket).await?.split();
        let Some(WsEnvelope {
            event: WsEvent::Hello(hello),
            ..
        }) = read_next_envelope(&mut rx).await?
        else {
            return Err("missing hello".into());
        };
        let ack = HelloAckPayload {
            user_id: UserId::new(),
            display_name: "Test".into(),
            device_id: hello.device_id,
            server_time: Utc::now(),
        };
        send_raw_envelope(&mut tx, &WsEnvelope::new(WsEvent::HelloAck(ack))).await?;
        let mut pending = rooms.into_iter().collect::<HashSet<_>>();
        let added = RoomId::new();
        while !pending.is_empty() {
            let Some(WsEnvelope {
                event: WsEvent::RoomSubscribe(sub),
                ..
            }) = read_next_envelope(&mut rx).await?
            else {
                return Err("missing subscription".into());
            };
            assert!(pending.remove(&sub.room_id));
            assert_eq!(sub.last_seq, (sub.room_id == saved).then_some(42));
            if pending.len() == OUTBOUND_CAPACITY {
                client.unsubscribe_room(saved).await?;
                client.subscribe_room(added, Some(7)).await?;
            }
        }
        let removed = read_next_envelope(&mut rx)
            .await?
            .ok_or("missing removal")?;
        assert!(matches!(removed.event, WsEvent::RoomUnsubscribe(sub) if sub.room_id == saved));
        let joined = read_next_envelope(&mut rx)
            .await?
            .ok_or("missing new room")?;
        assert!(matches!(joined.event, WsEvent::RoomSubscribe(sub)
            if sub.room_id == added && sub.last_seq == Some(7)));
        send_raw_envelope(
            &mut tx,
            &WsEnvelope::new(WsEvent::Ping { timestamp_ms: 123 }),
        )
        .await?;
        let pong = read_next_envelope(&mut rx).await?.ok_or("missing pong")?;
        assert!(matches!(pong.event, WsEvent::Pong { timestamp_ms: 123 }));
        tx.send(Message::Close(None)).await?;
        TestResult::Ok(())
    };
    let run = async {
        client.run_once(&[], CancellationToken::new()).await?;
        TestResult::Ok(())
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::try_join!(Box::pin(run), Box::pin(restored))
    })
    .await??;
    assert_eq!(
        client.connection_status(),
        BridgeConnectionStatus::Disconnected
    );
    Ok(())
}

#[tokio::test]
async fn a_cursor_read_error_closes_the_writer_and_clears_connected_state() -> TestResult {
    let dir = tempfile::tempdir()?;
    let store = LocalStateStore::open(dir.path().join("state.db"))?;
    store
        .connect()?
        .execute("ALTER TABLE room_cursors RENAME TO unavailable", [])?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let config =
        BridgeConnectionConfig::new(format!("ws://{}", listener.local_addr()?), "dev:test");
    let client = BridgeClient::new(config, store);
    let peer = async {
        let (socket, _) = listener.accept().await?;
        let (mut tx, mut rx) = accept_async(socket).await?.split();
        let Some(WsEnvelope {
            event: WsEvent::Hello(hello),
            ..
        }) = read_next_envelope(&mut rx).await?
        else {
            return Err("missing hello".into());
        };
        let ack = HelloAckPayload {
            user_id: UserId::new(),
            display_name: "Test".into(),
            device_id: hello.device_id,
            server_time: Utc::now(),
        };
        send_raw_envelope(&mut tx, &WsEnvelope::new(WsEvent::HelloAck(ack))).await?;
        let _ = rx.next().await;
        TestResult::Ok(())
    };
    let run = async {
        let result = client
            .run_once(&[RoomId::new()], CancellationToken::new())
            .await;
        assert!(
            matches!(result, Err(BridgeError::Internal(message)) if message.contains("cursor"))
        );
        assert_eq!(
            client.connection_status(),
            BridgeConnectionStatus::Disconnected
        );
        assert!(
            client
                .send_event(WsEvent::Ping { timestamp_ms: 1 })
                .await
                .is_err()
        );
        TestResult::Ok(())
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::try_join!(Box::pin(run), Box::pin(peer))
    })
    .await??;
    Ok(())
}
