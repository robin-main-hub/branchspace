import { useEffect, useId, useMemo, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Download, Kanban, Plus, Table2 } from "lucide-react";
import { isImeConfirm } from "../../lib/ime";
import { parseKrwInput } from "../../lib/krw-parse";
import {
  buildCsv,
  cellToRaw,
  createColumn,
  createRow,
  formatKrwBigint,
  krwConfirmLabel,
  laneLabel,
  moveRowToLane,
  projectKanban,
  rowLabel,
  summarizeKrwInputs,
  isColumnType,
  validateCell,
  type CellIssue,
} from "./table-model";
import {
  COLUMN_TYPES,
  type CellValue,
  type ColumnType,
  type EmailRosterEntry,
  type TableColumn,
  type TableRow,
  type TableSchema,
} from "./types";

/**
 * Refero (build-time only, not a runtime dependency):
 * Adopted Fibery/n8n dense grid, segmented Table/Board switch, InVision status lanes.
 * Rejected Wrike inspector chrome and Notion people properties.
 * Tokens stay on --bs-*.
 */

export type TypedTableViewProps = {
  schema: TableSchema;
  rows: readonly TableRow[];
  roster?: readonly EmailRosterEntry[];
  onSchemaChange?: (schema: TableSchema) => void;
  onRowsChange?: (rows: readonly TableRow[]) => void;
  onExportCsv?: (csv: string) => void;
  now?: () => string;
};

type ViewMode = "table" | "kanban";
type Draft = { rowId: string; columnId: string; raw: string };

const TYPE_LABEL: Record<ColumnType, string> = {
  text: "텍스트",
  number: "정수",
  krw: "금액",
  date: "날짜",
  select: "선택",
  email: "이메일",
  link: "링크",
};

function stamp(now?: () => string): string {
  return now ? now() : new Date().toISOString();
}

