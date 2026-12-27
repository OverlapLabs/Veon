use veon_protocol::{CheckpointKind, RoomState, WsEvent};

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
            self.emit(WsEvent::RoomSnapshot(self.build_snapshot(None)));
        })?;
        self.inherited_decisions = context.decisions;
        self.upstream_evidences = context.receipts;
        self.emit(WsEvent::RoomSnapshot(self.build_snapshot(None)));
        if self.engine.state() == RoomState::Archived {
            return Ok(());
        }
        for old in context.withdrawn {
            let title = format!("上游决策已替代 · {}", old.title);
            let summary = format!(
                "原决策 v{}（{}）已移出基线。请重新确认适用范围，再决定是否关联新版。",
                old.version, old.id
            );
            // A resolved review must stay resolved across refreshes and restarts.
            if self.checkpoints.iter().any(|cp| {
                cp.kind == CheckpointKind::Blocked && cp.title == title && cp.summary == summary
            }) {
                continue;
            }
            self.create_checkpoint(CheckpointKind::Blocked, title, summary, Vec::new())
                .await?;
        }
        Ok(())
    }
}
