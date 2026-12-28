use std::path::{Component, Path};

use veon_protocol::PublishContextRequest;

use crate::extractor::ContextPacketDraft;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::scrubber::{SecretFinding, scrub_outbound_text};

const DENIED_FILENAMES: &[&str] = &[
    ".env",
    ".env.local",
    ".env.production",
    ".env.development",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "credentials.json",
    "npmrc",
    ".npmrc",
    ".netrc",
];

const DENIED_SEGMENTS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube"];

/// Scrubs every outbound text field and filters sensitive file paths on a `PublishContextRequest`
/// before it leaves the local device.
pub fn scrub_publish_context_request(
    req: &mut PublishContextRequest,
    workspace_root: Option<&Path>,
) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    scrub_string(&mut req.summary, &mut findings);
    scrub_string(&mut req.goal, &mut findings);
    scrub_vec(&mut req.findings, &mut findings);
    scrub_vec(&mut req.contracts, &mut findings);
    scrub_vec(&mut req.rejected_options, &mut findings);
    scrub_vec(&mut req.open_questions, &mut findings);
    scrub_vec(&mut req.assumptions, &mut findings);
    scrub_opt_string(&mut req.test_status, &mut findings);
    scrub_opt_string(&mut req.build_status, &mut findings);
    req.files = filter_safe_outbound_paths(std::mem::take(&mut req.files), workspace_root);
    req.dirty_files =
        filter_safe_outbound_paths(std::mem::take(&mut req.dirty_files), workspace_root);
    findings
}

/// Scrubs every outbound text field and filters sensitive file paths on a local `ContextPacketDraft`,
/// appending any newly detected redactions onto `draft.redactions`.
pub fn scrub_context_packet_draft(
    draft: &mut ContextPacketDraft,
    workspace_root: Option<&Path>,
) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    scrub_string(&mut draft.summary, &mut findings);
    scrub_string(&mut draft.goal, &mut findings);
    scrub_vec(&mut draft.findings, &mut findings);
    scrub_vec(&mut draft.contracts, &mut findings);
    scrub_vec(&mut draft.rejected_options, &mut findings);
    scrub_vec(&mut draft.open_questions, &mut findings);
    scrub_vec(&mut draft.assumptions, &mut findings);
    draft.files = filter_safe_outbound_paths(std::mem::take(&mut draft.files), workspace_root);
    draft.dirty_files =
        filter_safe_outbound_paths(std::mem::take(&mut draft.dirty_files), workspace_root);
    draft.redactions.extend(findings.clone());
    findings
}

/// Drops any path that escapes the workspace root or points to a sensitive secret/credential file.
pub fn filter_safe_outbound_paths(
    paths: Vec<String>,
    workspace_root: Option<&Path>,
) -> Vec<String> {
    let policy =
        workspace_root.and_then(|root| ReadOnlySandboxPolicy::new(root.to_path_buf()).ok());
    let mut out = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let normalized = normalize_candidate(trimmed, workspace_root);
        if normalized.is_empty() || !is_safe_path(&normalized, policy.as_ref()) {
            continue;
        }
        if !out.iter().any(|existing| existing == &normalized) {
            out.push(normalized);
        }
    }
    out
}

fn normalize_candidate(raw: &str, workspace_root: Option<&Path>) -> String {
    if let Some(root) = workspace_root {
        let root_str = root.to_string_lossy();
        if let Some(rel) = raw.strip_prefix(root_str.as_ref()) {
            return rel.trim_start_matches('/').to_owned();
        }
    }
    raw.to_owned()
}

fn is_safe_path(candidate: &str, policy: Option<&ReadOnlySandboxPolicy>) -> bool {
    if let Some(p) = policy {
        return p.validate_read_path(Path::new(candidate)).is_ok();
    }
    let path = Path::new(candidate);
    if path.is_absolute() {
        return false;
    }
    for comp in path.components() {
        match comp {
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
            Component::Normal(part) => {
                let name = part.to_string_lossy();
                if DENIED_SEGMENTS.iter().any(|&seg| seg == name) {
                    return false;
                }
            }
            Component::CurDir => {}
        }
    }
    let has_blocked_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pem") || ext.eq_ignore_ascii_case("key"));
    if has_blocked_ext {
        return false;
    }
    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        let lower = file_name.to_ascii_lowercase();
        if lower.starts_with(".env") || DENIED_FILENAMES.iter().any(|&denied| denied == lower) {
            return false;
        }
    }
    true
}

