import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowUp, ChevronDown, Copy, Plus, Search, Square } from 'lucide-react';
import type { AppConfig, ApprovalDecision, BoardNode, ChatMessage, ModelConfig } from '../lib/bindings';
import { uniqueBoardName } from '../lib/board-names';
import { isImeConfirm } from '../lib/ime';
import { SafeMarkdown } from '../components/chat/MessageItem';
import {
  api,
  type BoardSummary,
  type CatalogModel,
  type ModelGroup,
  type PendingApproval,
  type QuickSaveResult,
} from '../lib/api';
import { useBoardStore } from '../store/board-store';
import { useSettingsStore } from '../store/settings-store';

const icon = { strokeWidth: 1.75, size: 15 } as const;

type Mode = 'compose' | 'answer' | 'saved';

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);
}

function safeName(text: string, fallback: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  const cleaned = line.replace(/[/:\u0000-\u001f]/g, ' ').trim().slice(0, 80);
  return cleaned || fallback;
}

function autoModel(config: AppConfig): ModelConfig {
  return (
    config.defaultChatModel ?? {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
    }
  );
}

function configuredModels(config: AppConfig, groups: ModelGroup[]): CatalogModel[] {
  const summary = new Map(config.providerSummaries.map((item) => [item.id, item]));
  const allowed = new Set(
    config.providers
      .filter((provider) => {
        if (!provider.enabled) return false;
        if (provider.kind === 'ollama') return true;
        return summary.get(provider.id)?.hasCredential === true;
      })
      .map((provider) => provider.id),
  );
  for (const agent of config.cliAgents) {
    if (!agent.installed) continue;
    if (agent.agent === 'claudeCode') allowed.add('claude-code');
    if (agent.agent === 'codex') allowed.add('codex');
  }
  return groups.flatMap((group) => (allowed.has(group.id) ? group.models : []));
}

function encode(model: CatalogModel): string {
  return `${model.providerId}\t${model.modelId}`;
}

function approvalPreview(input: PendingApproval['input']): string {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  return (text ?? '').slice(0, 80);
}

function reconcileApprovals(
  current: PendingApproval[],
  pending: PendingApproval[],
  target: QuickSaveResult | null,
): PendingApproval[] {
  const pendingIds = new Set(pending.map((item) => item.approvalId));
  const kept = current.filter((item) => pendingIds.has(item.approvalId));
  if (!target) return kept;
  const extras = pending.filter(
    (item) =>
      item.boardId === target.boardId &&
      item.nodeId === target.nodeId &&
      !kept.some((existing) => existing.approvalId === item.approvalId),
  );
  return [...kept, ...extras];
}

const LAST_BOARD_KEY = 'branchspace.lastBoardId';

function boardLabel(board: BoardSummary): string {
  return board.folder ? `${board.folder} / ${board.name}` : board.name;
}

export function defaultBoardActiveIndex(query: string, matchCount: number): number {
  if (query.trim().length > 0 && matchCount > 0) return 1;
  return 0;
}

export interface QuickComposeSnapshot {
  mode: Mode;
  text: string;
  answer: string;
  saved: QuickSaveResult | null;
}

export function initialQuickComposeState(): QuickComposeSnapshot {
  return { mode: 'compose', text: '', answer: '', saved: null };
}

function preferredBoardId(boards: BoardSummary[]): string {
  let saved = '';
  try {
    saved = localStorage.getItem(LAST_BOARD_KEY) ?? '';
  } catch {
    saved = '';
  }
  const active = useBoardStore.getState().document?.id ?? '';
  for (const candidate of [saved, active]) {
    if (candidate && boards.some((board) => board.id === candidate)) return candidate;
  }
  return 'new';
}

