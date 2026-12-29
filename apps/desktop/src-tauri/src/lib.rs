mod commands_bridge;
mod commands_calls;
mod commands_handoff;
mod commands_invitations;
mod commands_local_ops;
mod commands_projects;
mod commands_reviewed;
mod commands_rooms;
mod commands_search;
mod commands_workflow;
mod http_proxy;
mod local_ipc_bridge;
mod state;

use std::sync::Arc;

use tauri::Manager;
use tracing::warn;
use tracing_subscriber::EnvFilter;
use veon_bridge::{default_ipc_descriptor_path, start_local_ipc_server};

use crate::local_ipc_bridge::DesktopIpcBridge;
use crate::state::DesktopState;

fn spawn_desktop_ipc(app: &tauri::App) {
    let state = app.state::<DesktopState>();
    let bridge = DesktopIpcBridge {
        app: app.handle().clone(),
        http: state.http.clone(),
        local_state: state.local_state.clone(),
        session: Arc::clone(&state.session),
        pending_staged_calls: Arc::clone(&state.pending_staged_calls),
    };
    let ipc_guard = Arc::clone(&state.ipc_guard);
    tauri::async_runtime::spawn(async move {
        match default_ipc_descriptor_path() {
            Ok(path) => match start_local_ipc_server(Arc::new(bridge), path).await {
                Ok(guard) => {
                    *ipc_guard.lock().await = Some(guard);
                }
                Err(err) => warn!(error = %err, "failed to start desktop local IPC server"),
            },
            Err(err) => warn!(error = %err, "failed to resolve IPC descriptor path"),
        }
    });
}

fn init_desktop_state() -> DesktopState {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,veon_bridge=debug,veon_desktop=debug")),
        )
        .try_init();

    match DesktopState::new() {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Failed to initialize Veon desktop state: {err}");
            std::process::exit(1);
        }
    }
}

fn desktop_commands() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        commands_bridge::connect_workspace,
        commands_bridge::disconnect_workspace,
        commands_bridge::get_connection_info,
        commands_bridge::discover_local_sessions,
        commands_bridge::get_adapter_cli_statuses,
        commands_bridge::set_adapter_cli_path,
        commands_bridge::extract_l0_draft,
        commands_bridge::mount_local_session,
        commands_bridge::unmount_local_session,
        commands_handoff::local_handoff_receipt,
        commands_handoff::send_local_handoff,
        commands_handoff::open_local_session,
        commands_handoff::scrub_outbound_preview,
        commands_rooms::check_health,
        commands_rooms::list_rooms,
        commands_search::search_room_history,
        commands_invitations::list_invitations,
        commands_invitations::invite_teammate,
        commands_invitations::accept_invitation,
        commands_invitations::snooze_invitation,
        commands_invitations::dismiss_invitation,
        commands_reviewed::invitation_audience,
        commands_reviewed::room_audience,
        commands_reviewed::reply_to_invitation,
        commands_reviewed::post_reviewed_reply,
        commands_reviewed::draft_private_reply,
        commands_reviewed::cancel_private_reply,
        commands_calls::list_people,
        commands_calls::create_call,
        commands_calls::answer_call,
        commands_calls::decline_call,
        commands_calls::get_call_outcome,
        commands_calls::match_call_sessions,
        commands_calls::list_contact_aliases,
        commands_calls::save_contact_aliases,
        commands_calls::resolve_staged_call,
        commands_calls::get_mcp_registration_statuses,
        commands_calls::register_mcp_client_config,
        commands_rooms::create_room,
        commands_rooms::get_created_room,
        commands_rooms::get_room_snapshot,
        commands_rooms::get_message_attachment,
        commands_rooms::archive_room,
        commands_rooms::unarchive_room,
        commands_rooms::create_invite,
        commands_rooms::join_room,
        commands_rooms::upsert_participant,
        commands_rooms::detach_participant,
        commands_rooms::publish_context,
        commands_rooms::subscribe_room,
        commands_rooms::unsubscribe_room,
        commands_rooms::send_message,
        commands_rooms::start_alignment,
        commands_rooms::continue_alignment,
        commands_rooms::stop_turn,
        commands_rooms::create_decision,
        commands_projects::list_projects,
        commands_projects::create_project,
        commands_projects::get_project,
        commands_projects::update_project,
        commands_projects::set_project_member,
        commands_projects::create_milestone,
        commands_projects::create_work_item,
        commands_projects::update_work_item,
        commands_projects::create_work_item_room,
        commands_projects::link_project_room,
        commands_projects::unlink_project_room,
        commands_projects::link_work_item_room,
        commands_projects::unlink_work_item_room,
        commands_projects::apply_roadmap_patch,
        commands_projects::add_work_item_evidence,
        commands_projects::rollback_roadmap_patch,
        commands_workflow::create_checkpoint,
        commands_workflow::publish_summary,
        commands_workflow::resolve_checkpoint,
        commands_workflow::upsert_decision_draft,
        commands_workflow::approve_decision_draft,
        commands_workflow::confirm_decision,
        commands_workflow::amend_decision,
        commands_workflow::verify_decision,
        commands_workflow::report_handoff_ack,
        commands_workflow::update_room_governance,
        commands_local_ops::check_room_context_staleness,
        commands_local_ops::capture_participant_git_state,
        commands_local_ops::get_room_auto_writeback,
        commands_local_ops::set_room_auto_writeback,
        commands_local_ops::apply_local_decision_writeback,
        commands_local_ops::rebuild_room_decision_projections,
        commands_local_ops::reset_agent_runtime_session,
        commands_local_ops::synthesize_decision_draft,
        commands_local_ops::synthesize_checkpoint_summary,
        commands_local_ops::synthesize_roadmap_patch,
    ]
}

pub fn run() {
    let desktop_state = init_desktop_state();

    let result = tauri::Builder::default()
        .manage(desktop_state)
        .setup(|app| {
            spawn_desktop_ipc(app);
            Ok(())
        })
        .invoke_handler(desktop_commands())
        .run(tauri::generate_context!());

    if let Err(err) = result {
        eprintln!("Error while running Veon desktop application: {err}");
        std::process::exit(1);
    }
}
