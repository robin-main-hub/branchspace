import { invoke } from '@tauri-apps/api/core';
import { api } from './api';
import type { PageView, PageSummary, PageMutationRequest, PageRestoreRequest, NoteProvenance, TableSchema, TableColumn, TableRow, LinkSource, TaskSetRequest, PageMetaPatchRequest, StatusCatalog, StatusCatalogOp, StatusDef, StatusColor, RelevanceIndex } from '../modules/vellote/types';
import { STATUS_COLORS } from '../modules/vellote/types';
import { deriveLinks, parseTasks, applyTaskChanges, normalizeTags, computeRelevance } from '../modules/vellote/links';
import type { BoardNode, BoardEdge } from './bindings';

export class ModuleApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ModuleApiError';
    this.code = code;
  }
}

export type ModuleTable = { schema: TableSchema; rows: readonly TableRow[] };
export type ModulePlan = { nodes: BoardNode[]; edges: BoardEdge[] };
type OperationReceipt = { operationId: string; pageId: string; digest: string };
type PreviewData = { pages: PageView[]; tables: ModuleTable[]; catalog?: StatusCatalog; receipts?: OperationReceipt[] };
const KEY = 'branchspace.modules.v1';
const ACTIVE_STATUS_LIMIT = 32;
const REMOVED_STATUS_LIMIT = 32;
const TASK_BATCH_LIMIT = 64;
const HISTORY_LIMIT = 50;
const RECEIPT_LIMIT = 200;
const OPERATION_ID_BYTE_LIMIT = 200;
let memory: PreviewData | undefined;
const now = () => new Date().toISOString();
export const moduleId = () => crypto.randomUUID();
function db(): PreviewData {
  if (memory) return memory;
  let raw: string | null = null;
  try { raw = globalThis.localStorage?.getItem(KEY) ?? null; } catch { /* Memory mode when storage is unavailable. */ }
  if (raw) {
    const parsed: unknown = JSON.parse(raw, (_key, value: unknown) => {
      if (value && typeof value === 'object' && '$bigint' in value && typeof value.$bigint === 'string') return BigInt(value.$bigint);
      return value;
    });
    if (!parsed || typeof parsed !== 'object' || !('pages' in parsed) || !Array.isArray(parsed.pages) || !('tables' in parsed) || !Array.isArray(parsed.tables)) throw new Error('문서 저장 데이터를 읽을 수 없습니다.');
    memory = parsed as PreviewData;
  } else memory = { pages: [], tables: [] };
  return memory;
}
function persist(): void {
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(db(), (_key, value: unknown) => typeof value === 'bigint' ? { $bigint: value.toString() } : value)); }
  catch { /* The session remains fully usable in memory when storage is denied/full. */ }
}
async function call<T>(command: string, args: Record<string, unknown>, preview: () => T | Promise<T>): Promise<T> {
  // Never conceal a native command failure by writing to a different browser database.
  if (!api.isTauriRuntime()) return structuredClone(await preview());
  try { return fromWire(await invoke<unknown>(command, args)) as T; }
  catch (error) { throw nativeFailure(error); }
}
function nativeFailure(error: unknown): never {
  if (error instanceof ModuleApiError) throw error;
  if (error && typeof error === 'object') {
    const payload = error as { code?: unknown; message?: unknown };
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    const message = typeof payload.message === 'string' ? payload.message : undefined;
    if (code) throw new ModuleApiError(code, message ?? code);
    if (message) throw new Error(message);
  }
  throw error;
}
function fromWire(value: unknown, dictionary = false): unknown {
  if (Array.isArray(value)) return value.map((entry) => fromWire(entry));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [dictionary ? key : key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()), fromWire(entry, key === 'cells' || key === 'backlinks')]));
}
function toWire(value: unknown, dictionary = false): unknown {
  if (Array.isArray(value)) return value.map((entry) => toWire(entry));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [dictionary ? key : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), toWire(entry, key === 'cells')]));
}
const nativeTables = new Map<string, ModuleTable>();
const nativeRowIds = new Map<string, string>();
const tableSaveQueues = new Map<string, Promise<unknown>>();