function downloadCsv(filename: string, csv: string): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function csvFilename(title: string): string {
  const safe = title.trim().replace(/[\\/:*?"<>|]+/g, "-") || "table";
  return `${safe}.csv`;
}

function issuesFor(schema: TableSchema, rows: readonly TableRow[]): CellIssue[] {
  const issues: CellIssue[] = [];
  for (const row of rows) {
    for (const column of schema.columns) {
      const present = row.cells[column.id];
      if (!present && column.columnType !== "krw") continue;
      const validated = validateCell(column, cellToRaw(present), row.id);
      if (!validated.ok) issues.push(validated.issue);
    }
  }
  return issues;
}

function columnSumLabel(column: TableColumn, rows: readonly TableRow[]): string {
  const report = summarizeKrwInputs(
    rows.map((row) => ({ rowId: row.id, columnId: column.id, raw: cellToRaw(row.cells[column.id]) })),
    column.id,
  );
  if (report.overflow || report.sum === null) return `${column.title} 합계를 확정할 수 없음`;
  if (report.included === 0) return `${column.title} 확정된 금액 없음`;
  return `${column.title} ${formatKrwBigint(report.sum)}원`;
}

function previewCell(column: TableColumn, row: TableRow): string | null {
  const value = row.cells[column.id];
  if (!value) return null;
  if (value.type === "krw" || value.type === "number") return formatKrwBigint(value.value);
  return value.value;
}

function confirmFromRaw(raw: string): { label: string; amount: number } | null {
  const parsed = parseKrwInput(raw);
  if (parsed.ok || parsed.reason !== "shorthand_not_allowed" || parsed.suggestedKrw === undefined) return null;
  return { label: krwConfirmLabel(parsed.suggestedKrw), amount: parsed.suggestedKrw };
}

export function TypedTableView({ schema, rows, roster = [], onSchemaChange, onRowsChange, onExportCsv, now }: TypedTableViewProps) {
  const rosterId = useId();
  const [view, setView] = useState<ViewMode>("table");
  const [localSchema, setLocalSchema] = useState(schema);
  const [localRows, setLocalRows] = useState<readonly TableRow[]>(rows);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftIssue, setDraftIssue] = useState<CellIssue | null>(null);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [columnOpen, setColumnOpen] = useState(false);
  const [columnTitle, setColumnTitle] = useState("");
  const [columnType, setColumnType] = useState<ColumnType>("text");
  const [columnOptions, setColumnOptions] = useState("");
  const [columnError, setColumnError] = useState<string | null>(null);
  const [anchor, setAnchor] = useState("");
  const [anchorColumnId, setAnchorColumnId] = useState<string | null>(null);

  useEffect(() => setLocalSchema(schema), [schema]);
  useEffect(() => setLocalRows(rows), [rows]);

  const krwColumns = localSchema.columns.filter((column) => column.columnType === "krw");
  const anchorColumn = krwColumns.find((column) => column.id === anchorColumnId) ?? krwColumns[0] ?? null;
  const projection = useMemo(() => projectKanban(localSchema, localRows), [localSchema, localRows]);
  const quarantined = useMemo(() => issuesFor(localSchema, localRows).length, [localSchema, localRows]);

  function commitSchema(next: TableSchema) {
    setLocalSchema(next);
    onSchemaChange?.(next);
  }

  function commitRows(next: readonly TableRow[]) {
    setLocalRows(next);
    onRowsChange?.(next);
  }

  function commitCell(rowId: string, columnId: string, value: CellValue) {
    const at = stamp(now);
    commitRows(
      localRows.map((row) => {
        if (row.id !== rowId) return row;
        return { ...row, cells: { ...row.cells, [columnId]: value }, revision: row.revision + 1, updatedAt: at };
      }),
    );
    setDraft(null);
    setDraftIssue(null);
  }

  function tryCommit(column: TableColumn, rowId: string, raw: string) {
    const validated = validateCell(column, raw, rowId);
    if (!validated.ok) {
      setDraftIssue(validated.issue);
      return;
    }
    commitCell(rowId, column.id, validated.value);
  }

  function onEditorKey(event: ReactKeyboardEvent<HTMLElement>, column: TableColumn, rowId: string, raw: string) {
    if (event.key === "Escape") {
      event.preventDefault();
      setDraft(null);
      setDraftIssue(null);
      return;
    }
    if (event.key !== "Enter" || isImeConfirm(event)) return;
    event.preventDefault();
    tryCommit(column, rowId, raw);
  }

  function addRow() {
    commitRows([...localRows, createRow(stamp(now))]);
  }

  function addColumn() {
    const options = columnOptions.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
    const created = createColumn(columnTitle, columnType, options);
    if ("error" in created) {
      setColumnError(created.error);
      return;
    }
    commitSchema({
      ...localSchema,
      columns: [...localSchema.columns, created],
      revision: localSchema.revision + 1,
      updatedAt: stamp(now),
    });
    setColumnTitle("");
    setColumnOptions("");
    setColumnType("text");
    setColumnError(null);
    setColumnOpen(false);
  }

  function exportCsv() {
    const csv = buildCsv(localSchema, localRows);
    onExportCsv?.(csv);
    downloadCsv(csvFilename(localSchema.title), csv);
  }

  function moveTo(rowId: string, laneKey: string) {
    if (!projection) return;
    const at = stamp(now);
    commitRows(localRows.map((row) => (row.id === rowId ? moveRowToLane(row, projection.selectColumnId, laneKey, at) : row)));
  }

  const anchorParsed = anchor.trim() ? parseKrwInput(anchor) : null;
  const anchorSuggestion = anchor.trim() ? confirmFromRaw(anchor) : null;
  const anchorReport = anchorColumn
    ? summarizeKrwInputs(
        localRows.map((row) => ({ rowId: row.id, columnId: anchorColumn.id, raw: cellToRaw(row.cells[anchorColumn.id]) })),
        anchorColumn.id,
      )
    : null;

  let anchorCompare = "기준 금액을 입력하면 확정 합계와 비교합니다.";
  if (anchorParsed && !anchorParsed.ok) anchorCompare = anchorParsed.message;
  else if (anchorParsed?.ok && anchorReport) {
    if (anchorReport.sum === null) anchorCompare = "합계가 범위를 넘어 기준과 대조할 수 없습니다.";
    else if (anchorReport.included === 0) anchorCompare = "확정된 금액이 없어 기준과 대조하지 않습니다.";
    else if (anchorReport.sum === anchorParsed.krw) anchorCompare = "기준 금액과 같습니다.";
    else anchorCompare = `차이 ${formatKrwBigint(anchorReport.sum - anchorParsed.krw)}원`;
  }

  return (
    <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border text-[13px]" style={{ background: "var(--bs-card)", borderColor: "var(--bs-border)", color: "var(--bs-ink)" }}>
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2" style={{ borderColor: "var(--bs-border)" }}>
        <h2 className="min-w-0 flex-1 truncate text-[15px] font-medium">{localSchema.title || "표"}</h2>
        <div className="inline-flex rounded-lg p-0.5" role="tablist" aria-label="보기" style={{ background: "var(--bs-well)" }}>
          <button type="button" role="tab" aria-selected={view === "table"} className="inline-flex items-center gap-1 rounded-md px-2.5 py-1" style={view === "table" ? { background: "var(--bs-card)", color: "var(--bs-ink)" } : { color: "var(--bs-secondary)" }} onClick={() => setView("table")}>
            <Table2 size={15} strokeWidth={1.75} aria-hidden="true" />
            표 (Table)
          </button>
          <button type="button" role="tab" aria-selected={view === "kanban"} className="inline-flex items-center gap-1 rounded-md px-2.5 py-1" style={view === "kanban" ? { background: "var(--bs-card)", color: "var(--bs-ink)" } : { color: "var(--bs-secondary)" }} onClick={() => setView("kanban")}>
            <Kanban size={15} strokeWidth={1.75} aria-hidden="true" />
            칸반 (Kanban)
          </button>
        </div>
        <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1" style={{ background: "var(--bs-well)", color: "var(--bs-ink)" }} onClick={addRow}>
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          행 추가
        </button>
        <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1" style={{ background: "var(--bs-well)", color: "var(--bs-ink)" }} onClick={() => setColumnOpen((open) => !open)}>
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          열 추가
        </button>
        <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1" style={{ background: "var(--bs-cta)", color: "var(--bs-cta-text)" }} onClick={exportCsv}>
          <Download size={15} strokeWidth={1.75} aria-hidden="true" />
          CSV 내보내기
        </button>
      </header>

      {columnOpen ? (
        <form
          className="grid gap-2 border-b px-3 py-2 sm:grid-cols-[1fr_9rem_1fr_auto]"
          style={{ borderColor: "var(--bs-border)", background: "var(--bs-well)" }}
          onSubmit={(event) => {
            event.preventDefault();
            addColumn();
          }}
        >
          <input aria-label="열 이름" className="rounded-lg border px-2 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }} value={columnTitle} onChange={(event) => setColumnTitle(event.target.value)} placeholder="열 이름" />
          <select aria-label="열 형식" className="rounded-lg border px-2 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }} value={columnType} onChange={(event) => { if (isColumnType(event.target.value)) setColumnType(event.target.value); }}>
            {COLUMN_TYPES.map((type) => (
              <option key={type} value={type}>{TYPE_LABEL[type]}</option>
            ))}
          </select>
          {columnType === "select" ? (
            <input aria-label="선택 옵션" className="rounded-lg border px-2 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }} value={columnOptions} onChange={(event) => setColumnOptions(event.target.value)} placeholder="옵션, 쉼표로 구분" />
          ) : <span />}
          <button type="submit" className="rounded-lg px-3 py-1" style={{ background: "var(--bs-cta)", color: "var(--bs-cta-text)" }}>추가</button>
          {columnError ? <p className="sm:col-span-4" style={{ color: "var(--bs-accent)" }}>{columnError}</p> : null}
        </form>
      ) : null}

      {view === "table" ? (
        <div className="min-h-0 overflow-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr style={{ background: "var(--bs-well)", color: "var(--bs-secondary)" }}>
                {localSchema.columns.map((column) => (
                  <th key={column.id} className="border-b px-3 py-2 font-medium" style={{ borderColor: "var(--bs-border)" }}>
                    {column.title}
                    <span className="ml-1" style={{ color: "var(--bs-muted)" }}>{TYPE_LABEL[column.columnType]}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {localRows.map((row) => (
                <tr key={row.id}>
                  {localSchema.columns.map((column) => {
                    const editing = draft?.rowId === row.id && draft.columnId === column.id;
                    return (
                      <td key={column.id} className="border-b px-2 py-1 align-top" style={{ borderColor: "var(--bs-border)" }}>
                        {editing ? (
                          <CellEditor
                            column={column}
                            raw={draft.raw}
                            issue={draftIssue}
                            roster={roster}
                            rosterId={rosterId}
                            onRaw={(raw) => {
                              setDraft({ rowId: row.id, columnId: column.id, raw });
                              const validated = validateCell(column, raw, row.id);
                              setDraftIssue(validated.ok ? null : validated.issue);
                            }}
                            onKey={(event) => onEditorKey(event, column, row.id, draft.raw)}
                            onCommit={(raw) => tryCommit(column, row.id, raw)}
                            onConfirm={(amount) => tryCommit(column, row.id, String(amount))}
                          />
                        ) : (
                          <button type="button" className="w-full rounded-md px-1 py-1 text-left" onClick={() => { setDraft({ rowId: row.id, columnId: column.id, raw: cellToRaw(row.cells[column.id]) }); setDraftIssue(null); }}>
                            {previewCell(column, row) || <span style={{ color: "var(--bs-muted)" }}>비어 있음</span>}
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {localRows.length === 0 ? <p className="px-3 py-6" style={{ color: "var(--bs-muted)" }}>행이 없습니다. 행 추가로 시작합니다.</p> : null}
        </div>
      ) : (
        <div className="min-h-0 overflow-auto p-3">
          {projection ? (
            <>
              <p className="mb-2" style={{ color: "var(--bs-secondary)" }}>{selectedRowId ? "다른 열을 누르면 선택한 카드가 이동합니다." : "카드를 고른 뒤 다른 열로 이동합니다."}</p>
              <div className="flex items-start gap-3">
                {projection.groups.map((group) => (
                  <section key={group.key} className="w-64 shrink-0 rounded-xl border" style={{ borderColor: "var(--bs-border)", background: "var(--bs-well)" }}>
                    <button type="button" className="flex w-full items-center justify-between px-3 py-2 text-left font-medium" onClick={() => { if (selectedRowId) moveTo(selectedRowId, group.key); }}>
                      <span>{laneLabel(group.key)}</span>
                      <span style={{ color: "var(--bs-muted)" }}>{group.rows.length}</span>
                    </button>
                    <div className="flex flex-col gap-2 px-2 pb-2">
                      {group.rows.map((row) => (
                        <article key={row.id} className="rounded-lg border p-2" style={{ background: "var(--bs-card)", borderColor: selectedRowId === row.id ? "var(--bs-accent)" : "var(--bs-border)" }}>
                          <button type="button" className="w-full text-left font-medium" onClick={() => setSelectedRowId(row.id)}>
                            {rowLabel(localSchema, row)}
                          </button>
                          <ul className="mt-1 space-y-0.5" style={{ color: "var(--bs-secondary)" }}>
                            {localSchema.columns.filter((column) => column.id !== projection.selectColumnId).map((column) => {
                              const text = previewCell(column, row);
                              return text ? <li key={column.id}>{column.title} {text}</li> : null;
                            })}
                          </ul>
                          <label className="mt-2 block text-[12px]" style={{ color: "var(--bs-muted)" }}>
                            이동
                            <select className="mt-1 w-full rounded-md border px-1 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }} value={group.key} aria-label={`${rowLabel(localSchema, row)} 이동`} onChange={(event) => moveTo(row.id, event.target.value)}>
                              {projection.groups.map((lane) => (
                                <option key={lane.key} value={lane.key}>{laneLabel(lane.key)}</option>
                              ))}
                            </select>
                          </label>
                        </article>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            </>
          ) : (
            <p style={{ color: "var(--bs-secondary)" }}>선택 열이 없어 칸반으로 묶을 수 없습니다. 선택 열을 추가하면 그 값으로 나눕니다.</p>
          )}
        </div>
      )}

      <footer className="flex flex-wrap items-end gap-3 border-t px-3 py-2" style={{ borderColor: "var(--bs-border)", background: "var(--bs-well)" }}>
        <p>행 {localRows.length}</p>
        <div className="flex flex-col gap-0.5">
          {krwColumns.length === 0 ? <p style={{ color: "var(--bs-muted)" }}>금액 열 없음</p> : krwColumns.map((column) => <p key={column.id}>{columnSumLabel(column, localRows)}</p>)}
        </div>
        <label className="flex min-w-48 flex-col gap-1" style={{ color: "var(--bs-secondary)" }}>
          기준 금액
          {krwColumns.length > 1 ? (
            <select aria-label="대조할 금액 열" value={anchorColumn?.id ?? ""} onChange={(event) => setAnchorColumnId(event.target.value)} className="rounded-md border px-2 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }}>
              {krwColumns.map((column) => <option key={column.id} value={column.id}>{column.title}</option>)}
            </select>
          ) : null}
          <input aria-label="기준 금액" className="rounded-md border px-2 py-1" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }} value={anchor} onChange={(event) => setAnchor(event.target.value)} placeholder="원 단위 정수" />
          <span style={{ color: anchorParsed && !anchorParsed.ok ? "var(--bs-accent)" : "var(--bs-secondary)" }}>{anchorCompare}</span>
          {anchorSuggestion ? (
            <button type="button" className="w-fit rounded-md px-2 py-1" style={{ background: "var(--bs-cta)", color: "var(--bs-cta-text)" }} onClick={() => setAnchor(String(anchorSuggestion.amount))}>
              {anchorSuggestion.label}
            </button>
          ) : null}
        </label>
        <p className="ml-auto">격리 {quarantined}</p>
      </footer>
    </section>
  );
}

function CellEditor({
  column,
  raw,
  issue,
  roster,
  rosterId,
  onRaw,
  onKey,
  onCommit,
  onConfirm,
}: {
  column: TableColumn;
  raw: string;
  issue: CellIssue | null;
  roster: readonly EmailRosterEntry[];
  rosterId: string;
  onRaw: (raw: string) => void;
  onKey: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onCommit: (raw: string) => void;
  onConfirm: (amount: number) => void;
}) {
  const fieldStyle = { borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" };
  const suggestion = issue?.suggestedKrw !== undefined && issue.confirmLabel ? { amount: issue.suggestedKrw, label: issue.confirmLabel } : null;
  return (
    <div className="flex flex-col gap-1">
      {column.columnType === "select" ? (
        <select aria-label={column.title} className="rounded-md border px-2 py-1" style={fieldStyle} value={column.options.includes(raw) ? raw : ""} onChange={(event) => { onRaw(event.target.value); if (column.options.includes(event.target.value)) onCommit(event.target.value); }} onKeyDown={onKey}>
          <option value="">선택</option>
          {column.options.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      ) : (
        <input
          aria-label={column.title}
          className="w-full rounded-md border px-2 py-1"
          style={fieldStyle}
          value={raw}
          list={column.columnType === "email" && roster.length > 0 ? rosterId : undefined}
          inputMode={column.columnType === "krw" || column.columnType === "number" ? "numeric" : "text"}
          onChange={(event) => onRaw(event.target.value)}
          onKeyDown={onKey}
          autoFocus
        />
      )}
      {column.columnType === "email" && roster.length > 0 ? (
        <datalist id={rosterId}>
          {roster.map((entry) => <option key={entry.email} value={entry.email}>{entry.label}</option>)}
        </datalist>
      ) : null}
      {issue ? <p style={{ color: "var(--bs-accent)" }}>{issue.message}</p> : null}
      {suggestion ? (
        <button type="button" className="w-fit rounded-md px-2 py-1" style={{ background: "var(--bs-cta)", color: "var(--bs-cta-text)" }} onClick={() => onConfirm(suggestion.amount)}>
          {suggestion.label}
        </button>
      ) : null}
    </div>
  );
}
