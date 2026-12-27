use std::fmt::Write as _;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use veon_protocol::{DecisionRecord, DecisionSyncPayload, RoomId};

use super::{Contract, write_atomic};
use crate::error::BridgeError;

/// A pre-v2 event lacks a complete baseline. Preserve any other legacy contracts without
/// downgrading a versioned index or copying session-specific content from the old layout.
pub(super) fn write_single_contract(
    dir: &Path,
    payload: &DecisionSyncPayload,
) -> Result<(), BridgeError> {
    let contract = Contract::from(payload);
    let index = dir.join("current.md");
    let mut current = read_index(&index)?;
    if generation(&current) > 0 {
        return Err(BridgeError::Internal(
            "complete decision baseline required".to_owned(),
        ));
    }
    if !current.starts_with("<!-- veon:0 -->") {
        current = index_header(payload.room_id, 0);
    }
    write_atomic(
        &dir.join(contract.path()),
        &contract.render(payload.room_id),
    )?;
    if !current.contains(&format!("]({})", contract.path())) {
        current.push_str(&contract.summary());
    }
    write_atomic(&index, &current)
}

fn index_header(room_id: RoomId, stamp: i64) -> String {
    format!(
        "<!-- veon:{stamp} -->\n# 当前生效决策\n\nRoom ID: `{room_id}`\n\n\
         仅以下版本生效。未列出的历史契约与个人交接均不可作为执行依据。\n\n"
    )
}

fn generation(index: &str) -> i64 {
    index
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("<!-- veon:"))
        .and_then(|s| s.strip_suffix(" -->"))
        .and_then(|s| s.parse().ok())
        .unwrap_or_default()
}

fn read_index(path: &Path) -> Result<String, BridgeError> {
    match fs::read_to_string(path) {
        Ok(data) => Ok(data),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidData) => {
            Ok(String::new())
        }
        Err(e) => Err(e.into()),
    }
}

pub(super) fn write_baseline(
    dir: &Path,
    room_id: RoomId,
    records: &[DecisionRecord],
) -> Result<PathBuf, BridgeError> {
    let index = dir.join("current.md");
    let mut active: Vec<_> = records
        .iter()
        .filter(|d| d.status.is_effective_baseline())
        .collect();
    active.sort_unstable_by_key(|d| (d.confirmed_at.unwrap_or(d.created_at), d.id));
    active.dedup_by_key(|d| d.id);
    // A withdrawn upstream contract can be newer than every local decision.
    // Compare only local confirmations so removal cannot make a fresh snapshot look stale.
    let stamp = active
        .iter()
        .rev()
        .find(|d| d.room_id == room_id)
        .map_or(0, |d| {
            d.confirmed_at.unwrap_or(d.created_at).timestamp_micros()
        });
    // Async adapters may finish out of order. A delayed delivery may never re-activate
    // a superseded decision or remove a newer independent decision.
    let previous = read_index(&index)?;
    if generation(&previous) > stamp && !active.is_empty() {
        return Err(BridgeError::Internal("stale decision baseline".to_owned()));
    }
    let mut current = index_header(room_id, stamp);
    let _ = writeln!(current, "共 {} 项生效决策。\n", active.len());
    for record in active {
        let contract = Contract::from(record);
        write_atomic(&dir.join(contract.path()), &contract.render(room_id))?;
        current.push_str(&contract.summary());
    }
    if current != previous {
        write_atomic(&index, &current)?;
    }
    Ok(index)
}
