mod commands_bridge;
mod commands_projects;
mod commands_rooms;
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
            commands_rooms::check_health,
            commands_rooms::list_rooms,
            commands_rooms::create_room,
            commands_rooms::get_room_snapshot,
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
            commands_projects::create_milestone,
            commands_projects::create_work_item,
            commands_projects::update_work_item,
            commands_projects::create_work_item_room,
            commands_projects::link_project_room,
            commands_projects::unlink_project_room,
            commands_projects::link_work_item_room,
            commands_projects::unlink_work_item_room,
            commands_projects::apply_roadmap_patch,
        ])
        .run(tauri::generate_context!());

    if let Err(err) = result {
        eprintln!("Error while running Veon desktop application: {err}");
        std::process::exit(1);
    }
}
