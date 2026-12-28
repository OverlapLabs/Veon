mod commands_bridge;
mod commands_handoff;
mod commands_invitations;
mod commands_local_ops;
mod commands_projects;
mod commands_rooms;
mod commands_search;
mod commands_workflow;
mod http_proxy;
mod state;

use tracing_subscriber::EnvFilter;

use crate::state::DesktopState;

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,veon_bridge=debug,veon_desktop=debug")),
        )
        .try_init();

    let desktop_state = match DesktopState::new() {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Failed to initialize Veon desktop state: {err}");
            std::process::exit(1);
        }
    };

    let result = tauri::Builder::default()
        .manage(desktop_state)
        .invoke_handler(tauri::generate_handler![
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
            commands_invitations::dismiss_invitation,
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
        ])
        .run(tauri::generate_context!());

    if let Err(err) = result {
        eprintln!("Error while running Veon desktop application: {err}");
        std::process::exit(1);
    }
}
