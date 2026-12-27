use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    Milestone, MilestoneId, Project, ProjectId, ProjectSnapshot, RoadmapPatch, RoadmapPatchId,
    UncertaintyLevel, UserId, WorkItem, WorkItemId, WorkItemStatus,
};

use crate::error::ServerError;

pub(crate) async fn list_projects(
    pool: &PgPool,
    user_id: UserId,
) -> Result<Vec<Project>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, name, repository, created_by, created_at, updated_at
         FROM projects WHERE created_by = $1 ORDER BY updated_at DESC, id DESC",
    )
    .bind(user_id.as_uuid())
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(|row| project_from_row(&row)).collect()
}

pub(crate) async fn save_snapshot(
    pool: &PgPool,
    snapshot: &ProjectSnapshot,
) -> Result<(), ServerError> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO projects (id, name, repository, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, repository = EXCLUDED.repository,
         updated_at = EXCLUDED.updated_at",
    )
    .bind(snapshot.project.id.as_uuid())
    .bind(&snapshot.project.name)
    .bind(&snapshot.project.repository)
    .bind(snapshot.project.created_by.as_uuid())
    .bind(snapshot.project.created_at)
    .bind(snapshot.project.updated_at)
    .execute(&mut *tx)
    .await?;
    for milestone in &snapshot.milestones {
        sqlx::query(
            "INSERT INTO milestones (id, project_id, title, target_outcome, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET
                 title = EXCLUDED.title,
                 target_outcome = EXCLUDED.target_outcome",
        )
        .bind(milestone.id.as_uuid())
        .bind(milestone.project_id.as_uuid())
        .bind(&milestone.title)
        .bind(&milestone.target_outcome)
        .bind(milestone.created_at)
        .execute(&mut *tx)
        .await?;
    }
    let work_item_ids: Vec<Uuid> = snapshot.work_items.iter().map(|i| i.id.as_uuid()).collect();
    sqlx::query(
        "DELETE FROM work_item_dependencies
         WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = $1)",
    )
    .bind(snapshot.project.id.as_uuid())
    .execute(&mut *tx)
    .await?;
    for item in &snapshot.work_items {
        upsert_work_item(&mut tx, item).await?;
    }
    for item in &snapshot.work_items {
        for dependency in &item.depends_on_work_item_ids {
            sqlx::query(
                "INSERT INTO work_item_dependencies (work_item_id, depends_on_work_item_id)
                 VALUES ($1, $2)",
            )
            .bind(item.id.as_uuid())
            .bind(dependency.as_uuid())
            .execute(&mut *tx)
            .await?;
        }
    }
    sqlx::query("DELETE FROM work_items WHERE project_id = $1 AND NOT (id = ANY($2))")
        .bind(snapshot.project.id.as_uuid())
        .bind(&work_item_ids)
        .execute(&mut *tx)
        .await?;
    let milestone_ids: Vec<Uuid> = snapshot.milestones.iter().map(|m| m.id.as_uuid()).collect();
    sqlx::query("DELETE FROM milestones WHERE project_id = $1 AND NOT (id = ANY($2))")
        .bind(snapshot.project.id.as_uuid())
        .bind(&milestone_ids)
        .execute(&mut *tx)
        .await?;
    for patch in &snapshot.patches {
        sqlx::query(
            "INSERT INTO roadmap_patches
             (id, project_id, source_decision_id, operations, ai_provenance, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(patch.id.as_uuid())
        .bind(patch.project_id.as_uuid())
        .bind(patch.source_decision_id.as_uuid())
        .bind(Json(&patch.operations))
        .bind(patch.ai_provenance.as_ref().map(Json))
        .bind(patch.created_at)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn load_snapshot(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Option<ProjectSnapshot>, ServerError> {
    let project = sqlx::query(
        "SELECT id, name, repository, created_by, created_at, updated_at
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
    let items = load_work_items(pool, project_id).await?;
    let patches = sqlx::query(
        "SELECT id, project_id, source_decision_id, operations, ai_provenance, created_at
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
            rolled_back_at: None,
            created_at: row.try_get("created_at")?,
        })
    })
    .collect::<Result<Vec<_>, ServerError>>()?;
    Ok(Some(ProjectSnapshot {
        project,
        milestones,
        work_items: items,
        patches,
        decisions: Vec::new(),
    }))
}

async fn upsert_work_item(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    item: &WorkItem,
) -> Result<(), ServerError> {
    sqlx::query(
        "INSERT INTO work_items
         (id, project_id, milestone_id, title, target_outcome, acceptance_criteria, status,
          owner_user_id, linked_decision_ids, task_room_id, deliverables, effort_estimate,
          uncertainty, verification_evidences)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET
          milestone_id = EXCLUDED.milestone_id, title = EXCLUDED.title,
          target_outcome = EXCLUDED.target_outcome, acceptance_criteria = EXCLUDED.acceptance_criteria,
          status = EXCLUDED.status, owner_user_id = EXCLUDED.owner_user_id,
          linked_decision_ids = EXCLUDED.linked_decision_ids, task_room_id = EXCLUDED.task_room_id,
          deliverables = EXCLUDED.deliverables, effort_estimate = EXCLUDED.effort_estimate,
          uncertainty = EXCLUDED.uncertainty, verification_evidences = EXCLUDED.verification_evidences,
          updated_at = NOW()",
    )
    .bind(item.id.as_uuid())
    .bind(item.project_id.as_uuid())
    .bind(item.milestone_id.map(MilestoneId::as_uuid))
    .bind(&item.title)
    .bind(&item.target_outcome)
    .bind(Json(&item.acceptance_criteria))
    .bind(work_item_status_str(item.status))
    .bind(item.owner_user_id.map(UserId::as_uuid))
    .bind(
        item.linked_decision_ids
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .bind(item.task_room_id.map(veon_protocol::RoomId::as_uuid))
    .bind(
        item.deliverables
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .bind(&item.effort_estimate)
    .bind(uncertainty_str(item.uncertainty))
    .bind(Json(&item.verification_evidences))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn load_work_items(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Vec<WorkItem>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, project_id, milestone_id, title, target_outcome, acceptance_criteria, status,
                owner_user_id, linked_decision_ids, task_room_id, deliverables, effort_estimate,
                uncertainty, verification_evidences
         FROM work_items WHERE project_id = $1 ORDER BY created_at, id",
    )
    .bind(project_id.as_uuid())
    .fetch_all(pool)
    .await?;
    let dependency_rows = sqlx::query(
        "SELECT work_item_id, depends_on_work_item_id FROM work_item_dependencies
         WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = $1)",
    )
    .bind(project_id.as_uuid())
    .fetch_all(pool)
    .await?;
    let mut dependencies = std::collections::HashMap::<Uuid, Vec<WorkItemId>>::new();
    for row in dependency_rows {
        dependencies
            .entry(row.try_get("work_item_id")?)
            .or_default()
            .push(WorkItemId::from_uuid(
                row.try_get("depends_on_work_item_id")?,
            ));
    }
    rows.into_iter()
        .map(|row| {
            let id: Uuid = row.try_get("id")?;
            Ok(WorkItem {
                id: WorkItemId::from_uuid(id),
                project_id: ProjectId::from_uuid(row.try_get("project_id")?),
                milestone_id: row
                    .try_get::<Option<Uuid>, _>("milestone_id")?
                    .map(MilestoneId::from_uuid),
                title: row.try_get("title")?,
                target_outcome: row.try_get("target_outcome")?,
                acceptance_criteria: row
                    .try_get::<Json<Vec<String>>, _>("acceptance_criteria")?
                    .0,
                status: parse_work_item_status(row.try_get::<String, _>("status")?.as_str())?,
                owner_user_id: row
                    .try_get::<Option<Uuid>, _>("owner_user_id")?
                    .map(UserId::from_uuid),
                linked_decision_ids: row
                    .try_get::<Vec<Uuid>, _>("linked_decision_ids")?
                    .into_iter()
                    .map(veon_protocol::DecisionId::from_uuid)
                    .collect(),
                task_room_id: row
                    .try_get::<Option<Uuid>, _>("task_room_id")?
                    .map(veon_protocol::RoomId::from_uuid),
                depends_on_work_item_ids: dependencies.remove(&id).unwrap_or_default(),
                deliverables: row
                    .try_get::<Vec<Uuid>, _>("deliverables")?
                    .into_iter()
                    .map(veon_protocol::ArtifactId::from_uuid)
                    .collect(),
                verification_evidences: row
                    .try_get::<Json<Vec<veon_protocol::EvidenceRecord>>, _>(
                        "verification_evidences",
                    )?
                    .0,
                effort_estimate: row.try_get("effort_estimate")?,
                uncertainty: parse_uncertainty(row.try_get::<String, _>("uncertainty")?.as_str())?,
            })
        })
        .collect()
}

fn project_from_row(row: &sqlx::postgres::PgRow) -> Result<Project, ServerError> {
    Ok(Project {
        id: ProjectId::from_uuid(row.try_get("id")?),
        name: row.try_get("name")?,
        repository: row.try_get("repository")?,
        created_by: UserId::from_uuid(row.try_get("created_by")?),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const fn work_item_status_str(status: WorkItemStatus) -> &'static str {
    match status {
        WorkItemStatus::Backlog => "backlog",
        WorkItemStatus::Ready => "ready",
        WorkItemStatus::InProgress => "in_progress",
        WorkItemStatus::InReview => "in_review",
        WorkItemStatus::Blocked => "blocked",
        WorkItemStatus::Verified => "verified",
        WorkItemStatus::Cancelled => "cancelled",
    }
}
fn parse_work_item_status(raw: &str) -> Result<WorkItemStatus, ServerError> {
    match raw {
        "backlog" => Ok(WorkItemStatus::Backlog),
        "ready" => Ok(WorkItemStatus::Ready),
        "in_progress" => Ok(WorkItemStatus::InProgress),
        "in_review" => Ok(WorkItemStatus::InReview),
        "blocked" => Ok(WorkItemStatus::Blocked),
        "verified" => Ok(WorkItemStatus::Verified),
        "cancelled" => Ok(WorkItemStatus::Cancelled),
        other => Err(ServerError::Internal(format!(
            "unexpected work item status: {other}"
        ))),
    }
}
const fn uncertainty_str(level: UncertaintyLevel) -> &'static str {
    match level {
        UncertaintyLevel::Low => "low",
        UncertaintyLevel::Medium => "medium",
        UncertaintyLevel::High => "high",
    }
}
fn parse_uncertainty(raw: &str) -> Result<UncertaintyLevel, ServerError> {
    match raw {
        "low" => Ok(UncertaintyLevel::Low),
        "medium" => Ok(UncertaintyLevel::Medium),
        "high" => Ok(UncertaintyLevel::High),
        other => Err(ServerError::Internal(format!(
            "unexpected uncertainty: {other}"
        ))),
    }
}
