import { invoke } from '@tauri-apps/api/core';
import { api } from './api';
import type { PageView, PageSummary, PageMutationRequest, PageRestoreRequest, NoteProvenance, TableSchema, TableColumn, TableRow, LinkSource } from '../modules/vellote/types';
import { deriveLinks } from '../modules/vellote/links';
import type { BoardNode, BoardEdge } from './bindings';

export type ModuleTable = { schema: TableSchema; rows: readonly TableRow[] };
export type ModulePlan = { nodes: BoardNode[]; edges: BoardEdge[] };
type PreviewData = { pages: PageView[]; tables: ModuleTable[] };
const KEY = 'branchspace.modules.v1';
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
  catch (error) {
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') throw new Error(error.message);
    throw error;
  }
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
function revisionCheck(value: PageView, expected: number) {
  if (value.revision !== expected) throw new Error(`Revision conflict: expected ${expected}, actual ${value.revision}`);
}
function snapshot(value: PageView, operationId: string) {
  return { revision: value.revision, title: value.title, markdown: value.markdown, author: value.author, tags: value.tags, contentSha256: value.contentSha256, savedAt: value.updatedAt, operationId };
}

export const modulesApi = {
  listPages: (): Promise<PageSummary[]> => call('vellote_page_list', {}, () => db().pages.map(({ pageId, title, revision, updatedAt }) => ({ pageId, title, revision, updatedAt }))),
  getPage: (pageId: string): Promise<PageView> => call('vellote_page_get', { pageId }, () => page(pageId)),
  createPage: (title: string, markdown = '', provenance: NoteProvenance | null = null): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite(provenance ? 'vellote_page_promote_note' : 'vellote_page_create', { title, markdown, ...(provenance ?? {}), operationId: moduleId() }) : call('vellote_page_create', {}, () => {
    const stamp = now();
    const value: PageView = { pageId: moduleId(), title, markdown, revision: 1, author: null, tags: [], createdAt: stamp, updatedAt: stamp, contentSha256: '', provenance, history: [] };
    db().pages.push(value); persist(); return value;
  }),
  savePage: (request: PageMutationRequest): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite('vellote_page_mutate', { request: toWire(request) }) : call('vellote_page_mutate', {}, () => {
    const value = page(request.pageId); revisionCheck(value, request.expectedRevision);
    value.history = [...value.history, snapshot(value, request.operationId)];
    Object.assign(value, { title: request.title ?? value.title, markdown: request.markdown, author: request.author, tags: request.tags ?? value.tags, revision: value.revision + 1, updatedAt: now(), contentSha256: '' });
    persist(); return value;
  }),
  restorePage: (request: PageRestoreRequest): Promise<PageView> => api.isTauriRuntime() ? nativePageWrite('vellote_page_restore', { pageId: request.pageId, targetRevision: request.targetRevision, expectedRevision: request.expectedRevision, operationId: request.operationId }) : call('vellote_page_restore', {}, () => {
    const value = page(request.pageId); revisionCheck(value, request.expectedRevision);
    const target = value.revision === request.targetRevision ? snapshot(value, request.operationId) : value.history.find((entry) => entry.revision === request.targetRevision);
    if (!target) throw new Error('복원할 기록을 찾을 수 없습니다.');
    value.history = [...value.history, snapshot(value, request.operationId)];
    Object.assign(value, { title: target.title, markdown: target.markdown, author: target.author, tags: target.tags, contentSha256: target.contentSha256, revision: value.revision + 1, updatedAt: now() });
    persist(); return value;
  }),
  listTables: async (): Promise<ModuleTable[]> => {
    if (!api.isTauriRuntime()) return structuredClone(db().tables);
    const schemas = await call<TableSchema[]>('vellote_table_list', {}, () => []);
    const tables = await Promise.all(schemas.map(async (schema) => nativeTable(await call<ModuleTable>('vellote_table_get', { tableId: schema.id }, () => ({ schema, rows: [] })))));
    for (const table of tables) nativeTables.set(table.schema.id, table);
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
