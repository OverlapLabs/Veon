use std::sync::Arc;

use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;
use veon_server::actor::RoomRegistry;
use veon_server::auth::build_auth_provider;
use veon_server::config::ServerConfig;
use veon_server::db::connect_and_migrate;
use veon_server::http::{AppState, build_router};
use veon_server::repo::{InMemoryRoomRepository, RoomRepository};
use veon_server::repo_pg::PgRoomRepository;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,veon_server=debug")),
        )
        .init();

    let config = ServerConfig::from_env()?;
    let auth = build_auth_provider(&config)?;

    let (db, repo): (Option<sqlx::PgPool>, Arc<dyn RoomRepository>) =
        if let Some(url) = config.database_url.as_deref() {
            let pool = connect_and_migrate(url).await?;
            let pg_repo: Arc<dyn RoomRepository> = Arc::new(PgRoomRepository::new(pool.clone()));
            (Some(pool), pg_repo)
        } else {
            warn!("DATABASE_URL is not set; starting veon-server in ephemeral in-memory mode");
            (None, Arc::new(InMemoryRoomRepository::new()))
        };

    let state = Arc::new(AppState {
        auth,
        rooms: RoomRegistry::with_repository(repo)
            .with_turn_lease(config.turn_lease)
            .with_directory_lookup(config.allow_directory_lookup),
        db,
    });

    let app = build_router(state);
    let listener = TcpListener::bind(config.bind_addr).await?;
    info!(
        bind_addr = %config.bind_addr,
        auth_mode = ?config.auth_mode,
        database_connected = db_connected(&config),
        "veon-server listening"
    );
    axum::serve(listener, app).await?;
    Ok(())
}

const fn db_connected(config: &ServerConfig) -> bool {
    config.database_url.is_some()
}
