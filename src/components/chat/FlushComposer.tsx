import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  ArrowUp,
  Box,
  Bot,
  Code,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Mic,
  MicOff,
  Plus,
  Square,
  UserRound,
  Wrench,
} from 'lucide-react';
import type { BoardNode, ChatMode, NodeData } from '../../lib/bindings';
import { api, type ChatToolHints } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { canvasNodeLabel } from '../nodes/NodeShell';
import { ModelPicker, type ModelSelection } from './ModelPicker';

const icon = { strokeWidth: 1.75, size: 16 } as const;
const EMPTY_NODES: BoardNode[] = [];

const MODES: Array<{ id: ChatMode; label: string; icon: typeof MessageSquare }> = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'agent', label: 'Agent', icon: Bot },
  { id: 'orchestrator', label: 'Canvas Agent', icon: Layers },
];

type FlushComposerProps = {
  nodeId: string;
  streaming: boolean;
  onSend: (text: string, toolHints?: ChatToolHints) => void;
  onStop: () => void;
};

type TokenHit = { kind: 'mention' | 'slash'; query: string; start: number };

export function FlushComposer({ nodeId, streaming, onSend, onStop }: FlushComposerProps) {
  const data = useBoardStore((state) => {
    const node = state.document?.nodes.find((item) => item.id === nodeId);
    return node?.data.kind === 'chat' ? node.data : null;
  });
  const nodes = useBoardStore((state) => state.document?.nodes) ?? EMPTY_NODES;
  const skills = useSettingsStore((state) => state.config.skills);
  const personas = useSettingsStore((state) => state.config.personas);
  const servers = useSettingsStore((state) => state.config.mcpServers);
  const upsertServer = useSettingsStore((state) => state.upsertMcpServer);
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const [draft, setDraft] = useState('');
  const [cursor, setCursor] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [imageGen, setImageGen] = useState(false);
  const [codeExec, setCodeExec] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const pickDirectoryLockRef = useRef(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof globalThis.Node && menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    }
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [menuOpen]);

  if (!data) return null;

  const token = tokenAt(draft, cursor);
  const mentionNodes = nodes.filter((node) => {
    if (node.id === nodeId || token?.kind !== 'mention') return false;
    const label = canvasNodeLabel(node).toLowerCase();
    return label.includes((token.query ?? '').toLowerCase());
  });
  const slashSkills = skills.filter((skill) => {
    if (token?.kind !== 'slash') return false;
    return skill.name.toLowerCase().includes((token.query ?? '').toLowerCase());
  });
  const mentions = mentionPills(draft);

  function grow(element: HTMLTextAreaElement) {
    element.style.height = '0px';
    element.style.height = `${Math.min(160, Math.max(24, element.scrollHeight))}px`;
    setCursor(element.selectionStart ?? 0);
  }

  function patch(recipe: (chat: ChatData) => ChatData) {
    const node = useBoardStore.getState().document?.nodes.find((item) => item.id === nodeId);
    if (!node || node.data.kind !== 'chat') return;
    void updateNodeData(nodeId, recipe(node.data));
  }

  function applyModel(selection: ModelSelection) {
    patch((chat) => {
      const next: ChatData = { ...chat };
      if (selection.providerId && selection.modelId) {
        next.providerId = selection.providerId;
        next.modelId = selection.modelId;
      } else {
        delete next.providerId;
        delete next.modelId;
      }
      if (selection.reasoningEffort) next.reasoningEffort = selection.reasoningEffort;
      else delete next.reasoningEffort;
      return next;
    });
  }

  function insertToken(text: string) {
    if (!token) return;
    const next = `${draft.slice(0, token.start)}${text}${draft.slice(cursor)}`;
    setDraft(next);
    requestAnimationFrame(() => {
      const element = areaRef.current;
      if (!element) return;
      const caret = token.start + text.length;
      element.focus();
      element.setSelectionRange(caret, caret);
      grow(element);
    });
  }

  function submit() {
    const text = draft.trim();
    if (!text || streaming) return;
    onSend(text, { webSearch, imageGen, codeExec });
    setDraft('');
    if (areaRef.current) areaRef.current.style.height = '24px';
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeConfirm(event)) return;
    if (token && event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      if (token.kind === 'mention') {
        const node = mentionNodes[0];
        if (node) insertToken(mentionToken(canvasNodeLabel(node), node.id));
      } else {
        const skill = slashSkills[0];
        if (skill) insertToken(`/${skill.name} `);
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  }

  async function toggleMic() {
    const active = recorderRef.current;
    if (active && active.state === 'recording') {
      active.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        setRecording(false);
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        void transcribe(blob);
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      setRecording(false);
    }
  }

  async function transcribe(blob: Blob) {
    if (blob.size === 0) return;
    const document = useBoardStore.getState().document;
    if (!document) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    const audioBase64 = btoa(binary);
    let text = '';
    await api.transcribeAudio(
      {
        boardId: document.id,
        nodeId,
        baseRevision: document.revision,
        audioBase64,
        mimeType: blob.type || 'audio/webm',
      },
      (event) => {
        if (event.type === 'textDelta') text += event.text;
      },
    );
    if (!text) return;
    setDraft((current) => `${current}${current.length > 0 && !current.endsWith(' ') ? ' ' : ''}${text}`);
  }

  async function pickWorkspace() {
    if (pickDirectoryLockRef.current || pickingDirectory) return;
    pickDirectoryLockRef.current = true;
    setPickingDirectory(true);
    try {
      const grant = await api.pickDirectory();
      if (!grant) return;
      patch((chat) => ({ ...chat, workspaceGrant: grant.grant }));
    } finally {
      pickDirectoryLockRef.current = false;
      setPickingDirectory(false);
    }
  }

  return (
    <div className="bs-composer-well nodrag nopan" style={{ background: 'var(--bs-well)', borderTop: '1px solid var(--bs-border)' }}>
      {mentions.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-3 pt-2.5">
          {mentions.map((mention) => (
            <button
              key={`${mention.id}-${mention.start}`}
              type="button"
              className="rounded-full px-2 py-0.5"
              style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12, border: '1px solid var(--bs-border)' }}
              onClick={() => setDraft((current) => `${current.slice(0, mention.start)}${current.slice(mention.start + mention.length)}`)}
            >
              @{mention.title}
            </button>
          ))}
        </div>
      ) : null}

      <div className="relative px-3 pt-2">
        {token?.kind === 'mention' && mentionNodes.length > 0 ? (
          <Popover>
            {mentionNodes.slice(0, 8).map((node) => (
              <button key={node.id} type="button" className="block w-full rounded-lg px-2 py-1.5 text-left" style={{ color: 'var(--bs-ink)', fontSize: 13 }} onClick={() => insertToken(mentionToken(canvasNodeLabel(node), node.id))}>
                {canvasNodeLabel(node)}
              </button>
            ))}
          </Popover>
        ) : null}
        {token?.kind === 'slash' && slashSkills.length > 0 ? (
          <Popover>
            {slashSkills.slice(0, 8).map((skill) => (
              <button key={`${skill.source}:${skill.name}`} type="button" className="block w-full rounded-lg px-2 py-1.5 text-left" style={{ color: 'var(--bs-ink)', fontSize: 13 }} onClick={() => insertToken(`/${skill.name} `)}>
                /{skill.name}
              </button>
            ))}
          </Popover>
        ) : null}
        <textarea
          ref={areaRef}
          value={draft}
          rows={1}
          placeholder={data.messages.length > 0 ? 'Ask a follow up…' : 'Message, @ to mention, / for skills'}
          aria-label="Message"
          className="nowheel nodrag nopan w-full resize-none bg-transparent outline-none"
          style={{ color: 'var(--bs-ink)', fontFamily: 'var(--bs-font-ui)', fontSize: 15, lineHeight: '22px', minHeight: 24, maxHeight: 160 }}
          onChange={(event) => { setDraft(event.target.value); grow(event.target); }}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
          onClick={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
        />
      </div>

      <div className="flex items-center gap-1.5 px-2 pb-2 pt-1">
        <ModelPicker providerId={data.providerId} modelId={data.modelId} reasoningEffort={data.reasoningEffort} onChange={applyModel} />
        <div ref={menuRef} className="relative">
          <button
            type="button"
            className="bs-icon-chip inline-flex h-7 w-7 items-center justify-center"
            aria-label="Tools and options"
            aria-expanded={menuOpen}
            style={{ color: 'var(--bs-ink)' }}
            onClick={() => setMenuOpen((current) => !current)}
          >
            <Plus {...icon} />
          </button>
          {menuOpen ? (
            <div role="menu" aria-label="Composer options" onWheel={(event) => event.stopPropagation()} className="nowheel nopan nodrag overscroll-contain absolute bottom-full left-0 z-30 mb-1 max-h-80 w-72 overflow-y-auto p-2" style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}>
              <MenuLabel icon={<Layers {...icon} size={14} />}>Mode</MenuLabel>
              {MODES.map((mode) => (
                <CheckRow key={mode.id} label={mode.label} checked={data.chatMode === mode.id} onClick={() => patch((chat) => ({ ...chat, chatMode: mode.id }))} icon={<mode.icon {...icon} size={14} />} />
              ))}
              <MenuLabel icon={<Box {...icon} size={14} />}>Context scope</MenuLabel>
              <CheckRow label="Summarized" checked={data.contextMode === 'smart'} onClick={() => patch((chat) => ({ ...chat, contextMode: 'smart' }))} />
              <CheckRow label="Isolated" checked={data.contextMode === 'isolated'} onClick={() => patch((chat) => ({ ...chat, contextMode: 'isolated' }))} />
              <MenuLabel icon={<Wrench {...icon} size={14} />}>Tools</MenuLabel>
              <CheckRow label="Web Search" checked={webSearch} onClick={() => setWebSearch((value) => !value)} icon={<Globe {...icon} size={14} />} />
              <CheckRow label="Image Gen" checked={imageGen} onClick={() => setImageGen((value) => !value)} icon={<ImageIcon {...icon} size={14} />} />
              <CheckRow label="Code Exec" checked={codeExec} onClick={() => setCodeExec((value) => !value)} icon={<Code {...icon} size={14} />} />
              <MenuLabel icon={<UserRound {...icon} size={14} />}>Connectors</MenuLabel>
              {servers.length === 0 ? <EmptyRow>No connectors</EmptyRow> : null}
              {servers.map((server) => (
                <CheckRow key={server.id} label={server.name} checked={server.enabled} onClick={() => void upsertServer({ ...server, enabled: !server.enabled })} />
              ))}
              <MenuLabel icon={<UserRound {...icon} size={14} />}>Personas</MenuLabel>
              {personas.length === 0 ? <EmptyRow>No personas</EmptyRow> : null}
              {personas.map((persona) => (
                <button key={persona.id} type="button" className="block w-full rounded-lg px-2 py-1.5 text-left" style={{ color: 'var(--bs-ink)', fontSize: 13 }} onClick={() => { setDraft((current) => `${current}${current.trim().length > 0 ? '\n\n' : ''}${persona.prompt}`); setMenuOpen(false); }}>
                  {persona.name}
                </button>
              ))}
              <button type="button" className="bs-btn-subtle mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left" style={{ color: 'var(--bs-ink)', fontSize: 13 }} disabled={pickingDirectory} onClick={() => void pickWorkspace()}>
                <FolderOpen {...icon} size={14} />
                {data.workspaceGrant ? 'Workspace folder linked' : 'Workspace folder'}
              </button>
            </div>
          ) : null}
        </div>
        {data.contextMode === 'isolated' ? (
          <button
            type="button"
            className="inline-flex h-7 items-center rounded-full px-2"
            aria-label="Isolated"
            aria-pressed
            style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 11, border: '1px solid var(--bs-border)' }}
            onClick={() => patch((chat) => ({ ...chat, contextMode: 'smart' }))}
          >
            Isolated
          </button>
        ) : null}
        {webSearch || imageGen || codeExec ? (
          <div className="flex items-center gap-1">
            {webSearch ? <ToolPill label="Web Search" onTurnOff={() => setWebSearch(false)} /> : null}
            {imageGen ? <ToolPill label="Image Gen" onTurnOff={() => setImageGen(false)} /> : null}
            {codeExec ? <ToolPill label="Code Exec" onTurnOff={() => setCodeExec(false)} /> : null}
          </div>
        ) : null}
        <button
          type="button"
          className="bs-icon-chip inline-flex h-7 w-7 items-center justify-center"
          aria-label={recording ? 'Stop dictation' : 'Voice dictation'}
          aria-pressed={recording}
          style={{ color: recording ? 'var(--bs-cta-text)' : 'var(--bs-secondary)', background: recording ? 'var(--bs-cta)' : 'transparent' }}
          onClick={() => void toggleMic()}
        >
          {recording ? <MicOff {...icon} /> : <Mic {...icon} />}
        </button>
        <button
          type="button"
          className="bs-send-button ml-auto inline-flex items-center justify-center gap-1.5"
          style={{ background: streaming ? 'var(--bs-well)' : 'var(--bs-cta)', color: streaming ? 'var(--bs-ink)' : 'var(--bs-cta-text)', border: streaming ? '1px solid var(--bs-border)' : '1px solid transparent' }}
          aria-label={streaming ? 'Stop' : 'Send'}
          onClick={() => { if (streaming) onStop(); else submit(); }}
        >
          {streaming ? <Square {...icon} size={14} /> : <ArrowUp {...icon} size={14} />}
          <span className="bs-send-caption">{streaming ? 'Stop' : 'Send'}</span>
          {streaming ? null : <span aria-hidden className="hidden bs-send-caption opacity-70 sm:inline">{isMacPlatform() ? '⌘↩' : 'Ctrl↩'}</span>}
        </button>
      </div>
    </div>
  );
}

