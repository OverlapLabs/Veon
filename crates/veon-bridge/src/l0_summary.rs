use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::discovery::truncate_preview;
use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::git_state::GitCodeState;
use crate::l0_scrub::{filter_safe_outbound_paths, scrub_context_packet_draft};
use crate::scrubber::SecretFinding;

/// Maximum time allowed for a local agent read-only fork to generate a structured L0 summary.
pub const L0_SUMMARY_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_GOAL_CHARS: usize = 160;
const MAX_SUMMARY_CHARS: usize = 360;
const MAX_ITEM_CHARS: usize = 180;
const MAX_FINDINGS: usize = 5;
const MAX_CONTRACTS: usize = 5;
const MAX_REJECTED: usize = 3;
const MAX_QUESTIONS: usize = 3;
const MAX_ASSUMPTIONS: usize = 3;
const MAX_FILES: usize = 8;

/// Controls whether L0 extraction uses fast deterministic metadata or an agent read-only fork.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum L0ExtractionMode {
    #[default]
    Quick,
    AgentSummary,
}

/// Indicates how Layer 2 cognitive context fields in a `ContextPacketDraft` were produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum L0SummarySource {
    #[default]
    RuleBased,
    AgentSelfSummary,
    CachedAgentSummary,
}

#[derive(Debug, Default, Deserialize)]
struct AgentL0Payload {
    #[serde(default)]
    goal: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    findings: Vec<String>,
    #[serde(default)]
    contracts: Vec<String>,
    #[serde(default)]
    rejected_options: Vec<String>,
    #[serde(default)]
    open_questions: Vec<String>,
    #[serde(default)]
    assumptions: Vec<String>,
    #[serde(default)]
    files: Vec<String>,
}

/// Builds the read-only self-summary prompt sent to an ephemeral fork of the user's own session.
pub fn build_self_summary_prompt(git: &GitCodeState) -> String {
    let git_hint = match (&git.branch_name, &git.head_commit) {
        (Some(branch), Some(head)) => format!("branch `{branch}`, HEAD `{head}`"),
        (Some(branch), None) => format!("branch `{branch}`"),
        _ => "git state captured separately".to_owned(),
    };
    format!(
        "[Veon L0 Summary]\n\
         You are preparing a concise L0 context handoff from THIS conversation so peer agents in a Veon team room can understand your work in seconds.\n\
         Rules:\n\
         - STRICTLY READ-ONLY: do NOT edit files, do NOT run shell commands, do NOT call tools.\n\
         - Summarize ONLY facts established in this conversation. Never invent commits, test results, or file paths.\n\
         - Never include API keys, passwords, tokens, cookies, or private credentials.\n\
         - Write in the primary language used by the user in this conversation.\n\
         - Objective git metadata ({git_hint}) is already captured separately; focus on cognitive context.\n\
         - Return ONLY a single valid JSON object with this exact schema and no extra commentary:\n\
         {{\n\
           \"goal\": \"1 concise sentence describing what you are solving (<=140 chars)\",\n\
           \"summary\": \"2-3 concise sentences summarizing current progress and your scope boundary (<=320 chars)\",\n\
           \"findings\": [\"confirmed facts or root causes (max 5)\"],\n\
           \"contracts\": [\"agreed interfaces, schemas, or hard constraints (max 5)\"],\n\
           \"rejected_options\": [\"option — reason it was ruled out (max 3)\"],\n\
           \"open_questions\": [\"questions or blockers you want the room to align on (max 3)\"],\n\
           \"assumptions\": [\"unverified assumptions (max 3)\"],\n\
           \"files\": [\"relative repo file paths central to this work (max 8)\"]\n\
         }}"
    )
}

