import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { registerCommands, searchCommands, type CommandCategory, type CommandItem, type CommandScope } from "../../lib/commands/registry";
import { useBoardStore } from '../../store/board-store';
import { isImeConfirm } from "../../lib/ime";

export type CommandPaletteOverlayProps = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  scope?: CommandScope;
  onExecute?: (command: CommandItem) => void;
};


function categoryLabel(category: CommandCategory): string {
  switch (category) {
    case "canvas":
      return "캔버스";
    case "vellote":
      return "문서 · 표";
    case "ai":
      return "AI";
    case "sync":
      return "동기화";
    default: {
      const neverCategory: never = category;
      return neverCategory;
    }
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

export function CommandPaletteOverlay({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  scope,
  onExecute,
}: CommandPaletteOverlayProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const executeRef = useRef(onExecute);
  executeRef.current = onExecute;

  function setOpen(next: boolean) {
    onOpenChange?.(next);
    if (openProp === undefined) setUncontrolledOpen(next);
  }

  useEffect(() => {
    return registerCommands([{
      id: 'board.markdown-export', title: '보드 마크다운 내보내기', category: 'canvas',
      keywords: ['markdown', 'export', 'share', '내보내기'],
      available: () => useBoardStore.getState().document !== null,
      run: () => useBoardStore.getState().setShareOpen(true),
    }]);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen(!open);
        return;
      }
      if (event.key === "/" && !meta && !event.altKey && !open && !isEditableTarget(event.target)) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, openProp]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    setRunError(null);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const hits = useMemo(() => (open ? searchCommands(query, scope) : []), [open, query, scope]);
  const selected = Math.min(active, Math.max(0, hits.length - 1));

  function runSelected() {
    const hit = hits[selected];
    if (!hit) return;
    try {
      const result = hit.command.run();
      if (result instanceof Promise) void result;
      executeRef.current?.(hit.command);
      setOpen(false);
    } catch {
      setRunError("명령을 실행하지 못했습니다.");
    }
  }

  function onInputKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (isImeConfirm(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((current) => Math.min(current + 1, Math.max(0, hits.length - 1)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((current) => Math.max(0, current - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      runSelected();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]" style={{ background: "rgba(24, 24, 27, 0.28)" }} onMouseDown={() => setOpen(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="명령"
        className="w-full max-w-xl overflow-hidden rounded-2xl border shadow-lg"
        style={{ background: "var(--bs-card)", borderColor: "var(--bs-border)", color: "var(--bs-ink)" }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b px-3" style={{ borderColor: "var(--bs-border)" }}>
          <Search size={16} strokeWidth={1.75} aria-hidden="true" />
          <input
            ref={inputRef}
            aria-label="명령 검색"
            className="h-11 w-full bg-transparent outline-none"
            placeholder="명령 검색"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKey}
          />
          <button type="button" aria-label="닫기" onClick={() => setOpen(false)}>
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>
        <ul className="max-h-80 overflow-auto p-1" role="listbox" aria-label="명령 목록">
          {hits.length === 0 ? (
            <li className="px-3 py-6" style={{ color: "var(--bs-muted)" }}>일치하는 명령이 없습니다.</li>
          ) : (
            hits.map((hit, index) => (
              <li key={hit.command.id} role="option" aria-selected={index === selected}>
                <button
                  type="button"
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left"
                  style={{ background: index === selected ? "var(--bs-well)" : "transparent" }}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => {
                    setActive(index);
                    try {
                      const result = hit.command.run();
                      if (result instanceof Promise) void result;
                      executeRef.current?.(hit.command);
                      setOpen(false);
                    } catch {
                      setRunError("명령을 실행하지 못했습니다.");
                    }
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{hit.command.title}</span>
                    {hit.command.subtitle ? <span className="block truncate" style={{ color: "var(--bs-secondary)" }}>{hit.command.subtitle}</span> : null}
                  </span>
                  <span className="shrink-0 rounded-full px-2 py-0.5 text-[12px]" style={{ background: "var(--bs-card)", color: "var(--bs-accent)", border: "1px solid var(--bs-border)" }}>
                    {categoryLabel(hit.command.category)}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
        <footer className="flex items-center justify-between border-t px-3 py-2 text-[12px]" style={{ borderColor: "var(--bs-border)", color: "var(--bs-muted)" }}>
          <span>↑↓ 이동 · Enter 실행 · Esc 닫기</span>
          {runError ? <span style={{ color: "var(--bs-accent)" }}>{runError}</span> : null}
        </footer>
      </div>
    </div>
  );
}
