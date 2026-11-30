//! Live Vellote page bodies for chat context, MCP reads, and share projection.
#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::path::Path;

use branchspace_core::models::{BoardDocument, NodeData, PageNodeData};
use branchspace_vellote as vellote;

pub(crate) fn page_bodies(board: &BoardDocument, data_root: &Path) -> HashMap<String, String> {
    let pages = board
        .nodes
        .iter()
        .filter_map(|node| match &node.data {
            NodeData::Page(page) => Some((node.id.as_str(), page)),
            _ => None,
        })
        .collect::<Vec<_>>();
    if pages.is_empty() {
        return HashMap::new();
    }

    let gate = match crate::module_commands::STORE_GATE.lock() {
        Ok(gate) => gate,
        Err(_) => return unavailable_map(&pages),
    };
    let root = data_root.join("vellote");
    let service = match vellote::PageService::open(&root) {
        Ok(service) => service,
        Err(_) => {
            drop(gate);
            return unavailable_map(&pages);
        }
    };
    let catalog = match vellote::StatusStore::open(&root).and_then(|store| store.get()) {
        Ok(catalog) => catalog,
        Err(_) => empty_catalog(),
    };
    let mut bodies = HashMap::with_capacity(pages.len());
    for (node_id, page) in pages {
        let body = match service.get_page(&page.page_id) {
            Ok(view) => format_live(&view, &catalog),
            Err(_) => unavailable(page),
        };
        bodies.insert(node_id.to_owned(), body);
    }
    drop(gate);
    bodies
}

fn unavailable_map(pages: &[(&str, &PageNodeData)]) -> HashMap<String, String> {
    pages
        .iter()
        .map(|(node_id, page)| ((*node_id).to_owned(), unavailable(page)))
        .collect()
}

fn unavailable(page: &PageNodeData) -> String {
    let label = page
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(page.page_id.as_str());
    format!("[page unavailable: {label}]")
}

fn format_live(view: &vellote::PageView, catalog: &vellote::StatusCatalog) -> String {
    let status = view
        .status_id
        .as_deref()
        .and_then(|id| catalog.status_name(id))
        .unwrap_or("none");
    let tags = if view.tags.is_empty() {
        "none".to_owned()
    } else {
        view.tags.join(", ")
    };
    let done = view.tasks.iter().filter(|task| task.checked).count();
    let total = view.tasks.len();
    format!(
        "# {}\nstatus: {status}\ntags: {tags}\ntasks: {done}/{total}\n\n{}",
        view.title, view.markdown
    )
}

fn empty_catalog() -> vellote::StatusCatalog {
    vellote::StatusCatalog {
        schema_version: 1,
        revision: 0,
        statuses: Vec::new(),
        removed: Vec::new(),
    }
}