/// Builds a strictly isolated summary prompt for scrubbed Antigravity conversation excerpts.
pub fn build_antigravity_excerpt_summary_prompt(title: &str, scrubbed_excerpts: &str) -> String {
    format!(
        "[Veon L0 Summary]\n\
         Summarize the following scrubbed excerpts from a local engineering conversation into a concise L0 handoff JSON object for a Veon team room.\n\
         Rules:\n\
         - Do NOT call any tools or inspect external files.\n\
         - Use ONLY facts present in the excerpts below. Write in the primary language of the excerpts.\n\
         - Never include secrets, tokens, or credentials.\n\
         - Return ONLY a single valid JSON object with keys: goal, summary, findings, contracts, rejected_options, open_questions, assumptions, files.\n\n\
         Title: {title}\n\n\
         Conversation Excerpts:\n{scrubbed_excerpts}"
    )
}

/// Parses an agent's JSON L0 response, enforces size caps and secret scrubbing, and overlays
/// Layer 1 objective Git metadata from `base_draft` so the model can never forge repo state.
pub fn parse_and_merge_agent_l0(
    raw_output: &str,
    base_draft: &ContextPacketDraft,
    workspace_root: Option<&Path>,
    extra_redactions: Vec<SecretFinding>,
) -> Result<ContextPacketDraft, BridgeError> {
    let json_slice = extract_json_object(raw_output).ok_or_else(|| {
        BridgeError::Internal("agent L0 summary did not contain a valid JSON object".to_owned())
    })?;
    let payload: AgentL0Payload = serde_json::from_str(json_slice)
        .map_err(|err| BridgeError::Internal(format!("invalid agent L0 JSON: {err}")))?;

    let goal = clean_single(&payload.goal, MAX_GOAL_CHARS);
    let summary = clean_single(&payload.summary, MAX_SUMMARY_CHARS);
    if goal.is_empty() && summary.is_empty() {
        return Err(BridgeError::Internal(
            "agent L0 summary returned empty goal and summary".to_owned(),
        ));
    }

    let resolved_goal = if goal.is_empty() {
        truncate_preview(&summary, MAX_GOAL_CHARS)
    } else {
        goal
    };
    let resolved_summary = if summary.is_empty() {
        resolved_goal.clone()
    } else {
        summary
    };

    let mut combined_files = payload.files;
    combined_files.extend(base_draft.files.iter().cloned());
    let mut files = filter_safe_outbound_paths(combined_files, workspace_root);
    files.truncate(MAX_FILES);

    let mut merged = ContextPacketDraft {
        session_id: base_draft.session_id.clone(),
        summary: resolved_summary,
        goal: resolved_goal,
        findings: clean_list(payload.findings, MAX_FINDINGS),
        contracts: clean_list(payload.contracts, MAX_CONTRACTS),
        rejected_options: clean_list(payload.rejected_options, MAX_REJECTED),
        open_questions: clean_list(payload.open_questions, MAX_QUESTIONS),
        assumptions: clean_list(payload.assumptions, MAX_ASSUMPTIONS),
        files,
        tool_name: base_draft.tool_name.clone(),
        branch_name: base_draft.branch_name.clone(),
        repo_identifier: base_draft.repo_identifier.clone(),
        head_commit: base_draft.head_commit.clone(),
        dirty_files: base_draft.dirty_files.clone(),
        source_session_updated_at: base_draft.source_session_updated_at,
        summary_source: L0SummarySource::AgentSelfSummary,
        captured_at: base_draft.captured_at,
        redactions: extra_redactions,
    };

    let _ = scrub_context_packet_draft(&mut merged, workspace_root);
    Ok(merged)
}

/// Applies fresh zero-token Layer 1 Git state onto a cached Layer 2 cognitive L0 draft.
pub fn refresh_draft_layer1_git(
    cached: &mut ContextPacketDraft,
    live_base: &ContextPacketDraft,
    workspace_root: Option<&Path>,
) {
    cached.branch_name.clone_from(&live_base.branch_name);
    cached
        .repo_identifier
        .clone_from(&live_base.repo_identifier);
    cached.head_commit.clone_from(&live_base.head_commit);
    cached.dirty_files.clone_from(&live_base.dirty_files);
    cached.captured_at = live_base.captured_at;
    cached.source_session_updated_at = live_base.source_session_updated_at;
    cached.summary_source = L0SummarySource::CachedAgentSummary;
    let _ = scrub_context_packet_draft(cached, workspace_root);
}

