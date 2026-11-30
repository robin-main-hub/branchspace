import { parseKrwInput } from "../../lib/krw-parse";
import {
  KANBAN_UNASSIGNED,
  type CellValue,
  type ColumnType,
  type KanbanProjection,
  type TableColumn,
  type TableRow,
  type TableSchema,
} from "./types";

export const I64_MAX = 9223372036854775807n;
export const I64_MIN = -9223372036854775808n;

export type CellIssue = {
  rowId: string;
  columnId: string;
  reason: string;
  message: string;
  suggestedKrw?: number;
  confirmLabel?: string;
};

export type CellValidation =
  | { ok: true; value: CellValue }
  | { ok: false; issue: CellIssue };

export type KrwSumReport = {
  sum: bigint | null;
  included: number;
  quarantined: number;
  overflow: boolean;
  issues: readonly CellIssue[];
};

const ISSUE_ROW = "cell";

export function isColumnType(value: string): value is ColumnType {
  return value === "text" || value === "number" || value === "krw" || value === "date" || value === "select" || value === "email" || value === "link";
}

export function formatKrwBigint(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}`;
}

export function krwConfirmLabel(suggestedKrw: number): string {
  return `${formatKrwBigint(BigInt(suggestedKrw))}으로 바꾸기`;
}

export function checkedAddBigInt(left: bigint, right: bigint): bigint | null {
  const sum = left + right;
  if (sum > I64_MAX || sum < I64_MIN) return null;
  return sum;
}

function issue(columnId: string, rowId: string, reason: string, message: string, extra?: Pick<CellIssue, "suggestedKrw" | "confirmLabel">): CellIssue {
  return { columnId, rowId, reason, message, ...extra };
}

function validEmail(raw: string): boolean {
  if ([...raw].some((ch) => /\s/u.test(ch))) return false;
  const parts = raw.split("@");
  if (parts.length !== 2) return false;
  const local = parts[0] ?? "";
  const domain = parts[1] ?? "";
  if (!local || !domain) return false;
  return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
}

function validDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseStrictInteger(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (trimmed.includes(".") || trimmed.includes("e") || trimmed.includes("E")) return null;
  const digits = trimmed.replace(/,/g, "");
  if (!/^[+-]?\d+$/.test(digits)) return null;
  return BigInt(digits);
}

export function cellToRaw(value: CellValue | undefined): string {
  if (!value) return "";
  switch (value.type) {
    case "text":
    case "date":
    case "select":
    case "email":
    case "link":
      return value.value;
    case "number":
    case "krw":
      return value.value.toString();
    default: {
      const neverValue: never = value;
      return neverValue;
    }
  }
}

export function validateCell(column: TableColumn, raw: string, rowId = ISSUE_ROW): CellValidation {
  switch (column.columnType) {
    case "text":
      return { ok: true, value: { type: "text", value: raw } };
    case "number": {
      const trimmed = raw.trim();
      if (trimmed.includes("만") || trimmed.includes("억")) {
        return { ok: false, issue: issue(column.id, rowId, "shorthand_not_allowed", "만/억 축약은 숫자 열에 쓸 수 없습니다.") };
      }
      if (trimmed.includes(".") || trimmed.includes("e") || trimmed.includes("E")) {
        return { ok: false, issue: issue(column.id, rowId, "decimal_not_allowed", "소수와 지수는 허용하지 않습니다.") };
      }
      const parsed = parseStrictInteger(trimmed);
      if (parsed === null || parsed > I64_MAX || parsed < I64_MIN) {
        return { ok: false, issue: issue(column.id, rowId, "invalid_number", "정수로 읽지 못했습니다.") };
      }
      return { ok: true, value: { type: "number", value: parsed } };
    }
    case "krw": {
      const parsed = parseKrwInput(raw);
      if (!parsed.ok) {
        const suggestedKrw = parsed.reason === "shorthand_not_allowed" ? parsed.suggestedKrw : undefined;
        return {
          ok: false,
          issue: issue(column.id, rowId, parsed.reason, parsed.message, suggestedKrw === undefined ? undefined : { suggestedKrw, confirmLabel: krwConfirmLabel(suggestedKrw) }),
        };
      }
      if (parsed.krw > I64_MAX || parsed.krw < I64_MIN) {
        return { ok: false, issue: issue(column.id, rowId, "overflow", "원 단위 정수가 허용 범위를 넘습니다.") };
      }
      return { ok: true, value: { type: "krw", value: parsed.krw } };
    }
    case "date":
      if (!validDate(raw)) return { ok: false, issue: issue(column.id, rowId, "invalid_date", "날짜는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.") };
      return { ok: true, value: { type: "date", value: raw.trim() } };
    case "select":
      if (!column.options.includes(raw)) return { ok: false, issue: issue(column.id, rowId, "invalid_select", "선택 목록에 없는 값입니다.") };
      return { ok: true, value: { type: "select", value: raw } };
    case "email":
      if (!validEmail(raw)) return { ok: false, issue: issue(column.id, rowId, "invalid_email", "이메일 주소로 읽지 못했습니다.") };
      return { ok: true, value: { type: "email", value: raw } };
    case "link":
      if ([...raw].some((ch) => /\s/u.test(ch)) || !raw.includes("://")) {
        return { ok: false, issue: issue(column.id, rowId, "invalid_link", "공백 없는 링크여야 합니다.") };
      }
      return { ok: true, value: { type: "link", value: raw } };
    default: {
      const neverType: never = column.columnType;
      return { ok: false, issue: issue(column.id, rowId, "invalid_type", `지원하지 않는 열입니다: ${neverType}`) };
    }
  }
}

export function summarizeKrwInputs(cells: readonly { rowId: string; columnId?: string; raw: string }[], columnId = "krw"): KrwSumReport {
  let sum = 0n;
  let included = 0;
  let overflow = false;
  const issues: CellIssue[] = [];
  for (const cell of cells) {
    const column: TableColumn = { id: cell.columnId ?? columnId, title: "금액", columnType: "krw", options: [] };
    const validated = validateCell(column, cell.raw, cell.rowId);
    if (!validated.ok) {
      issues.push(validated.issue);
      continue;
    }
    if (validated.value.type !== "krw") continue;
    const next = checkedAddBigInt(sum, validated.value.value);
    if (next === null) {
      overflow = true;
      issues.push(issue(column.id, cell.rowId, "overflow", "KRW 합계가 허용 범위를 넘습니다."));
      continue;
    }
    sum = next;
    included += 1;
  }
  return {
    sum: overflow ? null : sum,
    included,
    quarantined: issues.length,
    overflow,
    issues,
  };
}

export function firstSelectColumn(schema: TableSchema): TableColumn | null {
  return schema.columns.find((column) => column.columnType === "select") ?? null;
}

function selectValue(row: TableRow, columnId: string): string | null {
  const value = row.cells[columnId];
  return value?.type === "select" ? value.value : null;
}

export function projectKanban(schema: TableSchema, rows: readonly TableRow[], selectColumnId?: string): KanbanProjection | null {
  const column = selectColumnId
    ? schema.columns.find((item) => item.id === selectColumnId && item.columnType === "select")
    : firstSelectColumn(schema);
  if (!column) return null;
  const groups = column.options.map((option) => ({
    key: option,
    rows: rows
      .filter((row) => selectValue(row, column.id) === option)
      .slice()
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  }));
  const unassigned = rows
    .filter((row) => {
      const value = selectValue(row, column.id);
      return value === null || !column.options.includes(value);
    })
    .slice()
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  groups.push({ key: KANBAN_UNASSIGNED, rows: unassigned });
  return { tableId: schema.id, selectColumnId: column.id, groups };
}

function bumpRevision(revision: number): number | null {
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  const next = revision + 1;
  return Number.isSafeInteger(next) ? next : null;
}

export function moveRowToLane(row: TableRow, columnId: string, laneKey: string, now: string): TableRow {
  const current = selectValue(row, columnId);
  const alreadyThere = laneKey === KANBAN_UNASSIGNED ? current === null : current === laneKey;
  if (alreadyThere) return row;
  const revision = bumpRevision(row.revision);
  if (revision === null) return row;
  const cells = { ...row.cells };
  if (laneKey === KANBAN_UNASSIGNED) delete cells[columnId];
  else cells[columnId] = { type: "select", value: laneKey };
  return { ...row, cells, revision, updatedAt: now };
}

export function createId(prefix: string): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

export function createRow(now: string, provenance?: string): TableRow {
  return {
    id: createId("row"),
    cells: {},
    revision: 1,
    updatedAt: now,
    ...(provenance ? { provenance } : {}),
  };
}

export function createColumn(title: string, columnType: ColumnType, options: readonly string[] = []): TableColumn | { error: string } {
  const trimmed = title.trim();
  if (!trimmed) return { error: "열 이름이 필요합니다." };
  if (!isColumnType(columnType)) return { error: "지원하지 않는 열 형식입니다." };
  if (columnType === "select" && options.length === 0) return { error: "선택 열에는 옵션이 필요합니다." };
  return { id: createId("col"), title: trimmed, columnType, options: [...options] };
}

function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function buildCsv(schema: TableSchema, rows: readonly TableRow[]): string {
  const header = schema.columns.map((column) => csvCell(column.title)).join(",");
  const body = rows.map((row) => schema.columns.map((column) => csvCell(cellToRaw(row.cells[column.id]))).join(","));
  return [header, ...body].join("\n");
}

export function rowLabel(schema: TableSchema, row: TableRow): string {
  const text = schema.columns.find((column) => column.columnType === "text");
  const value = text ? row.cells[text.id] : undefined;
  if (value?.type === "text" && value.value.trim()) return value.value.trim();
  return row.id;
}

export function laneLabel(key: string): string {
  return key === KANBAN_UNASSIGNED ? "미배정" : key;
}
