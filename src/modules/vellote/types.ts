// Vellote UI types.
//
// These mirror crates/branchspace-vellote (pages, tables, links) in camelCase.
// Serde enum tags on the Rust side stay PascalCase (`Krw`); this module uses the
// lowercase column union the viewer edits. There is no People / Notion people type.
//
// Refero build-time notes (not a runtime dependency):
// Query: data table inline cell editor, kanban view switcher, command palette modal.
// Adopted: Fibery/n8n dense table + segmented view switch; Linear/Apollo centered palette.
// Rejected: Wrike side inspector, Retool query chrome, Notion people property.
// Translation: BranchSpace tokens only (--bs-card, --bs-well, --bs-border, --bs-ink,
// --bs-secondary, --bs-muted, --bs-cta, --bs-cta-text, --bs-accent).

export const COLUMN_TYPES = ["text", "number", "krw", "date", "select", "email", "link"] as const;

export type ColumnType = (typeof COLUMN_TYPES)[number];

export const KANBAN_UNASSIGNED = "(unassigned)";

export type DrawerWidthMode = "drawer" | "half" | "full";

export type CellValue =
  | { type: "text"; value: string }
  | { type: "number"; value: bigint }
  | { type: "krw"; value: bigint }
  | { type: "date"; value: string }
  | { type: "select"; value: string }
  | { type: "email"; value: string }
  | { type: "link"; value: string };

export type TableColumn = {
  id: string;
  title: string;
  columnType: ColumnType;
  options: readonly string[];
};

export type TableSchema = {
  id: string;
  title: string;
  columns: readonly TableColumn[];
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type TableRow = {
  id: string;
  cells: Readonly<Record<string, CellValue>>;
  revision: number;
  updatedAt: string;
  provenance?: string;
};

export type KanbanGroup = {
  key: string;
  rows: readonly TableRow[];
};

export type KanbanProjection = {
  tableId: string;
  selectColumnId: string;
  groups: readonly KanbanGroup[];
};

export type EmailRosterEntry = {
  label: string;
  email: string;
};

export type NoteProvenance = {
  boardId: string;
  nodeId: string;
};

export type HistorySnapshot = {
  revision: number;
  title: string;
  markdown: string;
  author: string | null;
  tags: readonly string[];
  contentSha256: string;
  savedAt: string;
  operationId: string;
};

/** Viewer shape of a saved revision. Excerpt is derived from markdown, never stored as a second writer. */
export type PageRevisionSnapshot = HistorySnapshot & {
  excerpt: string;
};

export type StatusColor = "stone" | "sky" | "sage" | "warm" | "rose" | "lavender" | "paper";

export const STATUS_COLORS: readonly StatusColor[] = ["stone", "sky", "sage", "warm", "rose", "lavender", "paper"];

export type TaskItem = {
  index: number;
  line: number;
  depth: number;
  checked: boolean;
  text: string;
};

export type TaskChange = {
  taskIndex: number;
  expectedText: string;
  checked: boolean;
};

export type TaskSetRequest = {
  pageId: string;
  expectedRevision: number;
  operationId: string;
  changes: readonly TaskChange[];
};

export type StatusDef = {
  id: string;
  name: string;
  color: StatusColor | string;
};

export type StatusCatalog = {
  schemaVersion: number;
  revision: number;
  statuses: readonly StatusDef[];
  removed: readonly StatusDef[];
};

export type StatusCatalogOp =
  | { op: "add"; name: string; color: StatusColor }
  | { op: "rename"; id: string; name: string }
  | { op: "recolor"; id: string; color: StatusColor }
  | { op: "reorder"; ids: readonly string[] }
  | { op: "remove"; id: string }
  | { op: "restore"; id: string };

export type StatusPatch = { op: "set"; statusId: string } | { op: "clear" };

export type PageMetaPatchRequest = {
  pageId: string;
  expectedRevision: number;
  operationId: string;
  status?: StatusPatch | null;
  tags?: readonly string[] | null;
};

export type RelevanceEdge = {
  a: string;
  b: string;
  aLinksB: boolean;
  bLinksA: boolean;
  sharedTags: readonly string[];
  score: number;
};

export type UnresolvedLink = {
  sourcePageId: string;
  raw: string;
  reason: string;
  candidates: readonly string[];
};

export type RelevanceIndex = {
  edges: readonly RelevanceEdge[];
  unresolved: readonly UnresolvedLink[];
};

export type PageSummary = {
  pageId: string;
  title: string;
  revision: number;
  updatedAt: string;
  tags: readonly string[];
  statusId: string | null;
  taskDone: number;
  taskTotal: number;
};

export type PageView = {
  pageId: string;
  title: string;
  markdown: string;
  revision: number;
  author: string | null;
  tags: readonly string[];
  statusId: string | null;
  tasks: readonly TaskItem[];
  createdAt: string;
  updatedAt: string;
  contentSha256: string;
  provenance: NoteProvenance | null;
  history: readonly HistorySnapshot[];
};

export type VellotePage = PageView & {
  drawerWidth: DrawerWidthMode;
};

export type PageMutationRequest = {
  pageId: string;
  expectedRevision: number;
  operationId: string;
  title: string | null;
  markdown: string;
  author: string | null;
  tags: readonly string[] | null;
};

export type PageReceipt = {
  pageId: string;
  revision: number;
  operationId: string;
  contentSha256: string;
  committedAt: string;
  requestDigest: string;
};

export type PageRef = {
  pageId: string;
  revision: number;
  operationId: string;
};

export type PageChanged = {
  pageId: string;
  revision: number;
  operationId: string;
};

export type RevisionConflict = {
  expected: number;
  actual: number;
};

export type LinkSource = {
  kind: string;
  id: string;
  title: string;
  text: string;
};

export type ForwardLink = {
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  targetUri: string;
  label: string | null;
};

export type BacklinkRef = {
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  targetUri: string;
  label: string | null;
};

export type LinkIndex = {
  forward: readonly ForwardLink[];
  backlinks: Readonly<Record<string, readonly BacklinkRef[]>>;
};

export type PageRestoreRequest = {
  pageId: string;
  targetRevision: number;
  expectedRevision: number;
  operationId: string;
  createsNewRevision: true;
  overwritesHistory: false;
};
