pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod grok;

use std::path::PathBuf;

use chrono::{DateTime, TimeZone, Utc};
use tracing::warn;

use crate::error::BridgeError;
use crate::session::DiscoveredSession;

#[derive(Debug, Clone)]
pub struct DiscoveryConfig {
    pub home_dir: PathBuf,
    pub max_per_adapter: usize,
}

impl DiscoveryConfig {
    pub fn from_system() -> Result<Self, BridgeError> {
        let home_dir = dirs::home_dir()
            .ok_or_else(|| BridgeError::Internal("unable to resolve user home directory".into()))?;
        Ok(Self::with_home(home_dir))
    }

    pub fn with_home(home_dir: PathBuf) -> Self {
        Self {
            home_dir,
            max_per_adapter: usize::MAX,
        }
    }
}

/// The full catalog uses `usize::MAX`, which exceeds SQLite's signed LIMIT on 64-bit hosts.
pub(super) fn sql_limit(limit: usize) -> i64 {
    i64::try_from(limit).unwrap_or(i64::MAX)
}

/// One malformed metadata value should not discard the other sessions in the same index.
/// Database and statement failures still propagate to the registry.
fn metadata_row<T>(row: rusqlite::Result<T>) -> Result<Option<T>, BridgeError> {
    match row {
        Ok(value) => Ok(Some(value)),
        Err(
            rusqlite::Error::InvalidColumnType(..)
            | rusqlite::Error::FromSqlConversionFailure(..)
            | rusqlite::Error::IntegralValueOutOfRange(..),
        ) => {
            warn!("skipping unreadable local session metadata");
            Ok(None)
        }
        Err(err) => Err(BridgeError::Internal(format!("read session index: {err}"))),
    }
}

/// Discovers local sessions across Antigravity (GUI + CLI), Codex (GUI + CLI), Claude Code, and Grok Build.
///
/// Missing tools or unreadable individual databases are logged and skipped rather than failing
/// discovery for other installed tools.
pub async fn discover_all_sessions(
    config: &DiscoveryConfig,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let cfg = config.clone();
    tokio::task::spawn_blocking(move || {
        let mut sessions = Vec::new();

        match antigravity::discover_antigravity_sessions(&cfg.home_dir, cfg.max_per_adapter) {
            Ok(mut list) => sessions.append(&mut list),
            Err(err) => warn!(error = %err, "antigravity discovery skipped"),
        }
        match codex::discover_codex_sessions(&cfg.home_dir, cfg.max_per_adapter) {
            Ok(mut list) => sessions.append(&mut list),
            Err(err) => warn!(error = %err, "codex discovery skipped"),
        }
        match claude::discover_claude_sessions(&cfg.home_dir, cfg.max_per_adapter) {
            Ok(mut list) => sessions.append(&mut list),
            Err(err) => warn!(error = %err, "claude code discovery skipped"),
        }

        sessions.extend(grok::discover_grok_sessions(
            &cfg.home_dir,
            cfg.max_per_adapter,
        ));
        sessions.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(sessions)
    })
    .await
    .map_err(|err| BridgeError::Internal(format!("discovery task failed: {err}")))?
}

pub(crate) fn parse_flexible_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some(Utc.from_utc_datetime(&naive));
        }
    }
    if let Ok(num) = trimmed.parse::<i64>() {
        return timestamp_from_epoch(num);
    }
    None
}

pub(crate) fn timestamp_from_epoch(raw: i64) -> Option<DateTime<Utc>> {
    if raw <= 0 {
        return None;
    }
    // Distinguish milliseconds (>= 10^12) from seconds.
    if raw >= 1_000_000_000_000 {
        DateTime::from_timestamp_millis(raw)
    } else {
        DateTime::from_timestamp(raw, 0)
    }
}

/// A local client name may become the default public mention label.
pub(crate) fn session_name(raw: &str, id: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case(id) {
        return None;
    }
    let clean = crate::scrubber::scrub_outbound_text(raw).redacted_text;
    Some(clean.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub(crate) fn truncate_preview(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        head
    }
}

pub(crate) fn parse_file_uri(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_prefix("file://localhost")
        .or_else(|| trimmed.strip_prefix("file://"))
        .unwrap_or(trimmed);
    let decoded = percent_decode_basic(stripped);
    if decoded.is_empty() {
        None
    } else {
        Some(PathBuf::from(decoded))
    }
}

fn percent_decode_basic(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%'
            && idx + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[idx + 1]), hex_val(bytes[idx + 2]))
        {
            out.push((hi << 4) | lo);
            idx += 3;
            continue;
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

const fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
