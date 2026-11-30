//! Thin IPC adapters; persistence and domain rules stay in their owning crates.
#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use branchspace_core::error::{CoreError, CoreErrorPayload};
use branchspace_core::models::NodeData;
use branchspace_vellote as vellote;
use serde::Serialize;
use tauri::State;

use crate::state::AppState;

// Store instances have instance-local locks. Serialize opens and complete operations
// across IPC calls, including schema/row snapshots and directory enumeration.
static STORE_GATE: Mutex<()> = Mutex::new(());

fn error(code: &str, message: impl ToString) -> CoreErrorPayload {
    CoreErrorPayload {
        code: code.to_owned(),
        message: message.to_string(),
    }
}

fn page_error(value: vellote::PageError) -> CoreErrorPayload {
    use vellote::PageError;
    let code = match &value {
        PageError::RevisionConflict { .. } => "revisionConflict",
        PageError::IdempotencyConflict { .. } => "idempotencyConflict",
        PageError::NotFound(_) | PageError::RevisionNotFound { .. } => "notFound",
        PageError::InvalidId => "invalidId",
        PageError::Io(_) => "ioError",
        PageError::Json(_) => "serializationError",
        _ => "pageError",
    };
    error(code, value)
}

fn table_error(value: vellote::TableError) -> CoreErrorPayload {
    use vellote::TableError;
    let code = match &value {
        TableError::RevisionConflict { .. } => "revisionConflict",
        TableError::NotFound(_) | TableError::RowNotFound { .. } => "notFound",
        TableError::InvalidId => "invalidId",
        TableError::Io(_) => "ioError",
        TableError::Json(_) => "serializationError",
        _ => "tableError",
    };
    error(code, value)
}

fn pages<T>(
    root: &Path,
    action: impl FnOnce(&vellote::PageService) -> Result<T, vellote::PageError>,
) -> Result<T, CoreErrorPayload> {
    let _gate = STORE_GATE
        .lock()
        .map_err(|_| CoreError::IoError.payload())?;
    let service = vellote::PageService::open(root.join("vellote")).map_err(page_error)?;
    action(&service).map_err(page_error)
}

fn tables<T>(
    root: &Path,
    action: impl FnOnce(&vellote::TableStore) -> Result<T, vellote::TableError>,
) -> Result<T, CoreErrorPayload> {
    let _gate = STORE_GATE
        .lock()
        .map_err(|_| CoreError::IoError.payload())?;
    let store = vellote::TableStore::open(root.join("vellote")).map_err(table_error)?;
    action(&store).map_err(table_error)
}

#[tauri::command]
pub(crate) fn vellote_page_list(
    state: State<'_, AppState>,
) -> Result<Vec<vellote::PageSummary>, CoreErrorPayload> {
    pages(state.storage.data_root(), |store| store.list_pages())
}

#[tauri::command]
pub(crate) fn vellote_page_get(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<vellote::PageView, CoreErrorPayload> {
    pages(state.storage.data_root(), |store| store.get_page(&page_id))
}

#[tauri::command]
pub(crate) fn vellote_page_create(
    state: State<'_, AppState>,
    title: String,
    markdown: String,
    operation_id: String,
) -> Result<vellote::PageRef, CoreErrorPayload> {
    pages(state.storage.data_root(), |store| {
        store.create_page(&title, &markdown, &operation_id)
    })
}

#[tauri::command]
pub(crate) fn vellote_page_mutate(
    state: State<'_, AppState>,
    request: vellote::PageMutationRequest,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    pages(state.storage.data_root(), |store| store.mutate(&request))
}

#[tauri::command]
pub(crate) fn vellote_page_restore(
    state: State<'_, AppState>,
    page_id: String,
    target_revision: u64,
    expected_revision: u64,
    operation_id: String,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    pages(state.storage.data_root(), |store| {
        store.restore_revision(&page_id, target_revision, expected_revision, &operation_id)
    })
}

#[tauri::command]
pub(crate) async fn vellote_page_promote_note(
    state: State<'_, AppState>,
    board_id: String,
    node_id: String,
    operation_id: String,
) -> Result<vellote::PageRef, CoreErrorPayload> {
    let board = state
        .storage
        .load_board(&board_id)
        .await
        .map_err(|e| e.payload())?;
    let node = board
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or_else(|| error("notFound", "note not found"))?;
    let NodeData::Note(note) = &node.data else {
        return Err(error("invalidNodeType", "only notes can be promoted"));
    };
    let title = note
        .markdown
        .lines()
        .next()
        .unwrap_or_default()
        .trim_start_matches('#')
        .trim();
    pages(state.storage.data_root(), |store| {
        store.promote_from_note(&board_id, &node_id, title, &note.markdown, &operation_id)
    })
}

fn list_tables(root: &Path) -> Result<Vec<vellote::TableSchema>, CoreErrorPayload> {
    tables(root, |store| {
        let mut schemas = Vec::new();
        for entry in std::fs::read_dir(root.join("vellote/tables"))? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let id = entry
                .file_name()
                .into_string()
                .map_err(|_| vellote::TableError::InvalidId)?;
            schemas.push(store.get_schema(&id)?);
        }
        schemas.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(schemas)
    })
}

