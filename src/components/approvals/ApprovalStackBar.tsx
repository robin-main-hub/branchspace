import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Crosshair } from 'lucide-react';
import type { PendingApproval } from '../../lib/api';
import type { ApprovalDecision } from '../../lib/bindings';
import { escapeApprovalPreview } from '../../lib/sanitize';
import { useBoardStore } from '../../store/board-store';

const icon = { strokeWidth: 1.75, size: 16 } as const;
const SESSION_SERVERS = new Set(['branchspace_board', 'claude-code', 'codex']);
const SESSION_TOOLS = new Set([
  'board_list_notes',
  'board_read_note',
  'board_read_node_context',
  'read',
  'glob',
  'grep',
  'ls',
  'todoread',
  'list_dir',
  'search_files',
]);
export const READ_ONLY_TOOLTIP = 'Allow for this reply is only available for read-only tools';

export function sessionAllowBlocked(serverId: string, toolName: string): boolean {
  return !(SESSION_SERVERS.has(serverId.toLowerCase()) && SESSION_TOOLS.has(toolName.toLowerCase()));
}

function previewText(input: PendingApproval['input']): string {
  if (typeof input === 'string') return input;
  const rendered = JSON.stringify(input, null, 2);
  return rendered ?? '';
}

export function ApprovalStackBar() {
  const pending = useBoardStore((state) => state.pendingApprovals);
  const index = useBoardStore((state) => state.activeApprovalIndex);
  const resolveApproval = useBoardStore((state) => state.resolveApproval);
  const focusNode = useBoardStore((state) => state.focusNode);
  const inFlightRef = useRef(false);
  const [resolving, setResolving] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [armedId, setArmedId] = useState<string | null>(null);
  const safeIndex = pending.length === 0 ? -1 : Math.max(0, Math.min(index, pending.length - 1));
  const approval = safeIndex >= 0 ? pending[safeIndex] : undefined;
  const approvalId = approval?.approvalId ?? '';

  useEffect(() => {
    setErrorText('');
    setArmedId(null);
    if (!approvalId) return;
    const timer = window.setTimeout(() => setArmedId(approvalId), 400);
    return () => window.clearTimeout(timer);
  }, [approvalId]);

  if (!approval) return null;

  const preview = escapeApprovalPreview(previewText(approval.input));
  const sha = approval.inputSha256.slice(0, 8);
  const sessionBlocked = sessionAllowBlocked(approval.serverId, approval.toolName);
  const armed = armedId === approval.approvalId;
  const decisionLocked = !armed || resolving;

  function setIndex(next: number): void {
    useBoardStore.setState({ activeApprovalIndex: next });
  }

  async function decide(decision: ApprovalDecision): Promise<void> {
    if (!armed || inFlightRef.current) return;
    inFlightRef.current = true;
    setResolving(true);
    setErrorText('');
    try {
      await resolveApproval(decision);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : 'Could not resolve the approval');
    } finally {
      inFlightRef.current = false;
      setResolving(false);
    }
  }

  return (
    <div className="pointer-events-none fixed inset-x-0 top-14 z-40 flex justify-center px-4">
      <section
        className="bs-approval-ring pointer-events-auto w-[440px] max-w-full rounded-2xl p-3"
        style={{
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        aria-label="Tool approval"
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg disabled:opacity-35"
            aria-label="Previous approval"
            disabled={safeIndex <= 0}
            onClick={() => setIndex(safeIndex - 1)}
          >
            <ChevronLeft {...icon} />
          </button>
          <span style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
            {safeIndex + 1} / {pending.length}
          </span>
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg disabled:opacity-35"
            aria-label="Next approval"
            disabled={safeIndex >= pending.length - 1}
            onClick={() => setIndex(safeIndex + 1)}
          >
            <ChevronRight {...icon} />
          </button>
          <div className="min-w-0 flex-1 text-right">
            <p className="truncate font-medium">{approval.toolName}</p>
            <p className="truncate" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              {approval.serverId}
            </p>
          </div>
        </div>
        <pre
          className="bs-mono mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-xl px-2.5 py-2"
          style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
        >
          {preview.safe}
        </pre>
        <p className="mt-1.5" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
          {preview.byteLength} bytes · {sha}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {approval.nodeId ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1"
              style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
              onClick={() => {
                if (approval.nodeId) focusNode(approval.nodeId);
              }}
            >
              <Crosshair {...icon} />
              Focus node
            </button>
          ) : null}
          <span className="ml-auto flex flex-wrap justify-end gap-1.5">
            <button
              type="button"
              className="rounded-full px-3 py-1 disabled:cursor-not-allowed disabled:opacity-40"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
              disabled={decisionLocked}
              onClick={() => void decide('accept')}
            >
              Allow
            </button>
            <span title={sessionBlocked ? READ_ONLY_TOOLTIP : 'Allow for this reply'}>
              <button
                type="button"
                className="rounded-full px-3 py-1 disabled:cursor-not-allowed disabled:opacity-40"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                disabled={sessionBlocked || decisionLocked}
                onClick={() => void decide('acceptForSession')}
              >
                Allow for this reply
              </button>
            </span>
            <button
              type="button"
              className="rounded-full px-3 py-1 disabled:cursor-not-allowed disabled:opacity-40"
              style={{ background: 'transparent', color: 'var(--bs-secondary)', border: '1px solid var(--bs-border)' }}
              disabled={decisionLocked}
              onClick={() => void decide('decline')}
            >
              Deny
            </button>
          </span>
        </div>
        {errorText ? (
          <p className="mt-2" style={{ color: '#b45309', fontSize: 12 }}>
            {errorText}
          </p>
        ) : null}
      </section>
    </div>
  );
}