function BoardPicker({ boards, value, onChange }: { boards: BoardSummary[]; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = value === 'new' ? null : boards.find((board) => board.id === value);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return boards;
    return boards.filter((board) => boardLabel(board).toLowerCase().includes(needle));
  }, [boards, query]);
  const options = useMemo(() => ['new', ...filtered.map((board) => board.id)], [filtered]);

  useEffect(() => {
    if (open) setActiveIndex(defaultBoardActiveIndex(query, filtered.length));
  }, [open, query, filtered.length]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent): void {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  function choose(id: string): void {
    onChange(id);
    setOpen(false);
    setQuery('');
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (isImeConfirm(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => Math.min(options.length - 1, index + 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const id = options[activeIndex];
      if (id) choose(id);
    }
  }

  return (
    <div ref={rootRef} className="relative max-w-[280px]">
      <button
        type="button"
        aria-label="대상 보드"
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex max-w-full items-center gap-1 truncate bg-transparent outline-none"
        style={{ color: 'var(--bs-secondary)' }}
        onClick={() => setOpen((next) => !next)}
      >
        <span className="truncate">{current ? boardLabel(current) : '새 캔버스'}</span>
        <ChevronDown strokeWidth={1.75} size={13} />
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-20 mt-1 w-64 rounded-xl p-1.5" style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', boxShadow: 'var(--bs-node-shadow)' }}>
          <div className="mb-1 flex items-center gap-1 rounded-lg px-2" style={{ background: 'var(--bs-well)' }}>
            <Search strokeWidth={1.75} size={13} style={{ color: 'var(--bs-muted)' }} />
            <input
              autoFocus
              aria-label="보드 검색"
              className="min-w-0 flex-1 bg-transparent py-1 outline-none"
              placeholder="보드 검색"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
            />
          </div>
          <ul role="listbox" aria-label="보드" className="max-h-40 overflow-auto">
            <li>
              <button type="button" role="option" aria-selected={value === 'new'} className="w-full rounded-lg px-2 py-1 text-left" style={{ background: value === 'new' || activeIndex === 0 ? 'var(--bs-well)' : 'transparent' }} onClick={() => choose('new')}>
                새 캔버스
              </button>
            </li>
            {filtered.map((board, index) => (
              <li key={board.id}>
                <button type="button" role="option" aria-selected={value === board.id} className="w-full truncate rounded-lg px-2 py-1 text-left" style={{ background: value === board.id || activeIndex === index + 1 ? 'var(--bs-well)' : 'transparent' }} onClick={() => choose(board.id)}>
                  {boardLabel(board)}
                </button>
              </li>
            ))}
            {filtered.length === 0 ? <li className="px-2 py-1" style={{ color: 'var(--bs-muted)' }}>보드를 찾을 수 없습니다.</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export function QuickWindowApp() {
  const config = useSettingsStore((state) => state.config);
  const groups = useSettingsStore((state) => state.modelGroups);
  const load = useSettingsStore((state) => state.load);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [target, setTarget] = useState('new');
  const [modelKey, setModelKey] = useState('auto');
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState('');
  const [mode, setMode] = useState<Mode>('compose');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<QuickSaveResult | null>(null);
  const [opened, setOpened] = useState<QuickSaveResult | null>(null);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const targetRef = useRef<QuickSaveResult | null>(null);
  const targetReadyRef = useRef(false);
  const targetTouchedRef = useRef(false);
  const busyRef = useRef(false);
  const modeRef = useRef<Mode>(mode);

  const models = useMemo(() => configuredModels(config, groups), [config, groups]);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    if (target === 'new') return;
    try {
      localStorage.setItem(LAST_BOARD_KEY, target);
    } catch {
      // Storage may be unavailable; the picker still works for this session.
    }
  }, [target]);

  useEffect(() => {
    void load();
    void api.boardList().then((next) => {
      setBoards(next);
      if (!targetReadyRef.current) {
        targetReadyRef.current = true;
        setTarget(preferredBoardId(next));
      }
    }).catch(() => setBoards([]));
    areaRef.current?.focus();
  }, [load]);

  useEffect(() => {
    function onFocus(): void {
      void api.boardList().then((next) => {
        setBoards(next);
        if (busyRef.current || modeRef.current === 'answer') return;
        if (targetTouchedRef.current) return;
        setTarget(preferredBoardId(next));
      }).catch(() => undefined);
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    let stop = (): void => undefined;
    let alive = true;
    void api.onApprovalsChanged(() => {
      void api.approvalsListPending().then((pending) => {
        if (!alive) return;
        const target = targetRef.current;
        setApprovals((current) => reconcileApprovals(current, pending, target));
      });
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let blurred = false;

    function cancelTimer(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
    function scheduleRecheck(): void {
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        if (blurred && !document.hasFocus()) void api.quickWindowHide();
      }, 250);
    }
    function onInteract(): void {
      blurred = !document.hasFocus();
      scheduleRecheck();
    }
    function onBlur(): void {
      blurred = true;
      scheduleRecheck();
    }
    function onWindowFocus(): void {
      blurred = false;
      cancelTimer();
    }
    window.addEventListener('pointerdown', onInteract, true);
    window.addEventListener('pointerup', onInteract, true);
    window.addEventListener('pointercancel', onInteract, true);
    window.addEventListener('focusin', onInteract, true);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      cancelTimer();
      window.removeEventListener('pointerdown', onInteract, true);
      window.removeEventListener('pointerup', onInteract, true);
      window.removeEventListener('pointercancel', onInteract, true);
      window.removeEventListener('focusin', onInteract, true);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  function chosenModel(): ModelConfig {
    if (modelKey === 'auto') return autoModel(useSettingsStore.getState().config);
    const match = models.find((model) => encode(model) === modelKey);
    if (!match) return autoModel(useSettingsStore.getState().config);
    return { providerId: match.providerId, modelId: match.modelId, displayName: match.displayName };
  }

  async function cancelActive(): Promise<void> {
    const scoped = targetRef.current;
    if (!scoped) return;
    try {
      const turns = await api.turnsListActive();
      await Promise.all(
        turns
          .filter((turn) => turn.boardId === scoped.boardId && turn.nodeId === scoped.nodeId)
          .map((turn) => api.chatCancel(turn.turnId)),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '취소하지 못했습니다');
    }
  }

  function openSelectedBoard(): void {
    const scoped = mode === 'saved' ? saved : opened;
    if (scoped && scoped.boardId === target) {
      void api.quickOpenBoard(scoped.boardId, scoped.nodeId);
      return;
    }
    if (target !== 'new') void api.quickOpenBoard(target);
  }

  const scopedResult = mode === 'saved' ? saved : opened;
  const openTarget = scopedResult && scopedResult.boardId === target ? scopedResult : null;

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (isImeConfirm(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        void api.quickWindowHide();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '.') {
        event.preventDefault();
        void cancelActive();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        openSelectedBoard();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  async function resolveBoard(name: string): Promise<string> {
    if (target !== 'new') return target;
    const existing = await api.boardList();
    setBoards(existing);
    const unique = uniqueBoardName(name, undefined, existing);
    const created = await api.boardCreate({ name: unique });
    setBoards(await api.boardList());
    return created.id;
  }

  async function saveNote(): Promise<boolean> {
    const body = text.trim();
    if (!body || busy) return false;
    setBusy(true);
    setError('');
    try {
      let result: QuickSaveResult;
      if (target === 'new') {
        // "New canvas" must mint a fresh board; never append to the shared
        // Quick captures board.
        const existing = await api.boardList();
        setBoards(existing);
        const created = await api.boardCreate({ name: uniqueBoardName(safeName(body, '빠른 메모'), undefined, existing) });
        const blank = await api.boardLoad(created.id);
        const noteId = newId('n');
        const savedBoard = await api.boardSave(
          {
            ...blank,
            nodes: [
              ...blank.nodes,
              {
                id: noteId,
                type: 'note',
                position: { x: 120, y: 120 },
                width: 340,
                height: 460,
                data: { kind: 'note', markdown: body, size: 'portrait', version: 1 },
              },
            ],
          },
          blank.revision,
        );
        result = { boardId: savedBoard.id, nodeId: noteId };
      } else {
        const document = await api.boardLoad(target);
        const nodeId = newId('n');
        const savedBoard = await api.boardSave(
          {
            ...document,
            nodes: [
              ...document.nodes,
              {
                id: nodeId,
                type: 'note',
                position: { x: 120 + document.nodes.length * 24, y: 120 },
                width: 340,
                height: 460,
                data: { kind: 'note', markdown: body, size: 'portrait', version: 1 },
              },
            ],
          },
          document.revision,
        );
        result = { boardId: savedBoard.id, nodeId };
      }
      setSaved(result);
      setMode('saved');
      setTarget(result.boardId);
      targetTouchedRef.current = true;
      try {
        setBoards(await api.boardList());
      } catch {
        // Save succeeded; a failed list refresh must not block auto-hide.
      }
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '노트를 저장하지 못했습니다');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function ask(): Promise<void> {
    const prompt = text.trim();
    if (!prompt || busy) return;
    setBusy(true);
    setError('');
    setAnswer('');
    setMode('answer');
    void api.quickWindowSetMode('answer');
    let seededBoardId: string | null = null;
    let seededNodeId: string | null = null;
    try {
      const model = chosenModel();
      const boardId = await resolveBoard(safeName(prompt, '빠른 질문'));
      setTarget(boardId);
      targetTouchedRef.current = true;
      const document = await api.boardLoad(boardId);
      const nodeId = newId('n');
      const user: ChatMessage = {
        id: newId('m'),
        role: 'user',
        parts: [{ kind: 'text', text: prompt }],
        createdAt: Date.now(),
        isStreaming: false,
      };
      const assistant: ChatMessage = {
        id: newId('m'),
        role: 'assistant',
        parts: [{ kind: 'text', text: '' }],
        createdAt: Date.now(),
        isStreaming: true,
      };
      const node: BoardNode = {
        id: nodeId,
        type: 'chat',
        position: { x: 80 + document.nodes.length * 28, y: 80 },
        width: 420,
        height: 560,
        data: {
          kind: 'chat',
          chatMode: 'chat',
          contextMode: 'isolated',
          isStreaming: true,
          title: safeName(prompt, '빠른 질문'),
          providerId: model.providerId,
          modelId: model.modelId,
          messages: [user, assistant],
        },
      };
      const seeded = await api.boardSave({ ...document, nodes: [...document.nodes, node] }, document.revision);
      seededBoardId = seeded.id;
      seededNodeId = nodeId;
      const openTarget = { boardId: seeded.id, nodeId };
      targetRef.current = openTarget;
      setOpened(openTarget);
      setApprovals([]);
      let streamed = '';
      await api.chatStream(
        {
          boardId: seeded.id,
          nodeId,
          text: prompt,
          model,
          chatMode: 'chat',
          contextMode: 'isolated',
          baseRevision: seeded.revision,
        },
        (event) => {
          if (event.type === 'textDelta') {
            streamed += event.text;
            setAnswer(streamed);
          } else if (event.type === 'error') {
            streamed = streamed.length > 0 ? `${streamed}\n\n${event.message}` : event.message;
            setAnswer(streamed);
          } else if (event.type === 'approvalRequest') {
            const approval: PendingApproval = { ...event.approval, boardId: seeded.id, nodeId };
            api.stageApproval(approval);
            setApprovals((current) =>
              current.some((item) => item.approvalId === approval.approvalId) ? current : [...current, approval],
            );
          }
        },
      );
      setAnswer(streamed);
      if (!api.isTauriRuntime()) {
        const latest = await api.boardLoad(seeded.id);
        const next = structuredClone(latest);
        const stored = next.nodes.find((item) => item.id === nodeId);
        if (stored && stored.data.kind === 'chat') {
          stored.data = {
            ...stored.data,
            isStreaming: false,
            messages: stored.data.messages.map((message) =>
              message.id === assistant.id
                ? { ...message, isStreaming: false, parts: [{ kind: 'text', text: streamed }] }
                : message,
            ),
          };
          await api.boardSave(next, latest.revision);
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '응답이 중지되었습니다');
      // A failed stream must not leave the created/target chat node stuck on isStreaming.
      if (seededBoardId && seededNodeId) {
        const stuckBoardId = seededBoardId;
        const stuckNodeId = seededNodeId;
        void (async () => {
          try {
            const latest = await api.boardLoad(stuckBoardId);
            const next = structuredClone(latest);
            const stored = next.nodes.find((item) => item.id === stuckNodeId);
            if (stored && stored.data.kind === 'chat') {
              stored.data = {
                ...stored.data,
                isStreaming: false,
                messages: stored.data.messages.map((message) => ({ ...message, isStreaming: false })),
              };
              await api.boardSave(next, latest.revision);
            }
          } catch {
            // Best effort: the flag clears on the next successful load.
          }
        })();
      }
    } finally {
      setBusy(false);
    }
  }

  function resetLocal(): void {
    const initial = initialQuickComposeState();
    setText(initial.text);
    setAnswer(initial.answer);
    setSaved(initial.saved);
    setOpened(null);
    setApprovals([]);
    targetRef.current = null;
    targetTouchedRef.current = false;
    setError('');
    setMode(initial.mode);
    areaRef.current?.focus();
  }

  function reset(): void {
    resetLocal();
    void api.quickWindowSetMode('compose');
    areaRef.current?.focus();
  }

  async function decideApproval(approval: PendingApproval, decision: ApprovalDecision): Promise<void> {
    try {
      await api.approvalsResolve(approval.approvalId, decision, approval.inputSha256);
      setApprovals((current) => current.filter((item) => item.approvalId !== approval.approvalId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '승인을 처리하지 못했습니다');
    }
  }

  async function copyAnswer(): Promise<void> {
    try {
      await navigator.clipboard.writeText(answer);
    } catch {
      setError('복사하지 못했습니다');
    }
  }

  return (
    <main
      className="bs-quick-window flex flex-col"
      aria-label="BranchSpace 빠른 창"
      style={{
        width: '100vw',
        height: '100vh',
        boxSizing: 'border-box',
        borderRadius: 20,
        padding: '18px 20px',
        gap: 8,
        overflow: 'hidden',
        border: '1px solid var(--bs-border)',
        boxShadow: 'var(--bs-node-shadow)',
      }}
    >
      <div className="flex items-center justify-between">
        <BoardPicker
          boards={boards}
          value={target}
          onChange={(id) => {
            targetTouchedRef.current = true;
            setTarget(id);
          }}
        />
        {error ? (
          <p className="truncate" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
            {error}
          </p>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'compose' ? (
          <textarea
            ref={areaRef}
            value={text}
            aria-label="질문하거나 메모를 입력하세요"
            placeholder="질문하거나 메모를 입력하세요…"
            className="h-full w-full resize-none bg-transparent outline-none"
            style={{ color: 'var(--bs-ink)', fontSize: 16, lineHeight: '24px' }}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || isImeConfirm(event)) return;
              event.preventDefault();
              if (event.metaKey || event.ctrlKey) {
                void saveNote().then((ok) => {
                  if (!ok) return;
                  resetLocal();
                  void api.quickWindowHide();
                });
                return;
              }
              void ask();
            }}
          />
        ) : mode === 'saved' ? (
          <div className="flex h-full flex-col justify-center gap-2">
            <p className="font-medium">노트로 저장됨</p>
            <p style={{ color: 'var(--bs-muted)' }}>노트가 대상 캔버스에 저장되었습니다.</p>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col gap-2">
            {approvals.length > 0 ? (
              <div className="flex max-h-16 flex-col gap-1 overflow-auto" aria-label="도구 승인">
                {approvals.map((approval) => (
                  <div key={approval.approvalId} className="flex items-center gap-2" style={{ fontSize: 12 }}>
                    <span className="truncate font-medium">{approval.toolName}</span>
                    <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--bs-muted)' }}>
                      {approvalPreview(approval.input)}
                    </span>
                    <button
                      type="button"
                      className="rounded-full px-2 py-0.5"
                      style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                      onClick={() => void decideApproval(approval, 'accept')}
                    >
                      승인
                    </button>
                    <button
                      type="button"
                      className="rounded-full px-2 py-0.5"
                      style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
                      onClick={() => void decideApproval(approval, 'decline')}
                    >
                      거절
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="bs-prose min-h-0 flex-1 overflow-auto" aria-live="polite">
              {answer ? <SafeMarkdown text={answer} /> : busy ? '작성 중…' : ''}
            </div>
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <select
          aria-label="모델"
          value={modelKey}
          className="max-w-[220px] truncate bg-transparent outline-none"
          style={{ color: 'var(--bs-secondary)' }}
          onChange={(event) => setModelKey(event.target.value)}
        >
          <option value="auto">자동</option>
          {models.map((model) => (
            <option key={encode(model)} value={encode(model)}>
              {model.displayName}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-1.5">
          {mode === 'compose' ? (
            <>
              <button
                type="button"
                className="rounded-full px-3 py-1.5 disabled:opacity-40"
                style={{ color: 'var(--bs-secondary)' }}
                disabled={text.trim().length === 0 || busy}
                onClick={() => {
                  void saveNote().then((ok) => {
                    if (!ok) return;
                    resetLocal();
                    void api.quickWindowHide();
                  });
                }}
              >
                노트로 저장
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 disabled:opacity-40"
                style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                disabled={text.trim().length === 0 || busy}
                onClick={() => void ask()}
              >
                질문
                <ArrowUp {...icon} />
              </button>
            </>
          ) : (
            <>
              {mode === 'answer' ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1"
                  style={{ background: 'var(--bs-well)' }}
                  disabled={answer.length === 0}
                  onClick={() => void copyAnswer()}
                >
                  <Copy strokeWidth={1.75} size={14} />
                  복사
                </button>
              ) : null}
              <button
                type="button"
                className="rounded-full px-2.5 py-1 disabled:opacity-40"
                style={{ background: 'var(--bs-well)' }}
                disabled={!openTarget}
                onClick={() => {
                  if (!openTarget) return;
                  void api.quickOpenBoard(openTarget.boardId, openTarget.nodeId);
                }}
              >
                캔버스에서 열기
              </button>
              <button type="button" className="inline-flex items-center gap-1 rounded-full px-2.5 py-1" style={{ background: 'var(--bs-well)' }} onClick={reset}>
                <Plus strokeWidth={1.75} size={14} />
                새로 만들기
              </button>
              {busy ? (
                <button
                  type="button"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full"
                  style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                  aria-label="중지"
                  onClick={() => void cancelActive()}
                >
                  <Square strokeWidth={1.75} size={13} />
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
