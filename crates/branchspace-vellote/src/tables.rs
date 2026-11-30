//! Typed tables and a kanban lens.
//!
//! Row revisions are independent. Updating one row never conflicts with another row's
//! compare-and-swap. There is no People column.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::money::{parse_krw_strict, KrwParseError};

pub const KANBAN_UNASSIGNED: &str = "(unassigned)";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ColumnType {
    Text,
    Number,
    Krw,
    Date,
    Select,
    Email,
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableColumn {
    pub id: String,
    pub title: String,
    pub column_type: ColumnType,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableSchema {
    pub id: String,
    pub title: String,
    pub columns: Vec<TableColumn>,
    pub revision: u64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value")]
pub enum CellValue {
    Text(String),
    Number(i64),
    Krw(i64),
    Date(String),
    Select(String),
    Email(String),
    Link(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableRow {
    pub id: String,
    pub cells: BTreeMap<String, CellValue>,
    pub revision: u64,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KanbanGroup {
    pub key: String,
    pub rows: Vec<TableRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KanbanProjection {
    pub table_id: String,
    pub select_column_id: String,
    pub groups: Vec<KanbanGroup>,
}

#[derive(Debug, Error)]
pub enum CellError {
    #[error(transparent)]
    Krw(#[from] KrwParseError),
    #[error("decimal is not allowed")]
    DecimalNotAllowed,
    #[error("shorthand is not allowed")]
    ShorthandNotAllowed { suggested_krw: i64 },
    #[error("invalid email")]
    InvalidEmail,
    #[error("invalid date")]
    InvalidDate,
    #[error("invalid select value")]
    InvalidSelect,
    #[error("invalid link")]
    InvalidLink,
    #[error("invalid number")]
    InvalidNumber,
    #[error("column type mismatch for {column_id}")]
    TypeMismatch { column_id: String },
}

#[derive(Debug, Error)]
pub enum TableError {
    #[error("table not found: {0}")]
    NotFound(String),
    #[error("row not found: {row_id}")]
    RowNotFound { row_id: String },
    #[error("revision conflict for {row_id}: expected {expected}, actual {actual}")]
    RevisionConflict {
        row_id: String,
        expected: u64,
        actual: u64,
    },
    #[error("invalid id")]
    InvalidId,
    #[error("invalid column {0}")]
    InvalidColumn(String),
    #[error("column {column_id} is not a select column")]
    NotSelectColumn { column_id: String },
    #[error(transparent)]
    Cell(#[from] CellError),
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("revision overflow")]
    Overflow,
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub struct TableStore {
    root: PathBuf,
    gate: Mutex<()>,
}

impl TableStore {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, TableError> {
        let root = data_dir.as_ref().join("tables");
        fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            gate: Mutex::new(()),
        })
    }

    pub fn create_table(
        &self,
        title: &str,
        columns: Vec<TableColumn>,
    ) -> Result<TableSchema, TableError> {
        let _guard = self.lock()?;
        validate_columns(&columns)?;
        let now = now_rfc3339();
        let schema = TableSchema {
            id: Uuid::new_v4().to_string(),
            title: title.trim().to_owned(),
            columns,
            revision: 1,
            created_at: now.clone(),
            updated_at: now,
        };
        fs::create_dir_all(self.table_dir(&schema.id)?)?;
        write_json(&self.schema_path(&schema.id)?, &schema)?;
        atomic_write(&self.rows_path(&schema.id)?, b"")?;
        Ok(schema)
    }

    pub fn get_schema(&self, table_id: &str) -> Result<TableSchema, TableError> {
        let _guard = self.lock()?;
        self.read_schema(table_id)
    }

    pub fn add_column(
        &self,
        table_id: &str,
        column: TableColumn,
    ) -> Result<TableSchema, TableError> {
        let _guard = self.lock()?;
        let mut schema = self.read_schema(table_id)?;
        schema.columns.push(column);
        validate_columns(&schema.columns)?;
        schema.revision = schema.revision.checked_add(1).ok_or(TableError::Overflow)?;
        schema.updated_at = now_rfc3339();
        write_json(&self.schema_path(table_id)?, &schema)?;
        Ok(schema)
    }

    pub fn delete_row(
        &self,
        table_id: &str,
        row_id: &str,
        expected_revision: u64,
    ) -> Result<(), TableError> {
        let _guard = self.lock()?;
        self.read_schema(table_id)?;
        let mut rows = self.read_rows(table_id)?;
        let index = rows
            .iter()
            .position(|row| row.id == row_id)
            .ok_or_else(|| TableError::RowNotFound {
                row_id: row_id.to_owned(),
            })?;
        if rows[index].revision != expected_revision {
            return Err(TableError::RevisionConflict {
                row_id: row_id.to_owned(),
                expected: expected_revision,
                actual: rows[index].revision,
            });
        }
        rows.remove(index);
        self.write_rows(table_id, &rows)
    }

    pub fn insert_row(
        &self,
        table_id: &str,
        cells: BTreeMap<String, CellValue>,
        provenance: Option<String>,
    ) -> Result<TableRow, TableError> {
        let _guard = self.lock()?;
        let schema = self.read_schema(table_id)?;
        validate_cells(&schema, &cells)?;
        let mut rows = self.read_rows(table_id)?;
        let row = TableRow {
            id: Uuid::new_v4().to_string(),
            cells,
            revision: 1,
            updated_at: now_rfc3339(),
            provenance,
        };
        rows.push(row.clone());
        self.write_rows(table_id, &rows)?;
        Ok(row)
    }

    pub fn update_row(
        &self,
        table_id: &str,
        row_id: &str,
        expected_revision: u64,
        cells: BTreeMap<String, CellValue>,
    ) -> Result<TableRow, TableError> {
        let _guard = self.lock()?;
        let schema = self.read_schema(table_id)?;
        validate_cells(&schema, &cells)?;
        let mut rows = self.read_rows(table_id)?;
        let row = rows
            .iter_mut()
            .find(|row| row.id == row_id)
            .ok_or_else(|| TableError::RowNotFound {
                row_id: row_id.to_owned(),
            })?;
        if row.revision != expected_revision {
            return Err(TableError::RevisionConflict {
                row_id: row_id.to_owned(),
                expected: expected_revision,
                actual: row.revision,
            });
        }
        row.revision = row.revision.checked_add(1).ok_or(TableError::Overflow)?;
        row.cells = cells;
        row.updated_at = now_rfc3339();
        let updated = row.clone();
        self.write_rows(table_id, &rows)?;
        Ok(updated)
    }

    pub fn list_rows(&self, table_id: &str) -> Result<Vec<TableRow>, TableError> {
        let _guard = self.lock()?;
        let _schema = self.read_schema(table_id)?;
        self.read_rows(table_id)
    }

    pub fn kanban_group_by(
        &self,
        table_id: &str,
        select_column_id: &str,
    ) -> Result<KanbanProjection, TableError> {
        let _guard = self.lock()?;
        let schema = self.read_schema(table_id)?;
        let column = schema
            .columns
            .iter()
            .find(|column| column.id == select_column_id)
            .ok_or_else(|| TableError::InvalidColumn(select_column_id.to_owned()))?;
        if column.column_type != ColumnType::Select {
            return Err(TableError::NotSelectColumn {
                column_id: select_column_id.to_owned(),
            });
        }
        let rows = self.read_rows(table_id)?;
        let mut groups = Vec::new();
        for option in &column.options {
            let mut matched: Vec<TableRow> = rows
                .iter()
                .filter(|row| select_key(row, select_column_id).as_deref() == Some(option.as_str()))
                .cloned()
                .collect();
            matched.sort_by(|left, right| left.id.cmp(&right.id));
            groups.push(KanbanGroup {
                key: option.clone(),
                rows: matched,
            });
        }
        let mut unassigned: Vec<TableRow> = rows
            .iter()
            .filter(|row| {
                select_key(row, select_column_id)
                    .map(|value| !column.options.iter().any(|option| option == &value))
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        if !unassigned.is_empty() {
            unassigned.sort_by(|left, right| left.id.cmp(&right.id));
            groups.push(KanbanGroup {
                key: KANBAN_UNASSIGNED.to_owned(),
                rows: unassigned,
            });
        }
        Ok(KanbanProjection {
            table_id: table_id.to_owned(),
            select_column_id: select_column_id.to_owned(),
            groups,
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, ()>, TableError> {
        self.gate.lock().map_err(|_| TableError::LockPoisoned)
    }

    fn read_schema(&self, table_id: &str) -> Result<TableSchema, TableError> {
        validate_storage_id(table_id)?;
        let path = self.schema_path(table_id)?;
        if !path.exists() {
            return Err(TableError::NotFound(table_id.to_owned()));
        }
        let bytes = fs::read(path)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    fn read_rows(&self, table_id: &str) -> Result<Vec<TableRow>, TableError> {
        let path = self.rows_path(table_id)?;
        if !path.exists() {
            return Ok(Vec::new());
        }
        let text = fs::read_to_string(path)?;
        let mut rows = Vec::new();
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            rows.push(serde_json::from_str(line)?);
        }
        Ok(rows)
    }

    fn write_rows(&self, table_id: &str, rows: &[TableRow]) -> Result<(), TableError> {
        let mut body = String::new();
        for row in rows {
            body.push_str(&serde_json::to_string(row)?);
            body.push('\n');
        }
        atomic_write(&self.rows_path(table_id)?, body.as_bytes())?;
        Ok(())
    }

    fn table_dir(&self, table_id: &str) -> Result<PathBuf, TableError> {
        validate_storage_id(table_id)?;
        Ok(self.root.join(table_id))
    }

    fn schema_path(&self, table_id: &str) -> Result<PathBuf, TableError> {
        Ok(self.table_dir(table_id)?.join("schema.json"))
    }

    fn rows_path(&self, table_id: &str) -> Result<PathBuf, TableError> {
        Ok(self.table_dir(table_id)?.join("rows.jsonl"))
    }
}

pub fn parse_cell_raw(column: &TableColumn, raw: &str) -> Result<CellValue, CellError> {
    match column.column_type {
        ColumnType::Text => Ok(CellValue::Text(raw.to_owned())),
        ColumnType::Number => parse_number(raw),
        ColumnType::Krw => Ok(CellValue::Krw(parse_krw_strict(raw)?)),
        ColumnType::Date => {
            if chrono::NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").is_err() {
                return Err(CellError::InvalidDate);
            }
            Ok(CellValue::Date(raw.trim().to_owned()))
        }
        ColumnType::Select => {
            if !column.options.iter().any(|option| option == raw) {
                return Err(CellError::InvalidSelect);
            }
            Ok(CellValue::Select(raw.to_owned()))
        }
        ColumnType::Email => {
            if !valid_email(raw) {
                return Err(CellError::InvalidEmail);
            }
            Ok(CellValue::Email(raw.to_owned()))
        }
        ColumnType::Link => {
            if raw.chars().any(char::is_whitespace) || !raw.contains("://") {
                return Err(CellError::InvalidLink);
            }
            Ok(CellValue::Link(raw.to_owned()))
        }
    }
}

fn parse_number(raw: &str) -> Result<CellValue, CellError> {
    let trimmed = raw.trim();
    if trimmed.contains('.') || trimmed.contains('e') || trimmed.contains('E') {
        return Err(CellError::DecimalNotAllowed);
    }
    if trimmed.contains('만') || trimmed.contains('억') {
        return Err(CellError::ShorthandNotAllowed { suggested_krw: 0 });
    }
    let digits: String = trimmed.chars().filter(|ch| *ch != ',').collect();
    let value = digits
        .parse::<i64>()
        .map_err(|_| CellError::InvalidNumber)?;
    Ok(CellValue::Number(value))
}

fn validate_columns(columns: &[TableColumn]) -> Result<(), TableError> {
    let mut seen = BTreeMap::<&str, ()>::new();
    for column in columns {
        validate_storage_id(&column.id)?;
        if column.title.trim().is_empty() || seen.insert(column.id.as_str(), ()).is_some() {
            return Err(TableError::InvalidColumn(column.id.clone()));
        }
        if column.column_type == ColumnType::Select && column.options.is_empty() {
            return Err(TableError::InvalidColumn(column.id.clone()));
        }
    }
    Ok(())
}

fn validate_cells(
    schema: &TableSchema,
    cells: &BTreeMap<String, CellValue>,
) -> Result<(), TableError> {
    for (column_id, value) in cells {
        let column = schema
            .columns
            .iter()
            .find(|column| column.id == *column_id)
            .ok_or_else(|| TableError::InvalidColumn(column_id.clone()))?;
        if !cell_matches(column, value) {
            return Err(CellError::TypeMismatch {
                column_id: column_id.clone(),
            }
            .into());
        }
        if let (ColumnType::Select, CellValue::Select(selected)) = (column.column_type, value) {
            if !column.options.iter().any(|option| option == selected) {
                return Err(CellError::InvalidSelect.into());
            }
        }
    }
    Ok(())
}

fn cell_matches(column: &TableColumn, value: &CellValue) -> bool {
    matches!(
        (column.column_type, value),
        (ColumnType::Text, CellValue::Text(_))
            | (ColumnType::Number, CellValue::Number(_))
            | (ColumnType::Krw, CellValue::Krw(_))
            | (ColumnType::Date, CellValue::Date(_))
            | (ColumnType::Select, CellValue::Select(_))
            | (ColumnType::Email, CellValue::Email(_))
            | (ColumnType::Link, CellValue::Link(_))
    )
}

fn select_key(row: &TableRow, column_id: &str) -> Option<String> {
    match row.cells.get(column_id) {
        Some(CellValue::Select(value)) => Some(value.clone()),
        _ => None,
    }
}

fn valid_email(raw: &str) -> bool {
    if raw.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = raw.split('@');
    let Some(local) = parts.next() else {
        return false;
    };
    let Some(domain) = parts.next() else {
        return false;
    };
    if parts.next().is_some() || local.is_empty() || domain.is_empty() {
        return false;
    }
    domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

fn validate_storage_id(id: &str) -> Result<(), TableError> {
    if id.is_empty()
        || id.len() > 80
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(TableError::InvalidId);
    }
    Ok(())
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no file name"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let tmp = parent.join(format!(
        ".{}.{}.{nanos}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let write_result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), TableError> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let path = std::env::temp_dir().join(format!("vellote-tables-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("scratch");
        path
    }

    fn column(id: &str, title: &str, column_type: ColumnType, options: &[&str]) -> TableColumn {
        TableColumn {
            id: id.to_owned(),
            title: title.to_owned(),
            column_type,
            options: options.iter().map(|option| (*option).to_owned()).collect(),
        }
    }

    #[test]
    fn people_column_is_not_a_type() {
        let error = serde_json::from_str::<ColumnType>("\"People\"").expect_err("people");
        assert!(!error.to_string().is_empty());
    }

    #[test]
    fn krw_cells_reject_decimal_and_shorthand() {
        let column = column("amount", "Amount", ColumnType::Krw, &[]);
        assert!(matches!(
            parse_cell_raw(&column, "1.25").expect_err("decimal"),
            CellError::Krw(KrwParseError::DecimalNotAllowed)
        ));
        assert!(matches!(
            parse_cell_raw(&column, "5,895만").expect_err("shorthand"),
            CellError::Krw(KrwParseError::ShorthandNotAllowed {
                suggested_krw: 58_950_000
            })
        ));
        assert_eq!(
            parse_cell_raw(&column, "1,234,567").expect("won"),
            CellValue::Krw(1_234_567)
        );
    }

    #[test]
    fn per_row_cas_does_not_conflict_across_rows() {
        let dir = scratch();
        let store = TableStore::open(&dir).expect("open");
        let schema = store
            .create_table(
                "Jobs",
                vec![
                    column("name", "Name", ColumnType::Text, &[]),
                    column(
                        "stage",
                        "Stage",
                        ColumnType::Select,
                        &["Todo", "Doing", "Done"],
                    ),
                    column("amount", "Amount", ColumnType::Krw, &[]),
                ],
            )
            .expect("table");
        let schema_revision = schema.revision;
        let mut left_cells = BTreeMap::new();
        left_cells.insert("name".to_owned(), CellValue::Text("A".to_owned()));
        left_cells.insert("stage".to_owned(), CellValue::Select("Todo".to_owned()));
        let mut right_cells = BTreeMap::new();
        right_cells.insert("name".to_owned(), CellValue::Text("B".to_owned()));
        right_cells.insert("stage".to_owned(), CellValue::Select("Doing".to_owned()));
        let left = store
            .insert_row(&schema.id, left_cells, Some("note:1".to_owned()))
            .expect("left");
        let right = store
            .insert_row(&schema.id, right_cells, None)
            .expect("right");
        let mut left_next = BTreeMap::new();
        left_next.insert("name".to_owned(), CellValue::Text("A2".to_owned()));
        left_next.insert("stage".to_owned(), CellValue::Select("Done".to_owned()));
        let updated = store
            .update_row(&schema.id, &left.id, 1, left_next)
            .expect("update left");
        assert_eq!(updated.revision, 2);
        let right_again = store
            .update_row(&schema.id, &right.id, 1, {
                let mut cells = BTreeMap::new();
                cells.insert("name".to_owned(), CellValue::Text("B2".to_owned()));
                cells.insert("stage".to_owned(), CellValue::Select("Todo".to_owned()));
                cells
            })
            .expect("row b still at revision 1");
        assert_eq!(right_again.revision, 2);
        let conflict = store
            .update_row(&schema.id, &left.id, 1, BTreeMap::new())
            .expect_err("stale left");
        assert!(matches!(
            conflict,
            TableError::RevisionConflict {
                expected: 1,
                actual: 2,
                ..
            }
        ));
        assert_eq!(
            store.get_schema(&schema.id).expect("schema").revision,
            schema_revision
        );
        let board = store.kanban_group_by(&schema.id, "stage").expect("kanban");
        let done = board
            .groups
            .iter()
            .find(|group| group.key == "Done")
            .expect("done");
        assert_eq!(done.rows.len(), 1);
        assert_eq!(done.rows[0].id, left.id);
        let todo = board
            .groups
            .iter()
            .find(|group| group.key == "Todo")
            .expect("todo");
        assert_eq!(todo.rows[0].id, right.id);
        let _ = fs::remove_dir_all(dir);
    }
}