fn scrub_string(value: &mut String, findings: &mut Vec<SecretFinding>) {
    if value.is_empty() {
        return;
    }
    let report = scrub_outbound_text(value);
    if !report.is_clean() {
        *value = report.redacted_text;
        findings.extend(report.findings);
    }
}

fn scrub_opt_string(value: &mut Option<String>, findings: &mut Vec<SecretFinding>) {
    if let Some(text) = value.as_mut() {
        scrub_string(text, findings);
    }
}

fn scrub_vec(values: &mut [String], findings: &mut Vec<SecretFinding>) {
    for value in values {
        scrub_string(value, findings);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use veon_protocol::ParticipantId;

    #[test]
    fn scrubs_secrets_and_filters_sensitive_paths_from_publish_request()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let mut req = PublishContextRequest {
            expected_version: None,
            participant_id: ParticipantId::new(),
            summary: "Using sk-proj-abcdefghijklmnopqrstuvwxyz123456 in dev".to_owned(),
            goal: "Fix DATABASE_URL=postgres://u:secretpassword@localhost/db".to_owned(),
            findings: vec![
                "Safe finding".to_owned(),
                "Token ghp_abcdefghijklmnopqrstuvwxyz123456".to_owned(),
            ],
            contracts: vec![
                "Header Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890"
                    .to_owned(),
            ],
            rejected_options: vec!["Reuse sk-ant-abcdefghijklmnopqrstuvwxyz123456".to_owned()],
            open_questions: vec!["Should we rotate AUTH_TOKEN=supersecret123456?".to_owned()],
            assumptions: vec!["AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe".to_owned()],
            files: vec![
                "src/api.rs".to_owned(),
                ".env.local".to_owned(),
                "../outside.rs".to_owned(),
                "certs/prod.pem".to_owned(),
                ".ssh/id_ed25519".to_owned(),
            ],
            tool_name: Some("codex".to_owned()),
            branch_name: Some("main".to_owned()),
            repo_identifier: None,
            head_commit: None,
            dirty_files: vec!["src/api.rs".to_owned(), ".env".to_owned()],
            local_session_ref: None,
            source_session_updated_at: None,
            last_handoff_at: None,
            test_status: Some("pass AKIAIOSFODNN7EXAMPLE".to_owned()),
            build_status: Some("ok".to_owned()),
            captured_at: None,
        };

        let findings = scrub_publish_context_request(&mut req, Some(dir.path()));
        assert_eq!(findings.len(), 8);
        assert!(req.summary.contains("[REDACTED_API_KEY]"));
        assert!(req.goal.contains("[REDACTED_ENV_SECRET]"));
        assert!(req.findings[1].contains("[REDACTED_GITHUB_TOKEN]"));
        assert!(req.contracts[0].contains("[REDACTED_JWT]"));
        assert!(req.rejected_options[0].contains("[REDACTED_"));
        assert!(!req.rejected_options[0].contains("abcdefghijklmnopqrstuvwxyz"));
        assert!(req.open_questions[0].contains("[REDACTED_ENV_SECRET]"));
        assert!(req.assumptions[0].contains("[REDACTED_GOOGLE_KEY]"));
        assert!(
            req.test_status
                .as_deref()
                .is_some_and(|s| s.contains("[REDACTED_AWS_KEY]"))
        );
        assert_eq!(req.files, vec!["src/api.rs"]);
        assert_eq!(req.dirty_files, vec!["src/api.rs"]);
        Ok(())
    }

    #[test]
    fn lexical_path_filter_blocks_traversal_and_secrets_without_workspace() {
        let filtered = filter_safe_outbound_paths(
            vec![
                "src/lib.rs".to_owned(),
                "/etc/passwd".to_owned(),
                "../secret.txt".to_owned(),
                ".aws/credentials".to_owned(),
                "private/server.key".to_owned(),
                ".env.production".to_owned(),
            ],
            None,
        );
        assert_eq!(filtered, vec!["src/lib.rs"]);
    }
}
