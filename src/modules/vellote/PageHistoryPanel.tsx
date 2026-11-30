import { useEffect, useMemo, useState } from "react";
import { History, RotateCcw } from "lucide-react";
import { diffLines, previewRestore, restoreRequest, revisionPoints } from "./history";
import type { PageRestoreRequest, VellotePage } from "./types";

export type PageHistoryPanelProps = {
  page: VellotePage;
  onRestore?: (request: PageRestoreRequest, preview: VellotePage) => void;
  now?: () => string;
};

function formatSavedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function PageHistoryPanel({ page, onRestore, now }: PageHistoryPanelProps) {
  const [localPage, setLocalPage] = useState(page);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLocalPage(page);
    setError(null);
  }, [page]);

  const points = useMemo(() => revisionPoints(localPage), [localPage]);
  const selectedIndex = Math.min(index, Math.max(0, points.length - 1));
  const selected = points[selectedIndex];
  const diff = useMemo(
    () => (selected ? diffLines(localPage.markdown, selected.markdown) : []),
    [localPage.markdown, selected],
  );
  const atCurrent = selected?.revision === localPage.revision;

  useEffect(() => {
    setIndex(Math.max(0, points.length - 1));
  }, [localPage.pageId, localPage.revision, points.length]);

  function restore() {
    if (!selected) return;
    const operationId = globalThis.crypto.randomUUID();
    const savedAt = now ? now() : new Date().toISOString();
    const preview = previewRestore(localPage, selected.revision, savedAt, operationId);
    if ("error" in preview) {
      setError(preview.error === "not_found" ? "그 시점을 찾지 못했습니다." : "리비전 번호를 더 늘릴 수 없습니다.");
      return;
    }
    const request = restoreRequest(localPage, selected.revision, operationId);
    setLocalPage(preview);
    setError(null);
    onRestore?.(request, preview);
  }

  return (
    <section className="flex flex-col gap-3 rounded-2xl border p-3 text-[13px]" style={{ background: "var(--bs-card)", borderColor: "var(--bs-border)", color: "var(--bs-ink)" }}>
      <header className="flex items-center gap-2">
        <History size={16} strokeWidth={1.75} aria-hidden="true" />
        <h2 className="font-medium">기록</h2>
      </header>
      <p style={{ color: "var(--bs-secondary)" }}>이 시점으로 새 리비전을 만듭니다. 기존 기록은 덮어쓰지 않습니다.</p>
      {selected ? (
        <>
          <label className="flex flex-col gap-1" style={{ color: "var(--bs-secondary)" }}>
            시점
            <input
              type="range"
              min={0}
              max={Math.max(0, points.length - 1)}
              value={selectedIndex}
              aria-valuetext={`리비전 ${selected.revision}`}
              onChange={(event) => setIndex(Number(event.target.value))}
            />
          </label>
          <ol className="flex max-h-40 flex-col gap-1 overflow-auto">
            {points.map((point, pointIndex) => (
              <li key={`${point.revision}:${point.operationId}`}>
                <button type="button" className="w-full rounded-lg border px-2 py-1.5 text-left" style={{ borderColor: pointIndex === selectedIndex ? "var(--bs-accent)" : "var(--bs-border)", background: "var(--bs-well)" }} onClick={() => setIndex(pointIndex)}>
                  <span className="block">{formatSavedAt(point.savedAt)} · {point.author ?? "작성자 없음"}</span>
                  <span className="block truncate" style={{ color: "var(--bs-secondary)" }}>{point.excerpt}</span>
                </button>
              </li>
            ))}
          </ol>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--bs-border)", background: "var(--bs-well)" }}>
            <p className="mb-1" style={{ color: "var(--bs-muted)" }}>현재 본문과 선택한 시점의 차이</p>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[12px]">
              {diff.slice(0, 80).map((line, lineIndex) => (
                <div key={`${line.kind}:${lineIndex}:${line.text}`} style={{ color: line.kind === "same" ? "var(--bs-muted)" : line.kind === "remove" ? "var(--bs-accent)" : "var(--bs-ink)" }}>
                  {line.kind === "add" ? "+ " : line.kind === "remove" ? "− " : "  "}
                  {line.text || " "}
                </div>
              ))}
            </pre>
            {diff.length > 80 ? <p style={{ color: "var(--bs-muted)" }}>나머지 {diff.length - 80}줄은 접혀 있습니다.</p> : null}
          </div>
          <button type="button" className="inline-flex w-fit items-center gap-1 rounded-lg px-3 py-1.5 disabled:opacity-50" style={{ background: "var(--bs-cta)", color: "var(--bs-cta-text)" }} disabled={atCurrent} onClick={restore}>
            <RotateCcw size={15} strokeWidth={1.75} aria-hidden="true" />
            이 시점으로 새 리비전 복원
          </button>
          {atCurrent ? <p style={{ color: "var(--bs-muted)" }}>현재 시점입니다. 이전 시점을 고르면 새 리비전이 추가됩니다.</p> : null}
          {error ? <p style={{ color: "var(--bs-accent)" }}>{error}</p> : null}
        </>
      ) : (
        <p style={{ color: "var(--bs-muted)" }}>저장된 시점이 없습니다.</p>
      )}
    </section>
  );
}
