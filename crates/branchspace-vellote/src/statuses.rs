//! Workspace status catalog stored at `<vellote_root>/statuses.json`.

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::fsio::atomic_write;

pub const STATUS_COLORS: &[&str] = &["stone", "sky", "sage", "warm", "rose", "lavender", "paper"];

const ACTIVE_LIMIT: usize = 32;
const REMOVED_LIMIT: usize = 32;

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusDef {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusCatalog {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub statuses: Vec<StatusDef>,
    #[serde(default)]
    pub removed: Vec<StatusDef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum StatusCatalogOp {
    Add { name: String, color: String },
    Rename { id: String, name: String },
    Recolor { id: String, color: String },
    Reorder { ids: Vec<String> },
    Remove { id: String },
    Restore { id: String },
}

#[derive(Debug, Error)]
pub enum StatusError {
    #[error("revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("unknown status: {0}")]
    UnknownStatus(String),
    #[error("invalid status name")]
    InvalidName,
    #[error("duplicate status name")]
    DuplicateName,
    #[error("invalid status color: {0}")]
    InvalidColor(String),
    #[error("status catalog is full")]
    Capacity,
    #[error("reorder is not an exact permutation")]
    InvalidReorder,
    #[error("status is not removed: {0}")]
    NotRemoved(String),
    #[error("revision overflow")]
    Overflow,
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub struct StatusStore {
    root: PathBuf,
    gate: Mutex<()>,
}

impl StatusCatalog {
    pub fn has_active(&self, id: &str) -> bool {
        self.statuses.iter().any(|status| status.id == id)
    }

    pub fn resolve_status_id(&self, raw: Option<&str>) -> Option<String> {
        let raw = raw.map(str::trim).filter(|value| !value.is_empty())?;
        self.has_active(raw).then(|| raw.to_owned())
    }

    pub fn status_name(&self, id: &str) -> Option<&str> {
        self.statuses
            .iter()
            .find(|status| status.id == id)
            .map(|status| status.name.as_str())
    }
}

impl StatusStore {
    pub fn open(vellote_root: impl AsRef<Path>) -> Result<Self, StatusError> {
        let root = vellote_root.as_ref().to_path_buf();
        fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            gate: Mutex::new(()),
        })
    }

    pub fn get(&self) -> Result<StatusCatalog, StatusError> {
        let _guard = self.lock()?;
        self.load()
    }

    pub fn has_active(&self, id: &str) -> Result<bool, StatusError> {
        Ok(self.get()?.has_active(id))
    }

    pub fn resolve_status_id(&self, raw: Option<&str>) -> Result<Option<String>, StatusError> {
        Ok(self.get()?.resolve_status_id(raw))
    }

    pub fn status_name(&self, id: &str) -> Result<Option<String>, StatusError> {
        Ok(self.get()?.status_name(id).map(str::to_owned))
    }

    pub fn apply(
        &self,
        expected_revision: u64,
        op: StatusCatalogOp,
    ) -> Result<StatusCatalog, StatusError> {
        let _guard = self.lock()?;
        let mut catalog = self.load()?;
        if catalog.revision != expected_revision {
            return Err(StatusError::RevisionConflict {
                expected: expected_revision,
                actual: catalog.revision,
            });
        }
        apply_op(&mut catalog, op)?;
        catalog.revision = catalog
            .revision
            .checked_add(1)
            .ok_or(StatusError::Overflow)?;
        self.save(&catalog)?;
        Ok(catalog)
    }

    fn load(&self) -> Result<StatusCatalog, StatusError> {
        let path = self.path();
        if !path.exists() {
            return Ok(default_catalog());
        }
        let bytes = fs::read(path)?;
        let mut catalog: StatusCatalog = serde_json::from_slice(&bytes)?;
        if catalog.schema_version == 0 {
            catalog.schema_version = default_schema_version();
        }
        for status in catalog
            .statuses
            .iter_mut()
            .chain(catalog.removed.iter_mut())
        {
            status.color = fallback_color(&status.color);
        }
        Ok(catalog)
    }

    fn save(&self, catalog: &StatusCatalog) -> Result<(), StatusError> {
        let mut bytes = serde_json::to_vec_pretty(catalog)?;
        bytes.push(b'\n');
        atomic_write(&self.path(), &bytes)?;
        Ok(())
    }

    fn path(&self) -> PathBuf {
        self.root.join("statuses.json")
    }

    fn lock(&self) -> Result<MutexGuard<'_, ()>, StatusError> {
        self.gate.lock().map_err(|_| StatusError::LockPoisoned)
    }
}

fn default_catalog() -> StatusCatalog {
    StatusCatalog {
        schema_version: default_schema_version(),
        revision: 0,
        statuses: vec![
            StatusDef {
                id: "status-todo".to_owned(),
                name: "대기".to_owned(),
                color: "stone".to_owned(),
            },
            StatusDef {
                id: "status-doing".to_owned(),
                name: "진행중".to_owned(),
                color: "sky".to_owned(),
            },
            StatusDef {
                id: "status-done".to_owned(),
                name: "완료".to_owned(),
                color: "sage".to_owned(),
            },
        ],
        removed: Vec::new(),
    }
}

