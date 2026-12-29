use super::tools::required_str;
use serde_json::{Value, json};
use veon_bridge::{IpcFindPeopleRequest, IpcPerson, LocalIpcClient};
use veon_protocol::{RoomInvitation, RoomInvitationId};

pub(super) async fn list(client: &LocalIpcClient, args: &Value) -> Result<String, String> {
    let incoming = matches(client, args).await?;
    let audience = if let [one] = incoming.as_slice() {
        Some(
            client
                .invitation_audience(one.id)
                .await
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let invitations: Vec<_> = incoming
        .iter()
        .map(|i| {
            json!({
                "call_id":i.id,"room_id":i.room_id,"room_title":i.room_title,
                "sender_id":i.sender_id, "sender_name":i.sender_name,
                "question":i.opening_brief,"state":i.state,"expires_at":i.expires_at,
            })
        })
        .collect();
    serde_json::to_string_pretty(&json!({"invitations":invitations,"audience":audience}))
        .map_err(|e| e.to_string())
}

pub(super) async fn matches(
    client: &LocalIpcClient,
    args: &Value,
) -> Result<Vec<RoomInvitation>, String> {
    let mut pending = client
        .call_status()
        .await
        .map_err(|e| e.to_string())?
        .incoming;
    if args.get("call_id").is_some() {
        let id = required_str(args, "call_id")?
            .parse::<RoomInvitationId>()
            .map_err(|e| e.to_string())?;
        pending.retain(|i| i.id == id);
    }
    if args.get("from").is_some() {
        let query = required_str(args, "from")?;
        let directory = client
            .find_people(&IpcFindPeopleRequest {
                query: query.clone(),
            })
            .await;
        let candidates = match directory {
            Ok(res) => res.people,
            Err(e) if e.to_string().contains("directory is disabled") => vec![],
            Err(e) => return Err(e.to_string()),
        };
        pending.retain(|i| matches_sender(i, &query, &candidates));
    }
    Ok(pending)
}

fn matches_sender(i: &RoomInvitation, query: &str, directory: &[IpcPerson]) -> bool {
    let key = query.trim().to_lowercase();
    if !key.starts_with('@') && i.sender_name.trim().to_lowercase() == key {
        return true;
    }
    directory.iter().any(|p| {
        if p.user_id != i.sender_id {
            return false;
        }
        if let Some(handle) = key.strip_prefix('@') {
            return p.handle.to_lowercase() == handle;
        }
        [p.handle.as_str(), p.display_name.as_str()]
            .into_iter()
            .chain(p.aliases.iter().map(String::as_str))
            .any(|name| name.trim().to_lowercase() == key)
    })
}
