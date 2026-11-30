import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Copy, Plus, Square } from 'lucide-react';
import type { AppConfig, ApprovalDecision, BoardNode, ChatMessage, ModelConfig } from '../lib/bindings';
import { uniqueBoardName } from '../lib/board-names';
import {
  api,
  type BoardSummary,
  type CatalogModel,
  type ModelGroup,
  type PendingApproval,
  type QuickSaveResult,
} from '../lib/api';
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

  const models = useMemo(() => configuredModels(config, groups), [config, groups]);

  useEffect(() => {
    void load();
    void api.boardList().then(setBoards).catch(() => setBoards([]));
    areaRef.current?.focus();
  }, [load]);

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
    function onKey(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      void api.quickWindowHide();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function chosenModel(): ModelConfig {
    if (modelKey === 'auto') return autoModel(useSettingsStore.getState().config);
    const match = models.find((model) => encode(model) === modelKey);
    if (!match) return autoModel(useSettingsStore.getState().config);
    return { providerId: match.providerId, modelId: match.modelId, displayName: match.displayName };
  }

  async function resolveBoard(name: string): Promise<string> {
    if (target !== 'new') return target;
    const existing = await api.boardList();
    setBoards(existing);
    const unique = uniqueBoardName(name, undefined, existing);
    const created = await api.boardCreate({ name: unique });
    setBoards(await api.boardList());
    return created.id;
  }

  async function saveNote(): Promise<void> {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError('');
    try {
      let result: QuickSaveResult;
      if (target === 'new') {
        result = await api.quickSaveNote(body);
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
      void api.quickWindowSetMode('saved');
      setBoards(await api.boardList());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save the note');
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
    try {
      const model = chosenModel();
      const boardId = await resolveBoard(safeName(prompt, 'Quick ask'));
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
          title: safeName(prompt, 'Quick ask'),
          providerId: model.providerId,
          modelId: model.modelId,
          messages: [user, assistant],
        },
      };
      const seeded = await api.boardSave({ ...document, nodes: [...document.nodes, node] }, document.revision);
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
      setError(reason instanceof Error ? reason.message : 'The answer stopped');
    } finally {
      setBusy(false);
    }
  }

  function reset(): void {
    setText('');
    setAnswer('');
    setSaved(null);
    setOpened(null);
    setApprovals([]);
    targetRef.current = null;
    setError('');
    setMode('compose');
    void api.quickWindowSetMode('compose');
    areaRef.current?.focus();
  }

  async function decideApproval(approval: PendingApproval, decision: ApprovalDecision): Promise<void> {
    try {
      await api.approvalsResolve(approval.approvalId, decision, approval.inputSha256);
      setApprovals((current) => current.filter((item) => item.approvalId !== approval.approvalId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not resolve approval');
    }
  }

  async function copyAnswer(): Promise<void> {
    try {
      await navigator.clipboard.writeText(answer);
    } catch {
      setError('Could not copy');
    }
  }

  const openTarget = mode === 'saved' ? saved : opened;

  return (
    <main
      className="bs-quick-window flex flex-col"
      aria-label="BranchSpace quick window"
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
        <select
          aria-label="Target board"
          value={target}
          className="max-w-[240px] truncate bg-transparent outline-none"
          style={{ color: 'var(--bs-secondary)' }}
          onChange={(event) => setTarget(event.target.value)}
        >
          <option value="new">New canvas</option>
          {boards.map((board) => (
            <option key={board.id} value={board.id}>
              {board.folder ? `${board.folder} / ${board.name}` : board.name}
            </option>
          ))}
        </select>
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
            aria-label="Ask anything, or jot a note"
            placeholder="Ask anything, or jot a note"
            className="h-full w-full resize-none bg-transparent outline-none"
            style={{ color: 'var(--bs-ink)', fontSize: 16, lineHeight: '24px' }}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void ask();
              }
            }}
          />
        ) : mode === 'saved' ? (
          <div className="flex h-full flex-col justify-center gap-2">
            <p className="font-medium">Saved as a note</p>
            <p style={{ color: 'var(--bs-muted)' }}>The note is on the target canvas.</p>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col gap-2">
            {approvals.length > 0 ? (
              <div className="flex max-h-16 flex-col gap-1 overflow-auto" aria-label="Tool approval">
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
                      Allow
                    </button>
                    <button
                      type="button"
                      className="rounded-full px-2 py-0.5"
                      style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
                      onClick={() => void decideApproval(approval, 'decline')}
                    >
                      Deny
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="bs-prose min-h-0 flex-1 overflow-auto whitespace-pre-wrap" aria-live="polite">
              {answer || (busy ? 'Writing...' : '')}
            </div>
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <select
          aria-label="Model"
          value={modelKey}
          className="max-w-[220px] truncate bg-transparent outline-none"
          style={{ color: 'var(--bs-secondary)' }}
          onChange={(event) => setModelKey(event.target.value)}
        >
          <option value="auto">Auto</option>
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
                onClick={() => void saveNote()}
              >
                Save as note
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 disabled:opacity-40"
                style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                disabled={text.trim().length === 0 || busy}
                onClick={() => void ask()}
              >
                Ask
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
                  Copy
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
                Open in canvas
              </button>
              <button type="button" className="inline-flex items-center gap-1 rounded-full px-2.5 py-1" style={{ background: 'var(--bs-well)' }} onClick={reset}>
                <Plus strokeWidth={1.75} size={14} />
                New
              </button>
              {busy ? (
                <button
                  type="button"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full"
                  style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                  aria-label="Stop"
                  onClick={() => {
                    const scoped = targetRef.current;
                    if (!scoped) return;
                    void api.turnsListActive().then((turns) =>
                      Promise.all(
                        turns
                          .filter((turn) => turn.boardId === scoped.boardId && turn.nodeId === scoped.nodeId)
                          .map((turn) => api.chatCancel(turn.turnId)),
                      ),
                    );
                  }}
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