fn apply_op(catalog: &mut StatusCatalog, op: StatusCatalogOp) -> Result<(), StatusError> {
    match op {
        StatusCatalogOp::Add { name, color } => {
            let name = normalize_name(&name)?;
            let color = require_color(&color)?;
            ensure_unique_name(&catalog.statuses, &name, None)?;
            if catalog.statuses.len() >= ACTIVE_LIMIT {
                return Err(StatusError::Capacity);
            }
            catalog.statuses.push(StatusDef {
                id: fresh_id(catalog),
                name,
                color,
            });
        }
        StatusCatalogOp::Rename { id, name } => {
            let name = normalize_name(&name)?;
            ensure_unique_name(&catalog.statuses, &name, Some(&id))?;
            let status = active_mut(catalog, &id)?;
            status.name = name;
        }
        StatusCatalogOp::Recolor { id, color } => {
            let color = require_color(&color)?;
            let status = active_mut(catalog, &id)?;
            status.color = color;
        }
        StatusCatalogOp::Reorder { ids } => {
            if ids.len() != catalog.statuses.len() || !exact_permutation(&catalog.statuses, &ids) {
                return Err(StatusError::InvalidReorder);
            }
            let mut next = Vec::with_capacity(ids.len());
            for id in ids {
                let status = catalog
                    .statuses
                    .iter()
                    .find(|status| status.id == id)
                    .cloned()
                    .ok_or(StatusError::UnknownStatus(id))?;
                next.push(status);
            }
            catalog.statuses = next;
        }
        StatusCatalogOp::Remove { id } => {
            let position = catalog
                .statuses
                .iter()
                .position(|status| status.id == id)
                .ok_or_else(|| StatusError::UnknownStatus(id.clone()))?;
            let status = catalog.statuses.remove(position);
            catalog.removed.retain(|existing| existing.id != status.id);
            catalog.removed.push(status);
            if catalog.removed.len() > REMOVED_LIMIT {
                let overflow = catalog.removed.len() - REMOVED_LIMIT;
                catalog.removed.drain(0..overflow);
            }
        }
        StatusCatalogOp::Restore { id } => {
            if catalog.has_active(&id) {
                return Err(StatusError::NotRemoved(id));
            }
            let position = catalog
                .removed
                .iter()
                .position(|status| status.id == id)
                .ok_or_else(|| StatusError::NotRemoved(id.clone()))?;
            if catalog.statuses.len() >= ACTIVE_LIMIT {
                return Err(StatusError::Capacity);
            }
            let mut status = catalog.removed.remove(position);
            status.color = fallback_color(&status.color);
            ensure_unique_name(&catalog.statuses, &status.name, None)?;
            catalog.statuses.push(status);
        }
    }
    Ok(())
}

fn active_mut<'a>(
    catalog: &'a mut StatusCatalog,
    id: &str,
) -> Result<&'a mut StatusDef, StatusError> {
    catalog
        .statuses
        .iter_mut()
        .find(|status| status.id == id)
        .ok_or_else(|| StatusError::UnknownStatus(id.to_owned()))
}

fn exact_permutation(statuses: &[StatusDef], ids: &[String]) -> bool {
    let current: BTreeSet<&str> = statuses.iter().map(|status| status.id.as_str()).collect();
    let next: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    current.len() == statuses.len() && next.len() == ids.len() && current == next
}

fn normalize_name(name: &str) -> Result<String, StatusError> {
    let trimmed = name.trim();
    let len = trimmed.chars().count();
    if (1..=24).contains(&len) {
        Ok(trimmed.to_owned())
    } else {
        Err(StatusError::InvalidName)
    }
}

fn ensure_unique_name(
    statuses: &[StatusDef],
    name: &str,
    except_id: Option<&str>,
) -> Result<(), StatusError> {
    let key = name.to_lowercase();
    let taken = statuses
        .iter()
        .any(|status| except_id != Some(status.id.as_str()) && status.name.to_lowercase() == key);
    if taken {
        Err(StatusError::DuplicateName)
    } else {
        Ok(())
    }
}

fn require_color(color: &str) -> Result<String, StatusError> {
    let trimmed = color.trim();
    if STATUS_COLORS.contains(&trimmed) {
        Ok(trimmed.to_owned())
    } else {
        Err(StatusError::InvalidColor(color.to_owned()))
    }
}

fn fallback_color(color: &str) -> String {
    let trimmed = color.trim();
    if STATUS_COLORS.contains(&trimmed) {
        trimmed.to_owned()
    } else {
        "stone".to_owned()
    }
}

