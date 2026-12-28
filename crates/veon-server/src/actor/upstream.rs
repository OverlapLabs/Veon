use chrono::Utc;
use veon_protocol::{CheckpointKind, DecisionRecord, RoomState, WsEvent};

use crate::actor::SnapshotQuery;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;
use crate::project_contracts::{UpstreamContext, publish_ledger, upstream_context};

impl RoomActor {
    async fn load_upstream(&self) -> Result<UpstreamContext, ServerError> {
        let (Some(project_id), Some(item_id)) =
            (self.summary.project_id, self.summary.work_item_id)
        else {
            return Ok(UpstreamContext::default());
        };
        let Some(mut project) = self.repo.load_project_snapshot(project_id).await? else {
            return Ok(UpstreamContext::default());
        };
        publish_ledger(self.repo.as_ref(), &mut project).await?;
        Ok(upstream_context(&project, self.summary.id, item_id))
    }

    /// Resolve permissions inside the recipient's actor, using its current
    /// binding. A delayed refresh for a previous project cannot inject its data.
    pub(super) async fn refresh_upstream(&mut self) -> Result<(), ServerError> {
        let context = self.load_upstream().await;
        // Never keep a stale baseline on a failed permission check.
        self.inherited_decisions.clear();
        self.upstream_evidences.clear();
        let context = context.inspect_err(|_| {
            self.emit(WsEvent::RoomSnapshot(
                self.build_snapshot(SnapshotQuery::metadata_only()),
            ));
        })?;
        self.inherited_decisions = context.decisions;
        self.upstream_evidences = context.receipts;
        let result = if self.engine.state() == RoomState::Archived {
            Ok(())
        } else {
            self.reconcile_upstream_reviews(&context.withdrawn).await
        };
        self.emit(WsEvent::RoomSnapshot(
            self.build_snapshot(SnapshotQuery::metadata_only()),
        ));
        result
    }

    async fn reconcile_upstream_reviews(
        &mut self,
        withdrawn: &[DecisionRecord],
    ) -> Result<(), ServerError> {
        // End this review cycle on adoption or unlink. A subsequent rollback
        // creates a new pin, never reopens a manually resolved checkpoint.
        for index in 0..self.checkpoints.len() {
            let cp = &self.checkpoints[index];
            let Some(id) = cp.upstream_review_for else {
                continue;
            };
            if withdrawn.iter().any(|d| d.id == id) {
                continue;
            }
            let mut closed = cp.clone();
            closed.upstream_review_for = None;
            closed.resolved_at.get_or_insert_with(Utc::now);
            self.repo.save_checkpoint(&closed).await?;
            self.checkpoints[index] = closed.clone();
            self.emit(WsEvent::CheckpointUpdated(closed));
        }

        for old in withdrawn {
            // Dedupe even after a manual resolution. Legacy text-only records
            // cannot safely be auto-resolved because users can enter that text.
            let legacy_title = format!("上游决策已替代 · {}", old.title);
            let legacy_summary = format!(
                "原决策 v{}（{}）已移出基线。请重新确认适用范围，再决定是否关联新版。",
                old.version, old.id
            );
            if self.checkpoints.iter().any(|cp| {
                cp.upstream_review_for == Some(old.id)
                    || (cp.kind == CheckpointKind::Blocked
                        && cp.title == legacy_title
                        && cp.summary == legacy_summary)
            }) {
                continue;
            }
            let title = if old.title.trim().is_empty() {
                "上游决策"
            } else {
                &old.title
            };
            let mut review = self.prepare_checkpoint(
                CheckpointKind::Blocked,
                &format!("待复核 · {title}"),
                &format!(
                    "上游决策 v{} 已失效。请与项目负责人核对适用范围，在路线图中审阅新版。",
                    old.version
                ),
                Vec::new(),
                None,
            )?;
            review.upstream_review_for = Some(old.id);
            self.persist_checkpoint(review).await?;
        }
        Ok(())
    }
}