function columnWire(column: TableColumn): { id: string; title: string; column_type: string; options: readonly string[] } {
  return {
    id: column.id,
    title: column.title,
    column_type: column.columnType.slice(0, 1).toUpperCase() + column.columnType.slice(1),
    options: column.options,
  };
}

function columnIdentity(column: TableColumn): string {
  return JSON.stringify({ id: column.id, title: column.title, columnType: column.columnType, options: column.options });
}

function appendedColumns(current: readonly TableColumn[], next: readonly TableColumn[]): readonly TableColumn[] | null {
  if (next.length < current.length) return null;
  for (let index = 0; index < current.length; index += 1) {
    const before = current[index];
    const after = next[index];
    if (!before || !after || columnIdentity(before) !== columnIdentity(after)) return null;
  }
  return next.slice(current.length);
}

function rememberNativeTable(table: ModuleTable, aliasId?: string): void {
  nativeTables.set(table.schema.id, table);
  if (!aliasId || aliasId === table.schema.id) return;
  nativeTables.set(aliasId, table);
  const queued = tableSaveQueues.get(aliasId);
  if (queued) tableSaveQueues.set(table.schema.id, queued);
}

function queuedTableSave(tableId: string, task: () => Promise<ModuleTable>): Promise<ModuleTable> {
  const keys = new Set<string>([tableId]);
  const cached = nativeTables.get(tableId);
  if (cached) keys.add(cached.schema.id);
  const previous = Promise.all([...keys].map((key) => tableSaveQueues.get(key) ?? Promise.resolve())).then(() => undefined, () => undefined);
  const run = previous.then(task, task);
  const settled = run.then(() => undefined, () => undefined);
  for (const key of keys) tableSaveQueues.set(key, settled);
  return run;
}

function nativeTable(value: ModuleTable): ModuleTable {
  return { schema: { ...value.schema, columns: value.schema.columns.map((column) => ({ ...column, columnType: column.columnType.toLowerCase() as typeof column.columnType, options: column.options ?? [] })) }, rows: value.rows.map((row) => ({ ...row, cells: Object.fromEntries(Object.entries(row.cells).map(([id, cell]) => {
    const type = cell.type.toLowerCase();
    if (type === 'number' || type === 'krw') {
      if (typeof cell.value === 'number' && !Number.isSafeInteger(cell.value)) throw new Error('정수 정밀도를 보존할 수 없는 금액입니다.');
      return [id, { type, value: BigInt(cell.value) }];
    }
    return [id, { type, value: cell.value }];
  })) as TableRow['cells'] })) };
}
async function nativePageWrite(command: string, args: Record<string, unknown>): Promise<PageView> {
  const receipt = await call<{ pageId: string }>(command, args, () => { throw new Error('Native operation only'); });
  return modulesApi.getPage(receipt.pageId);
}
async function nativeSaveTable(table: ModuleTable): Promise<ModuleTable> {
  return queuedTableSave(table.schema.id, () => persistNativeTable(table));
}

