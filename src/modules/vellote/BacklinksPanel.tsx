import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { deriveLinks } from "./links";
import type { BacklinkRef, LinkSource } from "./types";

export type BacklinksPanelProps = {
  documentUri: string;
  sources: readonly LinkSource[];
  onJumpToTarget: (ref: BacklinkRef) => void;
  defaultOpen?: boolean;
};

const SOURCE_KIND_LABELS: Record<string, string> = {
  page: '문서',
  note: '노트',
  chat: '대화',
  document: '파일',
  webpage: '웹페이지',
  mediaPost: '미디어',
  image: '이미지',
  group: '그룹',
};

function sourceKindLabel(kind: string): string {
  return SOURCE_KIND_LABELS[kind] ?? kind;
}

export function BacklinksPanel({ documentUri, sources, onJumpToTarget, defaultOpen = false }: BacklinksPanelProps) {
  const [open, setOpen] = useState(defaultOpen);
  const refs = useMemo(() => deriveLinks(sources).backlinks[documentUri] ?? [], [documentUri, sources]);

  return (
    <footer className="border-t text-[13px]" style={{ borderColor: "var(--bs-border)", background: "var(--bs-card)", color: "var(--bs-ink)" }}>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        {open ? <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />}
        <span>이 문서를 참조하는 노드 {refs.length}</span>
      </button>
      {open ? (
        refs.length === 0 ? (
          <p className="px-3 pb-3" style={{ color: "var(--bs-muted)" }}>참조가 없습니다.</p>
        ) : (
          <ul className="flex flex-col gap-1 px-3 pb-3">
            {refs.map((ref) => (
              <li key={`${ref.sourceKind}:${ref.sourceId}:${ref.label ?? ""}:${ref.targetUri}`}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left"
                  style={{ borderColor: "var(--bs-border)", background: "var(--bs-well)" }}
                  onClick={() => onJumpToTarget(ref)}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{ref.sourceTitle || ref.sourceId}</span>
                    {ref.label ? <span className="block truncate" style={{ color: "var(--bs-secondary)" }}>{ref.label}</span> : null}
                  </span>
                  <span className="shrink-0 rounded-full px-2 py-0.5" style={{ background: "var(--bs-card)", color: "var(--bs-secondary)" }}>{sourceKindLabel(ref.sourceKind)}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </footer>
  );
}
