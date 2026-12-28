use std::collections::HashMap;

use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    ArtifactId, DecisionId, EvidenceRecord, MilestoneId, ProjectId, RoomId, UncertaintyLevel,
    UserId, WorkItem, WorkItemId, WorkItemStatus,
};

use crate::error::ServerError;

pub(crate) async fn upsert_work_item(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    item: &WorkItem,
) -> Result<(), ServerError> {
    sqlx::query(
        "INSERT INTO work_items
         (id, project_id, milestone_id, title, target_outcome, acceptance_criteria, status,
          owner_user_id, linked_decision_ids, source_assignment_id, task_room_id, deliverables,
          effort_estimate, uncertainty, verification_evidences, due_date, blocked_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (id) DO UPDATE SET
          milestone_id = EXCLUDED.milestone_id, title = EXCLUDED.title,
          target_outcome = EXCLUDED.target_outcome, acceptance_criteria = EXCLUDED.acceptance_criteria,
          status = EXCLUDED.status, owner_user_id = EXCLUDED.owner_user_id,
          linked_decision_ids = EXCLUDED.linked_decision_ids,
          source_assignment_id = EXCLUDED.source_assignment_id,
          task_room_id = EXCLUDED.task_room_id,
          deliverables = EXCLUDED.deliverables, effort_estimate = EXCLUDED.effort_estimate,
          uncertainty = EXCLUDED.uncertainty, verification_evidences = EXCLUDED.verification_evidences,
          due_date = EXCLUDED.due_date, blocked_reason = EXCLUDED.blocked_reason,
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
    .bind(&item.source_assignment_id)
    .bind(item.task_room_id.map(RoomId::as_uuid))
    .bind(
        item.deliverables
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .bind(&item.effort_estimate)
    .bind(uncertainty_str(item.uncertainty))
    .bind(Json(&item.verification_evidences))
    .bind(item.due_date)
    .bind(&item.blocked_reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn load_work_items(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Vec<WorkItem>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, project_id, milestone_id, title, target_outcome, acceptance_criteria, status,
                owner_user_id, linked_decision_ids, source_assignment_id, task_room_id,
                deliverables, effort_estimate, uncertainty, verification_evidences, due_date,
                blocked_reason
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
    let mut dependencies = HashMap::<Uuid, Vec<WorkItemId>>::new();
    for row in dependency_rows {
        dependencies
            .entry(row.try_get("work_item_id")?)
            .or_default()
            .push(WorkItemId::from_uuid(
                row.try_get("depends_on_work_item_id")?,
            ));
    }
    rows.into_iter()
        .map(|row| decode_work_item(&row, &mut dependencies))
        .collect()
}

fn decode_work_item(
    row: &sqlx::postgres::PgRow,
    dependencies: &mut HashMap<Uuid, Vec<WorkItemId>>,
) -> Result<WorkItem, ServerError> {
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
        due_date: row.try_get("due_date")?,
        blocked_reason: row.try_get("blocked_reason")?,
        owner_user_id: row
            .try_get::<Option<Uuid>, _>("owner_user_id")?
            .map(UserId::from_uuid),
        linked_decision_ids: row
            .try_get::<Vec<Uuid>, _>("linked_decision_ids")?
            .into_iter()
            .map(DecisionId::from_uuid)
            .collect(),
        source_assignment_id: row.try_get("source_assignment_id")?,
        task_room_id: row
            .try_get::<Option<Uuid>, _>("task_room_id")?
            .map(RoomId::from_uuid),
        depends_on_work_item_ids: dependencies.remove(&id).unwrap_or_default(),
        deliverables: row
            .try_get::<Vec<Uuid>, _>("deliverables")?
            .into_iter()
            .map(ArtifactId::from_uuid)
            .collect(),
        verification_evidences: row
            .try_get::<Json<Vec<EvidenceRecord>>, _>("verification_evidences")?
            .0,
        effort_estimate: row.try_get("effort_estimate")?,
        uncertainty: parse_uncertainty(row.try_get::<String, _>("uncertainty")?.as_str())?,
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
