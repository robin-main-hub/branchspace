import { describe, expect, it } from "vitest";
import { deriveLinks } from "../links";
import { krwConfirmLabel, moveRowToLane, projectKanban, summarizeKrwInputs, validateCell } from "../table-model";
import { COLUMN_TYPES, KANBAN_UNASSIGNED, type ColumnType, type TableColumn, type TableRow, type TableSchema } from "../types";

const status: TableColumn = { id: "status", title: "상태", columnType: "select", options: ["대기", "진행"] };
const amount: TableColumn = { id: "amount", title: "금액", columnType: "krw", options: [] };

function schema(): TableSchema {
  return {
    id: "tbl1",
    title: "작업",
    columns: [status, { id: "name", title: "이름", columnType: "text", options: [] }, amount],
    revision: 1,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

function row(id: string, lane?: string): TableRow {
  return {
    id,
    cells: lane ? { status: { type: "select", value: lane } } : {},
    revision: 1,
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

describe("vellote ui projections", () => {
  it("groups kanban lanes in option order and moves cards without a people column", () => {
    const rows = [row("b", "진행"), row("a", "진행"), row("c"), row("d", "없는값"), row("e", "대기")];
    const projection = projectKanban(schema(), rows);
    expect(projection).not.toBeNull();
    expect(projection?.groups.map((group) => group.key)).toEqual(["대기", "진행", KANBAN_UNASSIGNED]);
    expect(projection?.groups[1]?.rows.map((item) => item.id)).toEqual(["a", "b"]);
    expect(projection?.groups[2]?.rows.map((item) => item.id)).toEqual(["c", "d"]);

    const moved = moveRowToLane(row("c"), "status", "진행", "2026-11-30T01:00:00.000Z");
    expect(moved.cells.status).toEqual({ type: "select", value: "진행" });
    expect(moved.revision).toBe(2);
    const cleared = moveRowToLane(moved, "status", KANBAN_UNASSIGNED, "2026-11-30T02:00:00.000Z");
    expect(cleared.cells.status).toBeUndefined();
    expect(COLUMN_TYPES).not.toContain("people");
    const people: Extract<ColumnType, "people"> extends never ? true : false = true;
    expect(people).toBe(true);
  });

  it("rejects silent KRW conversion and sums only checked integers", () => {
    const rejected = summarizeKrwInputs([
      { rowId: "decimal", raw: "1.25" },
      { rowId: "short", raw: "5,895만" },
    ]);
    expect(rejected.included).toBe(0);
    expect(rejected.sum).toBe(0n);
    expect(rejected.sum).not.toBe(58950000n);
    expect(rejected.issues.find((issue) => issue.rowId === "decimal")?.reason).toBe("decimal_not_allowed");
    const shorthand = rejected.issues.find((issue) => issue.rowId === "short");
    expect(shorthand?.confirmLabel).toBe("58,950,000으로 바꾸기");
    expect(krwConfirmLabel(58950000)).toBe("58,950,000으로 바꾸기");
    expect(validateCell(amount, "5,895만", "short").ok).toBe(false);

    const added = summarizeKrwInputs([
      { rowId: "a", raw: "1000" },
      { rowId: "b", raw: "2000" },
    ]);
    expect(added.sum).toBe(3000n);

    const overflow = summarizeKrwInputs([
      { rowId: "max", raw: "9223372036854775807" },
      { rowId: "one", raw: "1" },
    ]);
    expect(overflow.sum).toBeNull();
    expect(overflow.overflow).toBe(true);
  });

  it("matches the Rust typed-link derivation", () => {
    const text = "See [Spec](page://abc) and node://xyz plus table://tbl1#row9. Also [Node A](node://n1).";
    const index = deriveLinks([{ kind: "canvas", id: "c1", title: "Board", text }]);
    expect(index.forward.map((link) => link.targetUri)).toEqual([
      "node://n1",
      "node://xyz",
      "page://abc",
      "table://tbl1#row9",
    ]);
    expect(index.forward.filter((link) => link.targetUri === "page://abc")).toHaveLength(1);
    expect(index.backlinks["page://abc"]?.[0]?.label).toBe("Spec");
    expect(index.backlinks["page://abc"]?.[0]?.sourceId).toBe("c1");
    expect(index.backlinks["table://tbl1#row9"]).toBeDefined();

    const first = { kind: "page", id: "p2", title: "Later", text: "node://n9 and [T](table://t1#r1)" };
    const second = { kind: "node", id: "n0", title: "Earlier", text: "[Later](page://p2) node://n9" };
    const forward = deriveLinks([first, second]);
    const reversed = deriveLinks([second, first]);
    expect(forward).toEqual(reversed);
    expect(forward.backlinks["node://n9"]?.map((link) => link.sourceId)).toEqual(["n0", "p2"]);

    const plain = deriveLinks([{ kind: "page", id: "p", title: "P", text: "https://example.com table://only-id page://ok" }]);
    expect(plain.forward.map((link) => link.targetUri)).toEqual(["page://ok"]);
  });
});
