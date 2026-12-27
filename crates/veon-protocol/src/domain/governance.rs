use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{ParticipantStatus, ParticipantSummary};
use crate::ids::{ParticipantId, UserId};

/// Classification of a structured decision for governance authorization rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionKind {
    #[default]
    Implementation,
    ApiContract,
    ArchitectureMigration,
}

/// Strategy selected by a local owner when signing off on a decision handoff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HandoffStrategy {
    #[default]
    ContinueInPlace,
    ForkNewSession,
    GuiHandoffOnly,
}

/// Optional authorization rule scoped to a specific `DecisionKind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionTypeRule {
    pub decision_kind: DecisionKind,
    #[serde(default)]
    pub required_approver_user_ids: Vec<UserId>,
    #[serde(default)]
    pub require_dri: bool,
}

/// Codeowners-like path mapping that auto-requires component reviewers when cited files match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CodeownerRule {
    pub path_prefix: String,
    #[serde(default)]
    pub required_reviewer_user_ids: Vec<UserId>,
}

/// Room-level decision governance policy (DRI delegate, co-signers, codeowners, escalation, emergency).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomGovernancePolicy {
    // None follows the first non-detached agent in room join order.
    #[serde(default)]
    pub decision_agent_id: Option<ParticipantId>,
    #[serde(default)]
    pub delegate_user_id: Option<UserId>,
    #[serde(default)]
    pub required_reviewer_user_ids: Vec<UserId>,
    #[serde(default)]
    pub decision_type_rules: Vec<DecisionTypeRule>,
    #[serde(default)]
    pub codeowner_rules: Vec<CodeownerRule>,
    #[serde(default)]
    pub escalation_timeout_minutes: Option<u32>,
    #[serde(default)]
    pub emergency_override_user_ids: Vec<UserId>,
}

impl RoomGovernancePolicy {
    /// Removing an agent clears its assignment. Going offline or dormant does not.
    pub fn clear_detached_agent(&mut self, participant: &ParticipantSummary) -> bool {
        if participant.status == ParticipantStatus::Detached
            && self.decision_agent_id == Some(participant.id)
        {
            self.decision_agent_id = None;
            return true;
        }
        false
    }

    /// Resolves required reviewer user IDs matching the given `decision_kind` and `referenced_files`.
    pub fn matched_required_reviewers(
        &self,
        decision_kind: DecisionKind,
        referenced_files: &[String],
    ) -> Vec<UserId> {
        let mut required = Vec::new();
        let mut push_unique = |uid: UserId| {
            if !required.contains(&uid) {
                required.push(uid);
            }
        };

        for &uid in &self.required_reviewer_user_ids {
            push_unique(uid);
        }
        for rule in &self.decision_type_rules {
            if rule.decision_kind == decision_kind {
                for &uid in &rule.required_approver_user_ids {
                    push_unique(uid);
                }
            }
        }
        for rule in &self.codeowner_rules {
            let prefix = rule.path_prefix.trim().trim_start_matches("./");
            if prefix.is_empty() {
                continue;
            }
            let matched = referenced_files.iter().any(|file| {
                let normalized = file.trim().trim_start_matches("./");
                normalized == prefix
                    || normalized.starts_with(prefix)
                    || normalized.contains(&format!("/{prefix}"))
            });
            if matched {
                for &uid in &rule.required_reviewer_user_ids {
                    push_unique(uid);
                }
            }
        }
        required
    }
}