fn fresh_id(catalog: &StatusCatalog) -> String {
    let used: BTreeSet<&str> = catalog
        .statuses
        .iter()
        .chain(catalog.removed.iter())
        .map(|status| status.id.as_str())
        .collect();
    loop {
        let short = Uuid::new_v4().simple().to_string();
        let id = format!("status-{}", &short[..8]);
        if !used.contains(id.as_str()) {
            return id;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let path = std::env::temp_dir().join(format!("vellote-statuses-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("scratch");
        path
    }

    #[test]
    fn absent_file_returns_defaults_without_writing() {
        let dir = scratch();
        let store = StatusStore::open(&dir).expect("open");
        let catalog = store.get().expect("get");
        assert_eq!(catalog.revision, 0);
        assert_eq!(catalog.schema_version, 1);
        assert_eq!(catalog.statuses.len(), 3);
        assert_eq!(catalog.statuses[0].id, "status-todo");
        assert_eq!(catalog.statuses[0].name, "대기");
        assert_eq!(catalog.statuses[0].color, "stone");
        assert_eq!(catalog.statuses[1].name, "진행중");
        assert_eq!(catalog.statuses[2].name, "완료");
        assert!(store.has_active("status-doing").expect("active"));
        assert_eq!(
            store
                .resolve_status_id(Some("status-done"))
                .expect("resolve"),
            Some("status-done".to_owned())
        );
        assert_eq!(catalog.status_name("status-todo"), Some("대기"));
        assert!(!dir.join("statuses.json").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn crud_remove_restore_and_cas() {
        let dir = scratch();
        let store = StatusStore::open(&dir).expect("open");
        let added = store
            .apply(
                0,
                StatusCatalogOp::Add {
                    name: "  검토  ".to_owned(),
                    color: "warm".to_owned(),
                },
            )
            .expect("add");
        assert_eq!(added.revision, 1);
        assert_eq!(added.statuses.len(), 4);
        let id = added.statuses[3].id.clone();
        assert!(id.starts_with("status-"));
        assert_eq!(added.statuses[3].name, "검토");
        let renamed = store
            .apply(
                1,
                StatusCatalogOp::Rename {
                    id: id.clone(),
                    name: "Review".to_owned(),
                },
            )
            .expect("rename");
        assert_eq!(renamed.status_name(&id), Some("Review"));
        let recolored = store
            .apply(
                2,
                StatusCatalogOp::Recolor {
                    id: id.clone(),
                    color: "rose".to_owned(),
                },
            )
            .expect("recolor");
        assert_eq!(recolored.statuses[3].color, "rose");
        let ids = vec![
            id.clone(),
            "status-todo".to_owned(),
            "status-doing".to_owned(),
            "status-done".to_owned(),
        ];
        let reordered = store
            .apply(3, StatusCatalogOp::Reorder { ids: ids.clone() })
            .expect("reorder");
        assert_eq!(
            reordered
                .statuses
                .iter()
                .map(|status| status.id.as_str())
                .collect::<Vec<_>>(),
            vec![id.as_str(), "status-todo", "status-doing", "status-done"]
        );
        let conflict = store
            .apply(1, StatusCatalogOp::Remove { id: id.clone() })
            .expect_err("cas");
        assert!(matches!(
            conflict,
            StatusError::RevisionConflict {
                expected: 1,
                actual: 4
            }
        ));
        let removed = store
            .apply(4, StatusCatalogOp::Remove { id: id.clone() })
            .expect("remove");
        assert!(!removed.has_active(&id));
        assert_eq!(removed.removed.last().expect("removed").id, id);
        let restored = store
            .apply(5, StatusCatalogOp::Restore { id: id.clone() })
            .expect("restore");
        assert!(restored.has_active(&id));
        assert!(restored.removed.iter().all(|status| status.id != id));
        assert_eq!(restored.statuses.last().expect("back").name, "Review");
        let duplicate = store
            .apply(
                6,
                StatusCatalogOp::Add {
                    name: "review".to_owned(),
                    color: "paper".to_owned(),
                },
            )
            .expect_err("case");
        assert!(matches!(duplicate, StatusError::DuplicateName));
        let bad_color = store
            .apply(
                6,
                StatusCatalogOp::Recolor {
                    id: "status-todo".to_owned(),
                    color: "blue".to_owned(),
                },
            )
            .expect_err("color");
        assert!(matches!(bad_color, StatusError::InvalidColor(_)));
        let long_name = "가".repeat(25);
        let bad_name = store
            .apply(
                6,
                StatusCatalogOp::Rename {
                    id: "status-todo".to_owned(),
                    name: long_name,
                },
            )
            .expect_err("name");
        assert!(matches!(bad_name, StatusError::InvalidName));
        assert_eq!(store.get().expect("stable").revision, 6);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unknown_color_on_read_falls_back_to_stone() {
        let dir = scratch();
        let path = dir.join("statuses.json");
        fs::write(
            &path,
            r#"{"schema_version":1,"revision":3,"statuses":[{"id":"status-todo","name":"대기","color":"nope"}],"removed":[]}"#,
        )
        .expect("write");
        let catalog = StatusStore::open(&dir).expect("open").get().expect("get");
        assert_eq!(catalog.statuses[0].color, "stone");
        assert_eq!(catalog.revision, 3);
        let _ = fs::remove_dir_all(dir);
    }
}
