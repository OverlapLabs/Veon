use std::path::Path;

use veon_bridge::{
    BridgeConnectionStatus, LocalParticipantBinding, session_matcher::sender_session,
};
use veon_protocol::{
    AdapterCapabilityMode, ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary,
    RoomSnapshotPayload, UpsertParticipantRequest, UserId,
};

use crate::state::DesktopState;

const RESELECT: &str = "本机会话或项目已变化，请重新选择或只发送问题";
const UNBOUND: &str = "Agent 未连接，请在群内重新接入";

pub(super) async fn prepare(
    state: &DesktopState,
    request: &mut UpsertParticipantRequest,
    workspace: Option<&Path>,
) -> Result<(), String> {
    let path = workspace
        .filter(|p| p.is_absolute() && p.is_dir())
        .ok_or(RESELECT)?;
    let id = request
        .local_session_ref
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or(RESELECT)?;
    let kind = request.adapter_kind.ok_or(RESELECT)?;
    let adapter = state.registry.get(kind).ok_or(RESELECT)?;
    let status = adapter.cli_status();
    if adapter.capability_mode() != AdapterCapabilityMode::Active || !status.available {
        return Err("请先在设置中检查本地 Agent 配置，或只发送问题".into());
    }
    let sessions = adapter.discover_sessions().await.map_err(|_| RESELECT)?;
    let selected = sender_session(&sessions, Some(id), None).ok_or(RESELECT)?;
    let mode = request
        .attach_mode
        .unwrap_or(selected.recommended_attach_mode);
    if kind == veon_protocol::AdapterKind::GrokBuild {
        veon_bridge::GrokBuildAdapter::check_source(&status, Some(id), mode)
            .map_err(|err| err.to_string())?;
    }
    if selected.adapter_kind != kind
        || selected.workspace_path.as_deref() != Some(path)
        || selected.capability_mode != AdapterCapabilityMode::Active
        || !selected.supported_attach_modes.contains(&mode)
        || request.status.is_some_and(|s| s != ParticipantStatus::Live)
    {
        return Err(RESELECT.into());
    }
    request.attach_mode = Some(mode);
    request.capability_mode = Some(AdapterCapabilityMode::Active);
    request.device_id = Some(
        state
            .local_state
            .get_or_create_device_id()
            .map_err(|e| e.to_string())?,
    );
    Ok(())
}

fn exact_agent(
    people: &[ParticipantSummary],
    owner: UserId,
    request: &UpsertParticipantRequest,
) -> Option<ParticipantId> {
    let session = request
        .local_session_ref
        .as_deref()
        .filter(|s| !s.trim().is_empty())?;
    let mut matches = people.iter().filter(|p| {
        p.kind == ParticipantKind::Agent
            && p.owner_user_id == owner
            && p.status == ParticipantStatus::Live
            && p.device_id == request.device_id
            && p.adapter_kind == request.adapter_kind
            && p.capability_mode == request.capability_mode
            && p.attach_mode == request.attach_mode
            && p.local_session_ref.as_deref() == Some(session)
    });
    let first = matches.next()?;
    matches.next().is_none().then_some(first.id)
}

pub(super) async fn bind(
    state: &DesktopState,
    account: &str,
    request: &UpsertParticipantRequest,
    workspace: &Path,
    snapshot: &RoomSnapshotPayload,
    peers: Vec<UserId>,
) -> Result<ParticipantId, String> {
    let client = {
        let guard = state.session.read().await;
        let active = guard.as_ref().ok_or(UNBOUND)?;
        if active.account_key()? != account {
            return Err(UNBOUND.into());
        }
        active.client.clone()
    };
    let BridgeConnectionStatus::Connected { ack } = client.connection_status() else {
        return Err(UNBOUND.into());
    };
    if request.device_id != Some(ack.device_id) {
        return Err(UNBOUND.into());
    }
    let kind = request.adapter_kind.ok_or(UNBOUND)?;
    let participant_id =
        exact_agent(&snapshot.participants, ack.user_id, request).ok_or(UNBOUND)?;
    let room_id = snapshot.room.id;
    client
        .register_binding(LocalParticipantBinding {
            room_id,
            participant_id,
            workspace_root: workspace.to_owned(),
            adapter: state.registry.get(kind).ok_or(UNBOUND)?,
        })
        .await;
    client
        .subscribe_room(room_id, None)
        .await
        .map_err(|_| "Agent 暂未订阅群聊，请重新连接后在群内点名")?;
    for peer in peers {
        let _ = state
            .local_state
            .record_collab_session(account, peer, workspace, kind);
    }
    Ok(participant_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use veon_protocol::{AdapterKind, DeviceId, RoomId, SessionAttachMode};

    #[test]
    fn matching_never_falls_back_to_the_last_agent_or_another_device() {
        let owner = UserId::new();
        let request = UpsertParticipantRequest {
            adapter_kind: Some(AdapterKind::Codex),
            device_id: Some(DeviceId::new()),
            local_session_ref: Some("source".into()),
            capability_mode: Some(AdapterCapabilityMode::Active),
            attach_mode: Some(SessionAttachMode::ForkNewSession),
            ..Default::default()
        };
        let agent = ParticipantSummary {
            id: ParticipantId::new(),
            room_id: RoomId::new(),
            kind: ParticipantKind::Agent,
            display_name: "Codex".into(),
            owner_user_id: owner,
            status: ParticipantStatus::Live,
            device_id: request.device_id,
            adapter_kind: request.adapter_kind,
            capability_mode: request.capability_mode,
            attach_mode: request.attach_mode,
            local_session_ref: request.local_session_ref.clone(),
            role_tag: None,
            model: None,
            reasoning_effort: None,
            has_approved_context: false,
        };
        let mut others = vec![agent.clone(); 4];
        others[0].owner_user_id = UserId::new();
        others[1].device_id = Some(DeviceId::new());
        others[2].local_session_ref = Some("other".into());
        others[3].status = ParticipantStatus::Detached;
        assert_eq!(exact_agent(&others, owner, &request), None);
        others.insert(0, agent.clone());
        assert_eq!(exact_agent(&others, owner, &request), Some(agent.id));
        others.push(ParticipantSummary {
            id: ParticipantId::new(),
            ..agent
        });
        assert_eq!(exact_agent(&others, owner, &request), None);
    }
}
