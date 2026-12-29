pub mod attachments;
pub mod domain;
pub mod http;
pub mod ids;
pub mod ipc;
pub mod orchestrator;
pub mod ws;

pub use attachments::*;
pub use domain::*;
pub use http::*;
pub use ids::*;
pub use orchestrator::*;
pub use ws::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_envelope_roundtrips_tagged_snake_case_json() -> Result<(), serde_json::Error> {
        let room_id = RoomId::new();
        assert_eq!(serde_json::to_string(&room_id)?, format!("\"{room_id}\""));
        let envelope = WsEnvelope::new(WsEvent::AlignStart(AlignStartPayload { room_id }));
        let json = serde_json::to_string(&envelope)?;
        assert!(json.contains("\"v\":1"));
        assert!(json.contains("\"type\":\"align_start\""));
        let decoded: WsEnvelope = serde_json::from_str(&json)?;
        assert_eq!(decoded, envelope);
        Ok(())
    }

    #[test]
    fn room_mode_migrates_legacy_aliases_to_standalone_and_work_item()
    -> Result<(), serde_json::Error> {
        let legacy_ephemeral: RoomMode = serde_json::from_str("\"ephemeral\"")?;
        let legacy_persistent: RoomMode = serde_json::from_str("\"persistent\"")?;
        assert_eq!(legacy_ephemeral, RoomMode::Standalone);
        assert_eq!(legacy_persistent, RoomMode::WorkItem);
        assert_eq!(
            serde_json::to_string(&RoomMode::Standalone)?,
            "\"standalone\""
        );
        assert_eq!(serde_json::to_string(&RoomMode::WorkItem)?, "\"work_item\"");
        Ok(())
    }

    #[test]
    fn governance_policy_matches_codeowners_and_decision_type_reviewers() {
        let core_owner = UserId::new();
        let api_reviewer = UserId::new();
        let default_reviewer = UserId::new();
        let policy = RoomGovernancePolicy {
            decision_agent_id: None,
            delegate_user_id: None,
            required_reviewer_user_ids: vec![default_reviewer],
            decision_type_rules: vec![DecisionTypeRule {
                decision_kind: DecisionKind::ApiContract,
                required_approver_user_ids: vec![api_reviewer],
                require_dri: true,
            }],
            codeowner_rules: vec![CodeownerRule {
                path_prefix: "crates/veon-protocol/".to_owned(),
                required_reviewer_user_ids: vec![core_owner],
            }],
            escalation_timeout_minutes: Some(60),
            emergency_override_user_ids: Vec::new(),
        };

        let matched = policy.matched_required_reviewers(
            DecisionKind::ApiContract,
            &["crates/veon-protocol/src/ws/mod.rs".to_owned()],
        );
        assert_eq!(matched, vec![default_reviewer, api_reviewer, core_owner]);

        let impl_only = policy.matched_required_reviewers(
            DecisionKind::Implementation,
            &["apps/desktop/src/App.tsx".to_owned()],
        );
        assert_eq!(impl_only, vec![default_reviewer]);
    }
}
