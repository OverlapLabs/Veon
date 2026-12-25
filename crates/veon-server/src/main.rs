use std::sync::Arc;

use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;
use veon_server::actor::RoomRegistry;
use veon_server::auth::build_auth_provider;
use veon_server::config::ServerConfig;
use veon_server::db::connect_and_migrate;
use veon_server::http::{AppState, build_router};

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

    let db = if let Some(url) = config.database_url.as_deref() {
        Some(connect_and_migrate(url).await?)
    } else {
        warn!("DATABASE_URL is not set; starting veon-server in ephemeral in-memory mode");
        None
    };

    let state = Arc::new(AppState {
        auth,
        rooms: RoomRegistry::new(),
        db,
    });

    let app = build_router(state);
    let listener = TcpListener::bind(config.bind_addr).await?;
    info!(
        bind_addr = %config.bind_addr,
        auth_mode = ?config.auth_mode,
        "veon-server listening"
    );
    axum::serve(listener, app).await?;
    Ok(())
}
