//! Thin IPC adapters; persistence and domain rules stay in their owning crates.
#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use branchspace_core::error::{CoreError, CoreErrorPayload};
use branchspace_core::models::NodeData;
use branchspace_vellote as vellote;
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

// Store instances have instance-local locks. Serialize opens and complete operations
// across IPC calls, including schema/row snapshots and directory enumeration.
pub(crate) static STORE_GATE: Mutex<()> = Mutex::new(());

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
        PageError::TaskAnchorMismatch { .. } => "taskAnchorMismatch",
        PageError::InvalidTaskBatch(_) => "invalidTaskBatch",
        PageError::UnknownStatus(_) => "unknownStatus",
        PageError::InvalidTag(_) => "invalidTag",
        PageError::Io(_) => "ioError",
        PageError::Json(_) => "serializationError",
        _ => "pageError",
    };
    error(code, value)
}

fn status_error(value: vellote::StatusError) -> CoreErrorPayload {
    use vellote::StatusError;
    let code = match &value {
        StatusError::RevisionConflict { .. } => "revisionConflict",
        StatusError::UnknownStatus(_) => "unknownStatus",
        StatusError::InvalidName => "invalidName",
        StatusError::DuplicateName => "duplicateName",
        StatusError::InvalidColor(_) => "invalidColor",
        StatusError::Capacity => "limitExceeded",
        StatusError::InvalidReorder => "invalidReorder",
        StatusError::NotRemoved(_) => "notFound",
        StatusError::Io(_) => "ioError",
        StatusError::Json(_) => "serializationError",
        StatusError::Overflow | StatusError::LockPoisoned => "statusError",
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

fn statuses<T>(
    root: &Path,
    action: impl FnOnce(&vellote::StatusStore) -> Result<T, vellote::StatusError>,
) -> Result<T, CoreErrorPayload> {
    let _gate = STORE_GATE
        .lock()
        .map_err(|_| CoreError::IoError.payload())?;
    let store = vellote::StatusStore::open(root.join("vellote")).map_err(status_error)?;
    action(&store).map_err(status_error)
}

fn emit_page_changed(app: &AppHandle, receipt: &vellote::PageReceipt) {
    emit_page_identity(app, &receipt.page_id, receipt.revision);
}

fn emit_page_identity(app: &AppHandle, page_id: &str, revision: u64) {
    let _ = app.emit(
        "vellote://changed",
        json!({ "pageId": page_id, "revision": revision }),
    );
}

fn emit_catalog_changed(app: &AppHandle, catalog: &vellote::StatusCatalog) {
    let _ = app.emit(
        "vellote://catalog-changed",
        json!({ "revision": catalog.revision }),
    );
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
    app: AppHandle,
    title: String,
    markdown: String,
    operation_id: String,
) -> Result<vellote::PageRef, CoreErrorPayload> {
    let created = pages(state.storage.data_root(), |store| {
        store.create_page(&title, &markdown, &operation_id)
    })?;
    emit_page_identity(&app, &created.page_id, created.revision);
    Ok(created)
}

#[tauri::command]
pub(crate) fn vellote_page_mutate(
    state: State<'_, AppState>,
    app: AppHandle,
    request: vellote::PageMutationRequest,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    let receipt = pages(state.storage.data_root(), |store| store.mutate(&request))?;
    emit_page_changed(&app, &receipt);
    Ok(receipt)
}

#[tauri::command]
pub(crate) fn vellote_page_set_tasks(
    state: State<'_, AppState>,
    app: AppHandle,
    request: vellote::TaskSetRequest,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    let receipt = pages(state.storage.data_root(), |store| store.set_tasks(&request))?;
    emit_page_changed(&app, &receipt);
    Ok(receipt)
}

#[tauri::command]
pub(crate) fn vellote_page_patch_meta(
    state: State<'_, AppState>,
    app: AppHandle,
    request: vellote::PageMetaPatchRequest,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    let receipt = pages(state.storage.data_root(), |store| {
        store.patch_meta(&request)
    })?;
    emit_page_changed(&app, &receipt);
    Ok(receipt)
}

#[tauri::command]
pub(crate) fn vellote_status_catalog_get(
    state: State<'_, AppState>,
) -> Result<vellote::StatusCatalog, CoreErrorPayload> {
    statuses(state.storage.data_root(), |store| store.get())
}

#[tauri::command]
pub(crate) fn vellote_status_catalog_apply(
    state: State<'_, AppState>,
    app: AppHandle,
    expected_revision: u64,
    op: vellote::StatusCatalogOp,
) -> Result<vellote::StatusCatalog, CoreErrorPayload> {
    let catalog = statuses(state.storage.data_root(), |store| {
        store.apply(expected_revision, op)
    })?;
    emit_catalog_changed(&app, &catalog);
    Ok(catalog)
}

#[tauri::command]
pub(crate) async fn vellote_relevance_index(
    state: State<'_, AppState>,
) -> Result<vellote::RelevanceIndex, CoreErrorPayload> {
    let root = state.storage.data_root().to_path_buf();
    match tokio::task::spawn_blocking(move || relevance_index(root)).await {
        Ok(result) => result,
        Err(err) => Err(error("ioError", err)),
    }
}

fn relevance_index(root: PathBuf) -> Result<vellote::RelevanceIndex, CoreErrorPayload> {
    let sources = {
        let _gate = STORE_GATE
            .lock()
            .map_err(|_| CoreError::IoError.payload())?;
        let service = vellote::PageService::open(root.join("vellote")).map_err(page_error)?;
        service.list_relevance_sources().map_err(page_error)?
    };
    Ok(vellote::compute_relevance(&sources))
}

#[tauri::command]
pub(crate) fn vellote_page_restore(
    state: State<'_, AppState>,
    app: AppHandle,
    page_id: String,
    target_revision: u64,
    expected_revision: u64,
    operation_id: String,
) -> Result<vellote::PageReceipt, CoreErrorPayload> {
    let receipt = pages(state.storage.data_root(), |store| {
        store.restore_revision(&page_id, target_revision, expected_revision, &operation_id)
    })?;
    emit_page_changed(&app, &receipt);
    Ok(receipt)
}

#[tauri::command]
pub(crate) async fn vellote_page_promote_note(
    state: State<'_, AppState>,
    app: AppHandle,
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
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .trim_start_matches('#')
        .trim();
    let created = pages(state.storage.data_root(), |store| {
        store.promote_from_note(&board_id, &node_id, title, &note.markdown, &operation_id)
    })?;
    emit_page_identity(&app, &created.page_id, created.revision);
    Ok(created)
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
            if let Ok(schema) = store.get_schema(&id) {
                schemas.push(schema);
            }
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
        let mismatch = pages(&root.0, |s| {
            s.set_tasks(&vellote::TaskSetRequest {
                page_id: page.page_id.clone(),
                expected_revision: 3,
                operation_id: "bad-anchor".into(),
                changes: vec![vellote::TaskChange {
                    task_index: 9,
                    expected_text: "missing".into(),
                    checked: true,
                }],
            })
        });
        assert_eq!(mismatch.unwrap_err().code, "taskAnchorMismatch");
        let task_page = pages(&root.0, |s| {
            s.create_page("작업", "- [ ] alpha\n- [x] beta", "tasks-create")
        })
        .unwrap();
        let task_results = std::thread::scope(|scope| {
            let handles = (0..2)
                .map(|i| {
                    let root = &root.0;
                    let id = task_page.page_id.clone();
                    scope.spawn(move || {
                        pages(root, |s| {
                            s.set_tasks(&vellote::TaskSetRequest {
                                page_id: id,
                                expected_revision: 1,
                                operation_id: format!("task-{i}"),
                                changes: vec![vellote::TaskChange {
                                    task_index: 0,
                                    expected_text: "alpha".into(),
                                    checked: true,
                                }],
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
        assert_eq!(task_results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            task_results
                .iter()
                .filter_map(|r| r.as_ref().err())
                .next()
                .unwrap()
                .code,
            "revisionConflict"
        );
        let invalid_color = statuses(&root.0, |store| {
            store.apply(
                0,
                vellote::StatusCatalogOp::Add {
                    name: "bad".into(),
                    color: "nope".into(),
                },
            )
        });
        assert_eq!(invalid_color.unwrap_err().code, "invalidColor");
        let catalog_results = std::thread::scope(|scope| {
            let handles = (0..2)
                .map(|i| {
                    let root = &root.0;
                    scope.spawn(move || {
                        statuses(root, |store| {
                            store.apply(
                                0,
                                vellote::StatusCatalogOp::Add {
                                    name: format!("상태{i}"),
                                    color: "sky".into(),
                                },
                            )
                        })
                    })
                })
                .collect::<Vec<_>>();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(catalog_results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            catalog_results
                .iter()
                .filter_map(|r| r.as_ref().err())
                .next()
                .unwrap()
                .code,
            "revisionConflict"
        );
    }

    #[test]
    fn page_bodies_skip_io_without_pages_and_format_live_or_missing() {
        use branchspace_core::models::{
            BoardDocument, BoardNode, NodePosition, NodeType, PageNodeData, ViewMode, Viewport,
        };

        let root = TestRoot::new();
        let absent = root.0.join("never-touched");
        let empty = sample_board(Vec::new());
        assert!(crate::page_bridge::page_bodies(&empty, &absent).is_empty());
        assert!(!absent.exists());

        let created = pages(&root.0, |store| {
            store.create_page("라이브", "본문\n- [x] done\n- [ ] open\n", "body")
        })
        .unwrap();
        pages(&root.0, |store| {
            store.patch_meta(&vellote::PageMetaPatchRequest {
                page_id: created.page_id.clone(),
                expected_revision: 1,
                operation_id: "meta".into(),
                status: Some(vellote::StatusPatch::Set {
                    status_id: "status-doing".into(),
                }),
                tags: Some(vec!["alpha".into(), "beta".into()]),
            })
        })
        .unwrap();
        let board = sample_board(vec![
            page_node("live", &created.page_id, Some("캐시")),
            page_node("gone", "missing-page", None),
        ]);
        let bodies = crate::page_bridge::page_bodies(&board, &root.0);
        assert_eq!(
            bodies.get("live").map(String::as_str),
            Some("# 라이브\nstatus: 진행중\ntags: alpha, beta\ntasks: 1/2\n\n본문\n- [x] done\n- [ ] open\n")
        );
        assert_eq!(
            bodies.get("gone").map(String::as_str),
            Some("[page unavailable: missing-page]")
        );
        let titled = sample_board(vec![page_node("gone", "missing-page", Some("캐시 제목"))]);
        assert_eq!(
            crate::page_bridge::page_bodies(&titled, &root.0)
                .get("gone")
                .map(String::as_str),
            Some("[page unavailable: 캐시 제목]")
        );

        fn sample_board(nodes: Vec<BoardNode>) -> BoardDocument {
            BoardDocument {
                id: "board".into(),
                name: "Board".into(),
                folder: None,
                revision: 1,
                view_mode: ViewMode::Canvas,
                last_viewport: Viewport {
                    x: 0.0,
                    y: 0.0,
                    zoom: 1.0,
                },
                last_active_node_id: None,
                created_at: 1,
                updated_at: 1,
                nodes,
                edges: Vec::new(),
            }
        }

        fn page_node(id: &str, page_id: &str, title: Option<&str>) -> BoardNode {
            BoardNode {
                id: id.to_owned(),
                node_type: NodeType::Page,
                position: NodePosition { x: 0.0, y: 0.0 },
                width: None,
                height: None,
                parent_id: None,
                style: None,
                data: NodeData::Page(PageNodeData {
                    font_size: None,
                    page_id: page_id.to_owned(),
                    title: title.map(str::to_owned),
                }),
            }
        }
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
