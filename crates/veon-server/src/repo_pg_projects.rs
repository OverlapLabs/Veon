use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    Milestone, MilestoneId, Project, ProjectId, ProjectMember, ProjectMemberCandidate,
    ProjectSnapshot, ProjectStatus, RoadmapPatch, RoadmapPatchId, UserId, WorkItem,
};

use crate::error::ServerError;
use crate::repo::RoadmapPatchBackup;
use crate::repo_pg_decisions::list_decisions_for_project;
use crate::repo_pg_work_items::{load_work_items, upsert_work_item};

pub(crate) async fn list_projects(
    pool: &PgPool,
    user_id: UserId,
) -> Result<Vec<Project>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, name, repository, created_by, created_at, updated_at,
                goal, to_jsonb(status) AS status, start_date, due_date, members
         FROM projects WHERE created_by = $1 OR members @> $2
         ORDER BY updated_at DESC, id DESC",
    )
    .bind(user_id.as_uuid())
    .bind(Json(serde_json::json!([{"user_id":user_id}])))
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(|row| project_from_row(&row)).collect()
}

pub(crate) async fn save_snapshot(
    pool: &PgPool,
    snapshot: &ProjectSnapshot,
    expected_updated_at: Option<chrono::DateTime<chrono::Utc>>,
) -> Result<(), ServerError> {
    let mut tx = pool.begin().await?;
    let saved = sqlx::query(
        "INSERT INTO projects (id, name, repository, created_by, created_at, updated_at,
                               goal, status, start_date, due_date, members)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
         WHERE $12::timestamptz IS NULL OR EXISTS (
             SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE
         )
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, repository = EXCLUDED.repository,
         goal = EXCLUDED.goal, status = EXCLUDED.status, start_date = EXCLUDED.start_date,
         due_date = EXCLUDED.due_date, members = EXCLUDED.members,
         updated_at = EXCLUDED.updated_at
         WHERE projects.updated_at = $12",
    )
    .bind(snapshot.project.id.as_uuid())
    .bind(&snapshot.project.name)
    .bind(&snapshot.project.repository)
    .bind(snapshot.project.created_by.as_uuid())
    .bind(snapshot.project.created_at)
    .bind(snapshot.project.updated_at)
    .bind(&snapshot.project.goal)
    .bind(match snapshot.project.status {
        ProjectStatus::Planning => "planning",
        ProjectStatus::Active => "active",
        ProjectStatus::Paused => "paused",
        ProjectStatus::InReview => "in_review",
        ProjectStatus::Completed => "completed",
        ProjectStatus::Archived => "archived",
    })
    .bind(snapshot.project.start_date)
    .bind(snapshot.project.due_date)
    .bind(Json(&snapshot.project.members))
    .bind(expected_updated_at)
    .execute(&mut *tx)
    .await?;
    if saved.rows_affected() != 1 {
        return Err(ServerError::stale_project());
    }

    save_milestones_and_items(&mut tx, snapshot).await?;
    save_patches(&mut tx, &snapshot.patches).await?;
    tx.commit().await?;
    Ok(())
}