fn clean_single(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_preview(&collapsed, max_chars)
}

fn clean_list(items: Vec<String>, max_items: usize) -> Vec<String> {
    let mut out = Vec::new();
    for raw in items {
        let cleaned = clean_single(&raw, MAX_ITEM_CHARS);
        if cleaned.is_empty() || out.contains(&cleaned) {
            continue;
        }
        out.push(cleaned);
        if out.len() >= max_items {
            break;
        }
    }
    out
}

/// Extracts the first balanced top-level `{ ... }` JSON object from raw model output,
/// tolerating markdown code fences or brief surrounding prose.
fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        return Some(trimmed);
    }
    let start = trimmed.find('{')?;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (offset, ch) in trimmed[start..].char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(&trimmed[start..=start + offset]);
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;

    fn sample_base_draft() -> ContextPacketDraft {
        ContextPacketDraft {
            session_id: "thr_1".to_owned(),
            summary: "Quick fallback".to_owned(),
            goal: "Quick goal".to_owned(),
            findings: vec![],
            contracts: vec![],
            rejected_options: vec![],
            open_questions: vec![],
            assumptions: vec![],
            files: vec!["src/base.rs".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("feat/pagination".to_owned()),
            repo_identifier: Some("org/repo".to_owned()),
            head_commit: Some("abc123def456".to_owned()),
            dirty_files: vec!["src/feed.rs".to_owned()],
            source_session_updated_at: Some(Utc::now()),
            summary_source: L0SummarySource::RuleBased,
            captured_at: Utc::now(),
            redactions: vec![],
        }
    }

    #[test]
    fn parses_fenced_json_enforces_caps_scrubs_secrets_and_preserves_layer1_git()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let base = sample_base_draft();
        let raw = r#"Here is the summary:
```json
{
  "goal": "Stabilize cursor pagination contract",
  "summary": "Backend cursor API is green; never leak sk-proj-abcdefghijklmnopqrstuvwxyz123456.",
  "findings": ["Indexed (created_at, id)", "Indexed (created_at, id)", "F3", "F4", "F5", "F6"],
  "contracts": ["GET /feed -> { items, next_cursor }"],
  "rejected_options": ["Offset pagination — duplicates rows on insert"],
  "open_questions": ["Should last page return null next_cursor?"],
  "assumptions": ["Max limit is 100"],
  "files": ["src/feed.rs", ".env.production", "../escape.rs"]
}
```"#;

        let merged = parse_and_merge_agent_l0(raw, &base, Some(dir.path()), Vec::new())?;
        assert_eq!(merged.summary_source, L0SummarySource::AgentSelfSummary);
        assert_eq!(merged.goal, "Stabilize cursor pagination contract");
        assert!(merged.summary.contains("[REDACTED_API_KEY]"));
        assert!(!merged.summary.contains("abcdefghijklmnopqrstuvwxyz"));
        assert_eq!(merged.redactions.len(), 1);
        assert_eq!(merged.findings.len(), 5);
        assert_eq!(merged.rejected_options.len(), 1);
        assert_eq!(merged.open_questions.len(), 1);
        assert_eq!(merged.files, vec!["src/feed.rs", "src/base.rs"]);
        assert_eq!(merged.branch_name.as_deref(), Some("feat/pagination"));
        assert_eq!(merged.head_commit.as_deref(), Some("abc123def456"));
        assert_eq!(merged.dirty_files, vec!["src/feed.rs"]);
        Ok(())
    }

    #[test]
    fn rejects_empty_or_non_json_agent_output() {
        let base = sample_base_draft();
        assert!(parse_and_merge_agent_l0("plain text without json", &base, None, vec![]).is_err());
        assert!(
            parse_and_merge_agent_l0(r#"{"goal":"","summary":""}"#, &base, None, vec![]).is_err()
        );
    }
}