function ToolPill({ label, onTurnOff }: { label: string; onTurnOff: () => void }) {
  return (
    <button
      type="button"
      className="rounded-full px-2 py-0.5"
      style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)', fontSize: 11, lineHeight: '16px' }}
      aria-label={`Turn off ${label}`}
      onClick={onTurnOff}
    >
      {label}
    </button>
  );
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  if (data?.platform) return /mac|ios/i.test(data.platform);
  return /mac|iphone|ipad/i.test(navigator.platform ?? '') || /mac|iphone|ipad/i.test(navigator.userAgent);
}

function Popover({ children }: { children: ReactNode }) {
  return (
    <div
      onWheel={(event) => event.stopPropagation()}
      className="nowheel nopan nodrag overscroll-contain absolute bottom-full left-0 z-30 mb-1 max-h-48 w-64 overflow-y-auto p-1"
      style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}
    >
      {children}
    </div>
  );
}

function MenuLabel({ icon: mark, children }: { icon: ReactNode; children: string }) {
  return (
    <p className="mt-1 flex items-center gap-1 px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
      {mark}
      {children}
    </p>
  );
}

function EmptyRow({ children }: { children: string }) {
  return (
    <p className="px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
      {children}
    </p>
  );
}

function CheckRow({
  label,
  checked,
  onClick,
  icon: mark,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
  icon?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-label={label}
      aria-checked={checked}
      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left"
      style={{ color: 'var(--bs-ink)', fontSize: 13 }}
      onClick={onClick}
    >
      {mark}
      <span className="flex-1">{label}</span>
      <span
        aria-hidden
        className="h-3.5 w-3.5 rounded"
        style={{
          border: '1px solid var(--bs-border)',
          background: checked ? 'var(--bs-cta)' : 'transparent',
        }}
      />
    </button>
  );
}

function tokenAt(value: string, cursor: number): TokenHit | null {
  const upto = value.slice(0, cursor);
  const match = /(^|\s)([@/])([^\s]*)$/.exec(upto);
  const symbol = match?.[2];
  if (!match || (symbol !== '@' && symbol !== '/')) return null;
  const lead = match[1] ?? '';
  return {
    kind: symbol === '@' ? 'mention' : 'slash',
    query: match[3] ?? '',
    start: (match.index ?? 0) + lead.length,
  };
}

function mentionToken(label: string, id: string): string {
  const safe = label.replaceAll('[', '(').replaceAll(']', ')');
  return `[@${safe}](node://${id}) `;
}

type ChatData = Extract<NodeData, { kind: 'chat' }>;

function mentionPills(value: string): Array<{ title: string; id: string; start: number; length: number }> {
  const pills: Array<{ title: string; id: string; start: number; length: number }> = [];
  const pattern = /\[@([^\]]+)\]\(node:\/\/([^)\s]+)\)/g;
  for (const match of value.matchAll(pattern)) {
    pills.push({
      title: match[1] ?? 'Node',
      id: match[2] ?? '',
      start: match.index ?? 0,
      length: match[0].length,
    });
  }
  return pills;
}
