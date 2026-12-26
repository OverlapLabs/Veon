use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tracing::info;

use crate::error::ServerError;

pub async fn connect_and_migrate(database_url: &str) -> Result<PgPool, ServerError> {
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect(database_url)
        .await?;

    sqlx::migrate!("../../migrations")
        .run(&pool)
        .await
        .map_err(|err| ServerError::Internal(format!("migration failed: {err}")))?;

    info!("connected to PostgreSQL and verified migrations");
    Ok(pool)
}