async fn save_milestones_and_items(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    snapshot: &ProjectSnapshot,
) -> Result<(), ServerError> {
    for milestone in &snapshot.milestones {
        sqlx::query(
            "INSERT INTO milestones (id, project_id, title, target_outcome, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET
                 title = EXCLUDED.title, target_outcome = EXCLUDED.target_outcome",
        )
        .bind(milestone.id.as_uuid())
        .bind(milestone.project_id.as_uuid())
        .bind(&milestone.title)
        .bind(&milestone.target_outcome)
        .bind(milestone.created_at)
        .execute(&mut **tx)
        .await?;
    }

    let work_item_ids: Vec<Uuid> = snapshot.work_items.iter().map(|i| i.id.as_uuid()).collect();
    sqlx::query(
        "DELETE FROM work_item_dependencies
         WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = $1)",
    )
    .bind(snapshot.project.id.as_uuid())
    .execute(&mut **tx)
    .await?;

    for item in &snapshot.work_items {
        upsert_work_item(tx, item).await?;
    }
    for item in &snapshot.work_items {
        for dependency in &item.depends_on_work_item_ids {
            sqlx::query(
                "INSERT INTO work_item_dependencies (work_item_id, depends_on_work_item_id)
                 VALUES ($1, $2)",
            )
            .bind(item.id.as_uuid())
            .bind(dependency.as_uuid())
            .execute(&mut **tx)
            .await?;
        }
    }

    sqlx::query("DELETE FROM work_items WHERE project_id = $1 AND NOT (id = ANY($2))")
        .bind(snapshot.project.id.as_uuid())
        .bind(&work_item_ids)
        .execute(&mut **tx)
        .await?;
    let milestone_ids: Vec<Uuid> = snapshot.milestones.iter().map(|m| m.id.as_uuid()).collect();
    sqlx::query("DELETE FROM milestones WHERE project_id = $1 AND NOT (id = ANY($2))")
        .bind(snapshot.project.id.as_uuid())
        .bind(&milestone_ids)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn save_patches(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    patches: &[RoadmapPatch],
) -> Result<(), ServerError> {
    for patch in patches {
        sqlx::query(
            "INSERT INTO roadmap_patches
             (id, project_id, source_decision_id, operations, ai_provenance, rolled_back_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (id) DO UPDATE SET rolled_back_at = EXCLUDED.rolled_back_at",
        )
        .bind(patch.id.as_uuid())
        .bind(patch.project_id.as_uuid())
        .bind(patch.source_decision_id.as_uuid())
        .bind(Json(&patch.operations))
        .bind(patch.ai_provenance.as_ref().map(Json))
        .bind(patch.rolled_back_at)
        .bind(patch.created_at)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(crate) async fn save_patch_backup(
    pool: &PgPool,
    patch_id: RoadmapPatchId,
    backup: &RoadmapPatchBackup,
) -> Result<(), ServerError> {
    sqlx::query(
        "UPDATE roadmap_patches
         SET previous_milestones = $2, previous_work_items = $3
         WHERE id = $1",
    )
    .bind(patch_id.as_uuid())
    .bind(Json(&backup.0))
    .bind(Json(&backup.1))
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn load_patch_backup(
    pool: &PgPool,
    patch_id: RoadmapPatchId,
) -> Result<Option<RoadmapPatchBackup>, ServerError> {
    let row = sqlx::query(
        "SELECT previous_milestones, previous_work_items
         FROM roadmap_patches WHERE id = $1",
    )
    .bind(patch_id.as_uuid())
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let milestones = row
        .try_get::<Option<Json<Vec<Milestone>>>, _>("previous_milestones")?
        .map(|v| v.0);
    let work_items = row
        .try_get::<Option<Json<Vec<WorkItem>>>, _>("previous_work_items")?
        .map(|v| v.0);
    Ok(milestones.zip(work_items))
}

pub(crate) async fn load_snapshot(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Option<ProjectSnapshot>, ServerError> {
    let project = sqlx::query(
        "SELECT id, name, repository, created_by, created_at, updated_at,
                goal, to_jsonb(status) AS status, start_date, due_date, members
         FROM projects WHERE id = $1",
    )
    .bind(project_id.as_uuid())
    .fetch_optional(pool)
    .await?
    .map(|row| project_from_row(&row))
    .transpose()?;
    let Some(project) = project else {
        return Ok(None);
    };
    let milestones = sqlx::query(
        "SELECT id, project_id, title, target_outcome, created_at
         FROM milestones WHERE project_id = $1 ORDER BY created_at, id",
    )
    .bind(project_id.as_uuid())
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| {
        Ok(Milestone {
            id: MilestoneId::from_uuid(row.try_get("id")?),
            project_id: ProjectId::from_uuid(row.try_get("project_id")?),
            title: row.try_get("title")?,
            target_outcome: row.try_get("target_outcome")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .collect::<Result<Vec<_>, ServerError>>()?;
    let work_items = load_work_items(pool, project_id).await?;
    let patches = load_patches(pool, project_id).await?;
    let decisions = list_decisions_for_project(pool, project_id).await?;
    Ok(Some(ProjectSnapshot {
        project,
        member_candidates: Vec::new(),
        milestones,
        work_items,
        patches,
        decisions,
    }))
}

async fn load_patches(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Vec<RoadmapPatch>, ServerError> {
    sqlx::query(
        "SELECT id, project_id, source_decision_id, operations, ai_provenance, rolled_back_at, created_at
         FROM roadmap_patches WHERE project_id = $1 ORDER BY created_at, id",
    )
    .bind(project_id.as_uuid())
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| {
        Ok(RoadmapPatch {
            id: RoadmapPatchId::from_uuid(row.try_get("id")?),
            project_id: ProjectId::from_uuid(row.try_get("project_id")?),
            source_decision_id: veon_protocol::DecisionId::from_uuid(
                row.try_get("source_decision_id")?,
            ),
            operations: row
                .try_get::<Json<Vec<veon_protocol::RoadmapPatchOp>>, _>("operations")?
                .0,
            ai_provenance: row
                .try_get::<Option<Json<veon_protocol::AiProvenance>>, _>("ai_provenance")?
                .map(|value| value.0),
            rolled_back_at: row.try_get("rolled_back_at")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .collect()
}

fn project_from_row(row: &sqlx::postgres::PgRow) -> Result<Project, ServerError> {
    Ok(Project {
        id: ProjectId::from_uuid(row.try_get("id")?),
        name: row.try_get("name")?,
        repository: row.try_get("repository")?,
        goal: row.try_get("goal")?,
        status: row.try_get::<Json<ProjectStatus>, _>("status")?.0,
        start_date: row.try_get("start_date")?,
        due_date: row.try_get("due_date")?,
        members: row.try_get::<Json<Vec<ProjectMember>>, _>("members")?.0,
        created_by: UserId::from_uuid(row.try_get("created_by")?),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

pub(crate) async fn member_candidates(
    pool: &PgPool,
    project_id: ProjectId,
    owner: UserId,
) -> Result<Vec<ProjectMemberCandidate>, ServerError> {
    sqlx::query(
        "SELECT DISTINCT ON (p.owner_user_id) p.owner_user_id, p.display_name
         FROM rooms r
         JOIN room_participants p ON p.room_id = r.id
         WHERE r.project_id = $1 AND p.kind = 'human' AND p.status <> 'detached'
           AND p.owner_user_id <> $2 AND EXISTS (
             SELECT 1 FROM room_participants o
             WHERE o.room_id = r.id AND o.kind = 'human' AND o.status <> 'detached'
               AND o.owner_user_id = $2
           )
         ORDER BY p.owner_user_id, p.updated_at DESC, p.id",
    )
    .bind(project_id.as_uuid())
    .bind(owner.as_uuid())
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| {
        Ok(ProjectMemberCandidate {
            user_id: UserId::from_uuid(row.try_get("owner_user_id")?),
            display_name: row.try_get("display_name")?,
        })
    })
    .collect()
}