#[tauri::command]
pub(crate) fn vellote_table_list(
    state: State<'_, AppState>,
) -> Result<Vec<vellote::TableSchema>, CoreErrorPayload> {
    list_tables(state.storage.data_root())
}

#[derive(Serialize)]
pub(crate) struct TableView {
    schema: vellote::TableSchema,
    rows: Vec<vellote::TableRow>,
}

#[tauri::command]
pub(crate) fn vellote_table_get(
    state: State<'_, AppState>,
    table_id: String,
) -> Result<TableView, CoreErrorPayload> {
    tables(state.storage.data_root(), |store| {
        Ok(TableView {
            schema: store.get_schema(&table_id)?,
            rows: store.list_rows(&table_id)?,
        })
    })
}

#[tauri::command]
pub(crate) fn vellote_table_create(
    state: State<'_, AppState>,
    title: String,
    columns: Vec<vellote::TableColumn>,
) -> Result<vellote::TableSchema, CoreErrorPayload> {
    tables(state.storage.data_root(), |store| {
        store.create_table(&title, columns)
    })
}

#[tauri::command]
pub(crate) fn vellote_table_add_column(
    state: State<'_, AppState>,
    table_id: String,
    column: vellote::TableColumn,
) -> Result<vellote::TableSchema, CoreErrorPayload> {
    tables(state.storage.data_root(), |store| {
        store.add_column(&table_id, column)
    })
}

#[tauri::command]
pub(crate) fn vellote_table_delete_row(
    state: State<'_, AppState>,
    table_id: String,
    row_id: String,
    expected_revision: u64,
) -> Result<(), CoreErrorPayload> {
    tables(state.storage.data_root(), |store| {
        store.delete_row(&table_id, &row_id, expected_revision)
    })
}

#[tauri::command]
pub(crate) fn vellote_table_upsert_row(
    state: State<'_, AppState>,
    table_id: String,
    row_id: Option<String>,
    expected_revision: Option<u64>,
    cells: BTreeMap<String, vellote::CellValue>,
    provenance: Option<String>,
) -> Result<vellote::TableRow, CoreErrorPayload> {
    match (row_id, expected_revision) {
        (Some(id), Some(revision)) if provenance.is_none() => tables(state.storage.data_root(), |store| store.update_row(&table_id, &id, revision, cells)),
        (None, None) => tables(state.storage.data_root(), |store| store.insert_row(&table_id, cells, provenance)),
        _ => Err(error("invalidRequest", "updates require rowId and expectedRevision and preserve provenance; inserts accept neither")),
    }
}

#[tauri::command]
pub(crate) fn vellote_table_kanban(
    state: State<'_, AppState>,
    table_id: String,
    select_column_id: String,
) -> Result<vellote::KanbanProjection, CoreErrorPayload> {
    tables(state.storage.data_root(), |store| {
        store.kanban_group_by(&table_id, &select_column_id)
    })
}

#[tauri::command]
pub(crate) fn vellote_backlinks_compute(
    sources: Vec<vellote::LinkSource>,
) -> Result<vellote::LinkIndex, CoreErrorPayload> {
    Ok(vellote::derive_links(&sources))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestRoot(std::path::PathBuf);
    impl TestRoot {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("branchspace-module-{}", uuid::Uuid::new_v4())))
        }
    }
    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn page_adapter_reopens_preserves_replay_and_serializes_revision_races() {
        let root = TestRoot::new();
        let page = pages(&root.0, |s| s.create_page("한국어", "원문", "create")).unwrap();
        let replay = pages(&root.0, |s| s.create_page("한국어", "원문", "create")).unwrap();
        assert_eq!(page, replay);
        assert!(root.0.join("vellote/pages").is_dir());
        assert!(!root.0.join("vellote/pages/pages").exists());
        let results = std::thread::scope(|scope| {
            let handles = (0..2)
                .map(|i| {
                    let root = &root.0;
                    let id = page.page_id.clone();
                    scope.spawn(move || {
                        pages(root, |s| {
                            s.mutate(&vellote::PageMutationRequest {
                                page_id: id,
                                expected_revision: 1,
                                operation_id: format!("edit-{i}"),
                                title: None,
                                markdown: format!("변경 {i}"),
                                author: None,
                                tags: None,
                            })
                        })
                    })
                })
                .collect::<Vec<_>>();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter_map(|r| r.as_ref().err())
                .next()
                .unwrap()
                .code,
            "revisionConflict"
        );
        let restored = pages(&root.0, |s| {
            s.restore_revision(&page.page_id, 1, 2, "restore")
        })
        .unwrap();
        assert_eq!(restored.revision, 3);
    }

    #[test]
    fn table_listing_reopens_schema_and_does_not_double_nest() {
        let root = TestRoot::new();
        assert!(list_tables(&root.0).unwrap().is_empty());
        let schema = tables(&root.0, |s| {
            s.create_table(
                "표",
                vec![vellote::TableColumn {
                    id: "name".into(),
                    title: "이름".into(),
                    column_type: vellote::ColumnType::Text,
                    options: vec![],
                }],
            )
        })
        .unwrap();
        assert_eq!(list_tables(&root.0).unwrap(), vec![schema]);
        assert!(!root.0.join("vellote/tables/tables").exists());
    }
}