async function persistNativeTable(table: ModuleTable): Promise<ModuleTable> {
  const clientId = table.schema.id;
  let current = nativeTables.get(clientId);
  if (!current) {
    const schema = await call<TableSchema>('vellote_table_create', { title: table.schema.title, columns: table.schema.columns.map(columnWire) }, () => table.schema);
    current = nativeTable({ schema, rows: [] });
    rememberNativeTable(current, clientId);
  }
  const nativeId = current.schema.id;
  if (current.schema.title !== table.schema.title || !appendedColumns(current.schema.columns, table.schema.columns)) {
    throw new Error('현재 데스크톱 표 API는 열·제목 변경을 지원하지 않습니다. 변경 내용은 아직 저장되지 않았습니다.');
  }
  for (const column of appendedColumns(current.schema.columns, table.schema.columns) ?? []) {
    await call('vellote_table_add_column', { tableId: nativeId, column: columnWire(column) }, () => {
      throw new Error('Native operation only');
    });
    current = { schema: { ...current.schema, columns: [...current.schema.columns, column] }, rows: current.rows };
    rememberNativeTable(current, clientId);
  }
  const mapped = (id: string): string => nativeRowIds.get(`${nativeId}:${id}`) ?? nativeRowIds.get(`${clientId}:${id}`) ?? id;
  const kept = new Set(table.rows.map((row) => mapped(row.id)));
  for (const row of [...current.rows]) {
    if (kept.has(row.id)) continue;
    await call('vellote_table_delete_row', { tableId: nativeId, rowId: row.id, expectedRevision: row.revision }, () => {
      throw new Error('Native operation only');
    });
    current = { schema: current.schema, rows: current.rows.filter((entry) => entry.id !== row.id) };
    rememberNativeTable(current, clientId);
  }
  for (const row of table.rows) {
    const before = current.rows.find((entry) => entry.id === mapped(row.id));
    if (before && JSON.stringify(before.cells, bigintJson) === JSON.stringify(row.cells, bigintJson)) continue;
    const cells = Object.fromEntries(Object.entries(row.cells).map(([id, cell]) => {
      let value: string | number = typeof cell.value === 'bigint' ? Number(cell.value) : cell.value;
      if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('정수 정밀도를 보존할 수 없는 금액입니다.');
      return [id, { type: cell.type[0].toUpperCase() + cell.type.slice(1), value }];
    }));
    const saved: TableRow = await call<TableRow>('vellote_table_upsert_row', { tableId: nativeId, rowId: before?.id ?? null, expectedRevision: before?.revision ?? null, cells, provenance: before ? null : row.provenance ?? null }, () => row);
    nativeRowIds.set(`${nativeId}:${row.id}`, saved.id);
    if (clientId !== nativeId) nativeRowIds.set(`${clientId}:${row.id}`, saved.id);
    const normalized: TableRow = nativeTable({ schema: current.schema, rows: [saved] }).rows[0];
    current = { schema: current.schema, rows: [...current.rows.filter((entry) => entry.id !== saved.id), normalized] };
    rememberNativeTable(current, clientId);
  }
  const saved = nativeTable(await call<ModuleTable>('vellote_table_get', { tableId: nativeId }, () => table));
  rememberNativeTable(saved, clientId);
  return saved;
}
function bigintJson(_key: string, value: unknown): unknown { return typeof value === 'bigint' ? value.toString() : value; }
function page(id: string): PageView {
  const found = db().pages.find((entry) => entry.pageId === id);
  if (!found) throw new Error('문서를 찾을 수 없습니다.');
  return found;
}
function requirePage(id: string): PageView {
  const found = db().pages.find((entry) => entry.pageId === id);
  if (!found) throw new ModuleApiError('notFound', '문서를 찾을 수 없습니다.');
  return found;
}
function revisionCheck(value: PageView, expected: number): void {
  if (value.revision !== expected) throw conflict(expected, value.revision);
}
function conflict(expected: number, actual: number): ModuleApiError {
  return new ModuleApiError('revisionConflict', `revision conflict: expected ${expected}, actual ${actual}`);
}
function snapshot(value: PageView, operationId: string) {
  return { revision: value.revision, title: value.title, markdown: value.markdown, author: value.author, tags: value.tags, statusId: value.statusId ?? null, contentSha256: value.contentSha256, savedAt: value.updatedAt, operationId };
}
function isStatusColor(value: string): value is StatusColor {
  return (STATUS_COLORS as readonly string[]).includes(value);
}
function fallbackColor(color: string): string {
  const trimmed = color.trim();
  return isStatusColor(trimmed) ? trimmed : 'stone';
}
function requireColor(color: string): string {
  const trimmed = color.trim();
  if (!isStatusColor(trimmed)) throw new ModuleApiError('invalidColor', `invalid status color: ${color}`);
  return trimmed;
}
function normalizeStatusName(name: string): string {
  const trimmed = name.trim();
  const length = Array.from(trimmed).length;
  if (length < 1 || length > 24) throw new ModuleApiError('invalidName', 'invalid status name');
  return trimmed;
}
function ensureUniqueName(statuses: readonly StatusDef[], name: string, exceptId?: string): void {
  const key = name.toLowerCase();
  if (statuses.some((status) => status.id !== exceptId && status.name.toLowerCase() === key)) {
    throw new ModuleApiError('duplicateName', 'duplicate status name');
  }
}
function defaultCatalog(): StatusCatalog {
  return {
    schemaVersion: 1,
    revision: 0,
    statuses: [
      { id: 'status-todo', name: '대기', color: 'stone' },
      { id: 'status-doing', name: '진행중', color: 'sky' },
      { id: 'status-done', name: '완료', color: 'sage' },
    ],
    removed: [],
  };
}
function catalog(): StatusCatalog {
  const data = db();
  if (!data.catalog) data.catalog = defaultCatalog();
  if (!data.catalog.schemaVersion) data.catalog.schemaVersion = 1;
  return data.catalog;
}
function viewStatus(status: StatusDef): StatusDef {
  return { id: status.id, name: status.name, color: fallbackColor(status.color) };
}
function viewCatalog(value: StatusCatalog): StatusCatalog {
  return {
    schemaVersion: value.schemaVersion || 1,
    revision: value.revision,
    statuses: value.statuses.map(viewStatus),
    removed: value.removed.map(viewStatus),
  };
}
function resolvedStatus(raw: string | null | undefined): string | null {
  const id = raw?.trim();
  if (!id) return null;
  return catalog().statuses.some((status) => status.id === id) ? id : null;
}
function viewPage(value: PageView): PageView {
  return { ...value, tags: value.tags ?? [], statusId: resolvedStatus(value.statusId), tasks: parseTasks(value.markdown ?? ''), history: value.history ?? [] };
}
function summaryOf(value: PageView): PageSummary {
  const tasks = parseTasks(value.markdown ?? '');
  return {
    pageId: value.pageId,
    title: value.title,
    revision: value.revision,
    updatedAt: value.updatedAt,
    tags: value.tags ?? [],
    statusId: resolvedStatus(value.statusId),
    taskDone: tasks.filter((task) => task.checked).length,
    taskTotal: tasks.length,
  };
}
function operationReceipts(): OperationReceipt[] {
  const data = db();
  if (!data.receipts) data.receipts = [];
  return data.receipts;
}
function appendHistory(value: PageView, operationId: string): void {
  value.history = [...(value.history ?? []), snapshot(value, operationId)].slice(-HISTORY_LIMIT);
}
function requireOperationId(operationId: string): void {
  const bytes = new TextEncoder().encode(operationId).length;
  if (bytes < 1 || bytes > OPERATION_ID_BYTE_LIMIT || /[\u0000-\u001F\u007F-\u009F\\/]/.test(operationId)) {
    throw new ModuleApiError('invalidId', 'invalid operation id');
  }
}
function replay(operationId: string, digest: string): PageView | undefined {
  const existing = operationReceipts().find((entry) => entry.operationId === operationId);
  if (!existing) return undefined;
  if (existing.digest !== digest) throw new ModuleApiError('idempotencyConflict', `idempotency conflict for ${operationId}`);
  return viewPage(requirePage(existing.pageId));
}
function remember(operationId: string, pageId: string, digest: string): void {
  const receipts = operationReceipts();
  receipts.push({ operationId, pageId, digest });
  if (receipts.length > RECEIPT_LIMIT) receipts.splice(0, receipts.length - RECEIPT_LIMIT);
}
function freshStatusId(value: StatusCatalog): string {
  const used = new Set([...value.statuses, ...value.removed].map((status) => status.id));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = `status-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    if (!used.has(id)) return id;
  }
  throw new ModuleApiError('statusError', 'status id exhausted');
}
function applyCatalogOp(value: StatusCatalog, op: StatusCatalogOp): void {
  if (op.op === 'add') {
    const name = normalizeStatusName(op.name);
    const color = requireColor(op.color);
    ensureUniqueName(value.statuses, name);
    if (value.statuses.length >= ACTIVE_STATUS_LIMIT) throw new ModuleApiError('limitExceeded', 'status catalog is full');
    value.statuses = [...value.statuses, { id: freshStatusId(value), name, color }];
    return;
  }
  if (op.op === 'rename') {
    const name = normalizeStatusName(op.name);
    ensureUniqueName(value.statuses, name, op.id);
    const status = value.statuses.find((entry) => entry.id === op.id);
    if (!status) throw new ModuleApiError('unknownStatus', `unknown status: ${op.id}`);
    status.name = name;
    return;
  }
  if (op.op === 'recolor') {
    const color = requireColor(op.color);
    const status = value.statuses.find((entry) => entry.id === op.id);
    if (!status) throw new ModuleApiError('unknownStatus', `unknown status: ${op.id}`);
    status.color = color;
    return;
  }
  if (op.op === 'reorder') {
    const ids = [...op.ids];
    const next = new Set(ids);
    const current = new Set(value.statuses.map((status) => status.id));
    if (ids.length !== value.statuses.length || next.size !== ids.length || next.size !== current.size || [...next].some((id) => !current.has(id))) {
      throw new ModuleApiError('invalidReorder', 'reorder is not an exact permutation');
    }
    value.statuses = ids.map((id) => {
      const status = value.statuses.find((entry) => entry.id === id);
      if (!status) throw new ModuleApiError('invalidReorder', 'reorder is not an exact permutation');
      return status;
    });
    return;
  }
  if (op.op === 'remove') {
    const position = value.statuses.findIndex((status) => status.id === op.id);
    if (position < 0) throw new ModuleApiError('unknownStatus', `unknown status: ${op.id}`);
    const status = value.statuses[position];
    if (!status) throw new ModuleApiError('unknownStatus', `unknown status: ${op.id}`);
    value.statuses = value.statuses.filter((entry) => entry.id !== op.id);
    value.removed = [...value.removed.filter((entry) => entry.id !== status.id), status];
    if (value.removed.length > REMOVED_STATUS_LIMIT) value.removed = value.removed.slice(value.removed.length - REMOVED_STATUS_LIMIT);
    return;
  }
  if (value.statuses.some((status) => status.id === op.id)) throw new ModuleApiError('notFound', `status is not removed: ${op.id}`);
  const position = value.removed.findIndex((status) => status.id === op.id);
  if (position < 0) throw new ModuleApiError('notFound', `status is not removed: ${op.id}`);
  if (value.statuses.length >= ACTIVE_STATUS_LIMIT) throw new ModuleApiError('limitExceeded', 'status catalog is full');
  const status = value.removed[position];
  if (!status) throw new ModuleApiError('notFound', `status is not removed: ${op.id}`);
  const restored = { ...status, color: fallbackColor(status.color) };
  ensureUniqueName(value.statuses, restored.name);
  value.removed = value.removed.filter((entry) => entry.id !== op.id);
  value.statuses = [...value.statuses, restored];
}
function previewSetTasks(request: TaskSetRequest): PageView {
  requireOperationId(request.operationId);
  const digest = JSON.stringify({ pageId: request.pageId, expectedRevision: request.expectedRevision, operationId: request.operationId, changes: request.changes });
  const replayed = replay(request.operationId, digest);
  if (replayed) return replayed;
  const value = requirePage(request.pageId);
  if (value.revision !== request.expectedRevision) throw conflict(request.expectedRevision, value.revision);
  if (request.changes.length === 0) throw new ModuleApiError('invalidTaskBatch', 'empty task changes');
  if (request.changes.length > TASK_BATCH_LIMIT) throw new ModuleApiError('invalidTaskBatch', 'too many task changes');
  let markdown: string;
  try { markdown = applyTaskChanges(value.markdown, request.changes); }
  catch (error) {
    if (error instanceof Error && error.message === 'taskAnchorMismatch') throw new ModuleApiError('taskAnchorMismatch', error.message);
    throw error;
  }
  appendHistory(value, request.operationId);
  value.markdown = markdown;
  value.tasks = parseTasks(markdown);
  value.revision += 1;
  value.updatedAt = now();
  remember(request.operationId, value.pageId, digest);
  persist();
  return viewPage(value);
}
function tagFailure(error: unknown): never {
  if (error instanceof Error && (error.message === 'invalidTag' || error.message === 'tooManyTags')) {
    throw new ModuleApiError('invalidTag', error.message);
  }
  throw error;
}
function previewPatchMeta(request: PageMetaPatchRequest): PageView {
  requireOperationId(request.operationId);
  const digest = JSON.stringify({ pageId: request.pageId, expectedRevision: request.expectedRevision, operationId: request.operationId, status: request.status ?? null, tags: request.tags ?? null });
  const replayed = replay(request.operationId, digest);
  if (replayed) return replayed;
  const value = requirePage(request.pageId);
  if (value.revision !== request.expectedRevision) throw conflict(request.expectedRevision, value.revision);
  let nextStatus: string | null | undefined;
  if (request.status?.op === 'set') {
    const id = request.status.statusId.trim();
    if (!id || !catalog().statuses.some((status) => status.id === id)) throw new ModuleApiError('unknownStatus', `unknown status: ${request.status.statusId}`);
    nextStatus = id;
  } else if (request.status?.op === 'clear') nextStatus = null;
  let nextTags: string[] | undefined;
  if (request.tags) {
    try { nextTags = normalizeTags(request.tags); }
    catch (error) { tagFailure(error); }
  }
  appendHistory(value, request.operationId);
  if (nextStatus !== undefined) value.statusId = nextStatus;
  if (nextTags) value.tags = nextTags;
  value.revision += 1;
  value.updatedAt = now();
  remember(request.operationId, value.pageId, digest);
  persist();
  return viewPage(value);
}
function previewApplyCatalog(expectedRevision: number, op: StatusCatalogOp): StatusCatalog {
  const current = catalog();
  if (current.revision !== expectedRevision) throw conflict(expectedRevision, current.revision);
  const next = structuredClone(current);
  applyCatalogOp(next, op);
  next.revision += 1;
  db().catalog = next;
  persist();
  return viewCatalog(next);
}
function relevanceSources(): RelevanceIndex {
  return computeRelevance(db().pages.map((entry) => ({ pageId: entry.pageId, title: entry.title, tags: entry.tags ?? [], markdown: entry.markdown })));
}

export const modulesApi = {
  listPages: (): Promise<PageSummary[]> => call('vellote_page_list', {}, () => db().pages.map(summaryOf)),
  getPage: (pageId: string): Promise<PageView> => call('vellote_page_get', { pageId }, () => viewPage(page(pageId))),
  createPage: (title: string, markdown = '', provenance: NoteProvenance | null = null): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite(provenance ? 'vellote_page_promote_note' : 'vellote_page_create', { title, markdown, ...(provenance ?? {}), operationId: moduleId() }) : call('vellote_page_create', {}, () => {
    const stamp = now();
    const value: PageView = { pageId: moduleId(), title, markdown, revision: 1, author: null, tags: [], statusId: null, tasks: parseTasks(markdown), createdAt: stamp, updatedAt: stamp, contentSha256: '', provenance, history: [] };
    db().pages.push(value); persist(); return viewPage(value);
  }),
  savePage: (request: PageMutationRequest): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite('vellote_page_mutate', { request: toWire(request) }) : call('vellote_page_mutate', {}, () => {
    const value = page(request.pageId); revisionCheck(value, request.expectedRevision);
    appendHistory(value, request.operationId);
    Object.assign(value, { title: request.title ?? value.title, markdown: request.markdown, author: request.author, tags: request.tags ?? value.tags, revision: value.revision + 1, updatedAt: now(), contentSha256: '' });
    value.tasks = parseTasks(value.markdown);
    persist(); return viewPage(value);
  }),
  restorePage: (request: PageRestoreRequest): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite('vellote_page_restore', { pageId: request.pageId, targetRevision: request.targetRevision, expectedRevision: request.expectedRevision, operationId: request.operationId }) : call('vellote_page_restore', {}, () => {
    const value = page(request.pageId); revisionCheck(value, request.expectedRevision);
    const target = value.revision === request.targetRevision ? snapshot(value, request.operationId) : value.history.find((entry) => entry.revision === request.targetRevision);
    if (!target) throw new Error('복원할 기록을 찾을 수 없습니다.');
    const rawStatus = value.statusId ?? null;
    appendHistory(value, request.operationId);
    Object.assign(value, { title: target.title, markdown: target.markdown, author: target.author, tags: target.tags, contentSha256: target.contentSha256, revision: value.revision + 1, updatedAt: now() });
    value.statusId = rawStatus;
    value.tasks = parseTasks(value.markdown);
    persist(); return viewPage(value);
  }),
  setPageTasks: async (request: TaskSetRequest): Promise<PageView> => {
    requireOperationId(request.operationId);
    return api.isTauriRuntime()
      ? nativePageWrite('vellote_page_set_tasks', { request: toWire(request) })
      : call('vellote_page_set_tasks', {}, () => previewSetTasks(request));
  },
  patchPageMeta: async (request: PageMetaPatchRequest): Promise<PageView> => {
    requireOperationId(request.operationId);
    return api.isTauriRuntime()
      ? nativePageWrite('vellote_page_patch_meta', { request: toWire(request) })
      : call('vellote_page_patch_meta', {}, () => previewPatchMeta(request));
  },
  getStatusCatalog: (): Promise<StatusCatalog> => call('vellote_status_catalog_get', {}, () => viewCatalog(catalog())),
  applyStatusCatalog: (expectedRevision: number, op: StatusCatalogOp): Promise<StatusCatalog> => call('vellote_status_catalog_apply', { expectedRevision, op: toWire(op) }, () => previewApplyCatalog(expectedRevision, op)),
  getRelevanceIndex: (): Promise<RelevanceIndex> => call('vellote_relevance_index', {}, relevanceSources),
  listTables: async (): Promise<ModuleTable[]> => {
    if (!api.isTauriRuntime()) return structuredClone(db().tables);
    const schemas = await call<TableSchema[]>('vellote_table_list', {}, () => []);
    // One corrupt table must not wipe the whole Tables list.
    const settled = await Promise.allSettled(schemas.map(async (schema) => nativeTable(await call<ModuleTable>('vellote_table_get', { tableId: schema.id }, () => ({ schema, rows: [] })))));
    const tables: ModuleTable[] = [];
    for (const result of settled) {
      if (result.status !== 'fulfilled') continue;
      nativeTables.set(result.value.schema.id, result.value);
      tables.push(result.value);
    }
    return tables;
  },
  saveTable: (table: ModuleTable): Promise<ModuleTable> => api.isTauriRuntime() ? nativeSaveTable(table) : call('vellote_table_save', {}, () => {
    const index = db().tables.findIndex((entry) => entry.schema.id === table.schema.id);
    const saved = structuredClone(table);
    if (index < 0) db().tables.push(saved); else db().tables[index] = saved;
    persist(); return saved;
  }),
  backlinks: (sources: readonly LinkSource[]) => call('vellote_backlinks_compute', { sources }, () => deriveLinks(sources)),
};
