use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use crate::discovery::{parse_file_uri, truncate_preview};
use crate::sandbox::ReadOnlySandboxPolicy;

const MAX_FILES: usize = 8;

static FILE_REF_REGEX: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|[\s`'(\x22\[])((?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9_.-]+\.(?:rs|ts|tsx|js|jsx|sql|toml|md|json|py|go|css|html))\b",
    )
    .ok()
});

pub(crate) fn extract_bullet_points(chunks: &[String], max_items: usize) -> Vec<String> {
    let mut out = Vec::new();
    for chunk in chunks {
        for raw_line in chunk.lines() {
            let trimmed = raw_line.trim();
            if trimmed.len() < 12 {
                continue;
            }
            let cleaned = trimmed
                .trim_start_matches(['-', '*', '•'])
                .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
                .trim();
            if cleaned.len() < 12 || cleaned.starts_with("```") || cleaned.starts_with('#') {
                continue;
            }
            let item = truncate_preview(cleaned, 150);
            if !out.contains(&item) {
                out.push(item);
                if out.len() >= max_items {
                    return out;
                }
            }
        }
    }
    out
}

pub(crate) fn extract_questions(
    user_chunks: &[String],
    agent_chunks: &[String],
    max_items: usize,
) -> Vec<String> {
    let mut out = Vec::new();
    for chunk in user_chunks.iter().chain(agent_chunks.iter()) {
        for line in chunk.lines() {
            let trimmed = line.trim().trim_start_matches(['-', '*', '•']).trim();
            if trimmed.len() < 8 || trimmed.starts_with("```") {
                continue;
            }
            if trimmed.ends_with('?') || trimmed.ends_with('？') {
                let item = truncate_preview(trimmed, 140);
                if !out.contains(&item) {
                    out.push(item);
                    if out.len() >= max_items {
                        return out;
                    }
                }
            }
        }
    }
    out
}

pub(crate) fn extract_safe_files(text: &str, workspace_root: Option<&Path>) -> Vec<String> {
    let Some(regex) = FILE_REF_REGEX.as_ref() else {
        return Vec::new();
    };
    let policy =
        workspace_root.and_then(|root| ReadOnlySandboxPolicy::new(root.to_path_buf()).ok());
    let mut out = Vec::new();

    for caps in regex.captures_iter(text) {
        let Some(m) = caps.get(1) else {
            continue;
        };
        let raw_candidate = m.as_str().trim();
        let candidate = if let Some(root) = workspace_root {
            let root_str = root.to_string_lossy();
            raw_candidate
                .strip_prefix(root_str.as_ref())
                .map_or(raw_candidate, |rel| rel.trim_start_matches('/'))
        } else {
            raw_candidate
        };

        if let Some(p) = policy.as_ref() {
            if p.validate_read_path(Path::new(candidate)).is_err() {
                continue;
            }
        } else {
            let lower = candidate.to_ascii_lowercase();
            let has_secret_ext = Path::new(candidate)
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("pem") || ext.eq_ignore_ascii_case("key")
                });
            if lower.contains(".env") || lower.contains(".ssh") || has_secret_ext {
                continue;
            }
        }

        if !out.iter().any(|existing| existing == candidate) {
            out.push(candidate.to_owned());
            if out.len() >= MAX_FILES {
                break;
            }
        }
    }
    out
}

pub(crate) fn extract_workspace_from_uris(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(uris) = serde_json::from_str::<Vec<String>>(trimmed) {
        for uri in uris {
            if let Some(path) = parse_file_uri(&uri) {
                return Some(path);
            }
        }
    }
    for part in trimmed.split([',', '\n', ' ']) {
        if let Some(path) = parse_file_uri(part) {
            return Some(path);
        }
    }
    None
}
