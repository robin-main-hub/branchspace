//! Self-contained Vellote core: pages, typed tables, derived links, and integer KRW parsing.
//!
//! This crate is intentionally standalone. Page commits follow the Arin page-runtime
//! transaction order (idempotency, then compare-and-swap, then a new revision) but persist
//! with local atomic rename instead of a shared WAL. Backlinks are derived, never dual-written.
#![forbid(unsafe_code)]

pub mod links;
pub mod money;
pub mod pages;
pub mod tables;

pub use links::{derive_links, BacklinkRef, ForwardLink, LinkIndex, LinkSource};
pub use money::{parse_krw_strict, KrwParseError};
pub use pages::{
    NoteProvenance, PageChanged, PageError, PageMutationRequest, PageReceipt, PageRef, PageService,
    PageStore, PageSummary, PageView, RevisionConflict,
};
pub use tables::{
    parse_cell_raw, CellError, CellValue, ColumnType, KanbanProjection, TableColumn, TableError,
    TableRow, TableSchema, TableStore, KANBAN_UNASSIGNED,
};
