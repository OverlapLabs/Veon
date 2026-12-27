use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use std::sync::Arc;

use chrono::{DateTime, Utc};
use veon_protocol::{DecisionId, DecisionRecord, DecisionStatus, DecisionSyncPayload, RoomId};

use super::{Contract, PROJECTION_WRITE, room_dir, write_atomic};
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
    ContractIndex::from_records(room_id, records).write(dir)
}

// Keep only public material between live events. Neither the group's discussion
// nor any personal instructions are needed to refresh an existing index.
struct IndexedContract {
    id: DecisionId,
    origin: RoomId,
    confirmed: DateTime<Utc>,
    path: String,
    body: String,
    summary: String,
}

#[derive(Clone)]
pub(crate) struct ContractIndex {
    room: RoomId,
    active: HashMap<DecisionId, Arc<IndexedContract>>,
    retired: HashSet<DecisionId>,
}

impl ContractIndex {
    pub(crate) fn from_records<'a>(
        room: RoomId,
        records: impl IntoIterator<Item = &'a DecisionRecord>,
    ) -> Self {
        let mut index = Self {
            room,
            active: HashMap::new(),
            retired: HashSet::new(),
        };
        for record in records {
            index.observe(record);
        }
        index
    }

    /// Confirmations are immutable. Do not rewrite on subsequent receipts or
    /// assessments, or publish a temporarily empty index between versions.
    pub(crate) fn observe(&mut self, record: &DecisionRecord) -> bool {
        if record.status == DecisionStatus::Superseded {
            self.retire(record.id);
            return false;
        }
        if !record.status.is_effective_baseline()
            || self.active.contains_key(&record.id)
            || self.retired.contains(&record.id)
        {
            return false;
        }
        if let Some(old) = record.supersedes_decision_id {
            self.retire(old);
        }
        let view = Contract::from(record);
        self.active.insert(
            record.id,
            Arc::new(IndexedContract {
                id: record.id,
                origin: record.room_id,
                confirmed: record.confirmed_at.unwrap_or(record.created_at),
                path: view.path(),
                body: view.render(self.room),
                summary: view.summary(),
            }),
        );
        true
    }

    fn retire(&mut self, id: DecisionId) {
        self.retired.insert(id);
        self.active.remove(&id);
    }

    /// A live confirmation alone must never opt a new workspace into writeback.
    pub(crate) fn refresh_existing(&self, root: &Path) -> Result<(), BridgeError> {
        let _guard = PROJECTION_WRITE
            .lock()
            .map_err(|_| BridgeError::Internal("projection lock poisoned".to_owned()))?;
        let dir = room_dir(root, self.room);
        if dir.join("current.md").is_file() {
            self.write(&dir)?;
        }
        Ok(())
    }

    fn write(&self, dir: &Path) -> Result<PathBuf, BridgeError> {
        let index = dir.join("current.md");
        let mut active: Vec<_> = self.active.values().collect();
        active.sort_unstable_by_key(|d| (d.confirmed, d.id));
        // Only compare local confirmations. Removing inherited contracts can
        // make the newest remaining upstream confirmation older.
        let stamp = active
            .iter()
            .rev()
            .find(|d| d.origin == self.room)
            .map_or(0, |d| d.confirmed.timestamp_micros());
        let previous = read_index(&index)?;
        if generation(&previous) > stamp && !active.is_empty() {
            return Err(BridgeError::Internal("stale decision baseline".to_owned()));
        }
        let mut current = index_header(self.room, stamp);
        let _ = writeln!(current, "共 {} 项生效决策。\n", active.len());
        for record in active {
            write_atomic(&dir.join(&record.path), &record.body)?;
            current.push_str(&record.summary);
        }
        if current != previous {
            write_atomic(&index, &current)?;
        }
        Ok(index)
    }
}
