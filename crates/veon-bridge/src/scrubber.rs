use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretFinding {
    pub rule_id: String,
    pub description: String,
    pub sample_preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrubReport {
    pub redacted_text: String,
    pub findings: Vec<SecretFinding>,
}

impl ScrubReport {
    pub fn is_clean(&self) -> bool {
        self.findings.is_empty()
    }
}

struct SecretRule {
    id: &'static str,
    description: &'static str,
    pattern: &'static str,
    replacement: &'static str,
}

const RULES: &[SecretRule] = &[
    SecretRule {
        id: "private_key_block",
        description: "PEM private key material",
        pattern: r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        replacement: "[REDACTED_PRIVATE_KEY]",
    },
    SecretRule {
        id: "openai_key",
        description: "OpenAI-style API key",
        pattern: r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b",
        replacement: "[REDACTED_API_KEY]",
    },
    SecretRule {
        id: "anthropic_key",
        description: "Anthropic API key",
        pattern: r"\bsk-ant-[A-Za-z0-9_-]{20,}\b",
        replacement: "[REDACTED_ANTHROPIC_KEY]",
    },
    SecretRule {
        id: "github_token",
        description: "GitHub personal/fine-grained access token",
        pattern: r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b",
        replacement: "[REDACTED_GITHUB_TOKEN]",
    },
    SecretRule {
        id: "google_api_key",
        description: "Google API key",
        pattern: r"\bAIza[0-9A-Za-z_-]{35}\b",
        replacement: "[REDACTED_GOOGLE_KEY]",
    },
    SecretRule {
        id: "aws_access_key",
        description: "AWS access key ID",
        pattern: r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        replacement: "[REDACTED_AWS_KEY]",
    },
    SecretRule {
        id: "bearer_jwt",
        description: "Bearer JWT credential",
        pattern: r"(?i)\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
        replacement: "Bearer [REDACTED_JWT]",
    },
    SecretRule {
        id: "env_secret_assignment",
        description: "Sensitive environment variable assignment",
        pattern: r"(?i)\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|DATABASE_URL|DB_PASSWORD|AUTH_TOKEN)\s*=\s*[^\s'\x22`]{8,}",
        replacement: "[REDACTED_ENV_SECRET]",
    },
];

struct CompiledRule {
    id: &'static str,
    description: &'static str,
    regex: Regex,
    replacement: &'static str,
}

static COMPILED_RULES: LazyLock<Vec<CompiledRule>> = LazyLock::new(|| {
    RULES
        .iter()
        .filter_map(|rule| {
            Regex::new(rule.pattern).ok().map(|regex| CompiledRule {
                id: rule.id,
                description: rule.description,
                regex,
                replacement: rule.replacement,
            })
        })
        .collect()
});

/// Scans outbound L0 context packets and A2A replies before they ever leave the local machine.
pub fn scrub_outbound_text(input: &str) -> ScrubReport {
    let mut redacted = input.to_owned();
    let mut findings = Vec::new();

    for rule in COMPILED_RULES.iter() {
        let mut matched_any = false;
        let next = rule
            .regex
            .replace_all(&redacted, |caps: &regex::Captures<'_>| {
                matched_any = true;
                let raw = caps.get(0).map_or("", |m| m.as_str());
                let preview = mask_preview(raw);
                findings.push(SecretFinding {
                    rule_id: rule.id.to_owned(),
                    description: rule.description.to_owned(),
                    sample_preview: preview,
                });
                rule.replacement
            });
        if matched_any {
            redacted = next.into_owned();
        }
    }

    ScrubReport {
        redacted_text: redacted,
        findings,
    }
}

fn mask_preview(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 8 {
        return "***".to_owned();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 3..].iter().collect();
    format!("{head}...{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_technical_discussion_passes_without_false_positives() {
        let text = "Server returns 429 without Retry-After in api/auth-rate-limit.ts:48.";
        let report = scrub_outbound_text(text);
        assert!(report.is_clean());
        assert_eq!(report.redacted_text, text);
    }

    #[test]
    fn detects_and_redacts_api_keys_and_env_secrets() {
        let sample = concat!(
            "Found token sk-proj-abcdefghijklmnopqrstuvwxyz123456 and ",
            "DATABASE_URL=postgres://veon:supersecretpass@127.0.0.1:5432/veon"
        );
        let report = scrub_outbound_text(sample);
        assert!(!report.is_clean());
        assert_eq!(report.findings.len(), 2);
        assert!(!report.redacted_text.contains("supersecretpass"));
        assert!(!report.redacted_text.contains("abcdefghijklmnopqrstuvwxyz"));
        assert!(report.redacted_text.contains("[REDACTED_API_KEY]"));
        assert!(report.redacted_text.contains("[REDACTED_ENV_SECRET]"));
    }

    #[test]
    fn detects_private_key_blocks() {
        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----";
        let report = scrub_outbound_text(pem);
        assert_eq!(report.findings.len(), 1);
        assert_eq!(report.redacted_text, "[REDACTED_PRIVATE_KEY]");
    }
}
