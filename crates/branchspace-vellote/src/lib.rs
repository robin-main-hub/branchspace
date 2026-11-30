//! Self-contained Vellote core: pages, typed tables, derived links, and integer KRW parsing.
//!
//! This crate is intentionally standalone. Page commits follow the Arin page-runtime
//! transaction order (idempotency, then compare-and-swap, then a new revision) but persist
//! with local atomic rename instead of a shared WAL. Backlinks are derived, never dual-written.
#![forbid(unsafe_code)]

mod fsio;
mod markdown_scan;

pub mod links;
pub mod money;
pub mod pages;
pub mod relevance;
pub mod statuses;
pub mod tables;
pub mod tasks;

pub use links::{
    derive_links, extract_wikilinks, BacklinkRef, ForwardLink, LinkIndex, LinkSource, WikiLink,
};
pub use money::{parse_krw_strict, KrwParseError};
pub use pages::{
    HistorySnapshot, NoteProvenance, PageChanged, PageError, PageMetaPatchRequest,
    PageMutationRequest, PageReceipt, PageRef, PageService, PageStore, PageSummary, PageView,
    RevisionConflict, StatusPatch, TaskSetRequest,
};
pub use relevance::{
    compute_relevance, RelevanceEdge, RelevanceIndex, RelevanceSource, UnresolvedLink,
};
pub use statuses::{
    StatusCatalog, StatusCatalogOp, StatusDef, StatusError, StatusStore, STATUS_COLORS,
};
pub use tables::{
    parse_cell_raw, CellError, CellValue, ColumnType, KanbanProjection, TableColumn, TableError,
    TableRow, TableSchema, TableStore, KANBAN_UNASSIGNED,
};
pub use tasks::{parse_tasks, set_tasks, TaskChange, TaskError, TaskItem};
