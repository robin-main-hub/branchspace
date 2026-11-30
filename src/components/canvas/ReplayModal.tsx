import { useEffect, useState } from 'react';
import { Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import type { BoardDocument, BoardNode, ChatMessage, HistoryEntry, HistoryEvent, NodeData, NodePosition } from '../../lib/bindings';
import { api } from '../../lib/api';
import { useBoardStore } from '../../store/board-store';
import { canvasNodeLabel } from '../nodes/NodeShell';

const icon = { strokeWidth: 1.75, size: 16 } as const;
const SPEEDS = [1, 2, 4] as const;
type Speed = (typeof SPEEDS)[number];
const TYPE_LABEL: Record<BoardNode['type'], string> = {
  chat: 'AI 채팅',
  note: '노트',
  page: '문서',
  document: '첨부 파일',
  image: '이미지',
  webpage: '웹페이지',
  mediaPost: '영상 · 미디어',
  sketch: '스케치',
  group: '그룹',
  deck: '카드 묶음',
};

type Frame = { document: BoardDocument; label: string; at: number };

function clone<T>(value: T): T {
  return structuredClone(value);
}

function blank(seed?: BoardDocument): BoardDocument {
  if (seed) {
    return { ...clone(seed), nodes: [], edges: [] };
  }
  return {
    id: '',
    name: '',
    revision: 0,
    viewMode: 'canvas',
    lastViewport: { x: 0, y: 0, zoom: 1 },
    createdAt: 0,
    updatedAt: 0,
    nodes: [],
    edges: [],
  };
}

function mapNode(document: BoardDocument, nodeId: string, update: (node: BoardNode) => BoardNode): BoardDocument {
  return {
    ...document,
    nodes: document.nodes.map((node) => (node.id === nodeId ? update(node) : node)),
  };
}

function withChat(node: BoardNode, update: (data: Extract<NodeData, { kind: 'chat' }>) => Extract<NodeData, { kind: 'chat' }>): BoardNode {
  if (node.data.kind !== 'chat') return node;
  return { ...node, data: update(node.data) };
}

function applyHistory(current: BoardDocument, event: HistoryEvent): BoardDocument {
  switch (event.op) {
    case 'baseline':
      return clone(event.document);
    case 'nodeAdd':
      return {
        ...current,
        nodes: [...current.nodes.filter((node) => node.id !== event.node.id), clone(event.node)],
      };
    case 'nodeRemove':
      return {
        ...current,
        nodes: current.nodes.filter((node) => node.id !== event.nodeId),
        edges: current.edges.filter((edge) => edge.source !== event.nodeId && edge.target !== event.nodeId),
      };
    case 'nodeMove':
      return mapNode(current, event.nodeId, (node) => ({ ...node, position: { ...event.position } }));
    case 'nodeResize':
      return mapNode(current, event.nodeId, (node) => ({ ...node, width: event.width, height: event.height }));
    case 'nodeUpdate':
      return mapNode(current, event.nodeId, (node) => ({ ...node, type: event.data.kind, data: clone(event.data) }));
    case 'messageAdd':
      return mapNode(current, event.nodeId, (node) =>
        withChat(node, (data) => ({ ...data, messages: [...data.messages, clone(event.message)] })),
      );
    case 'messageUpdate':
      return mapNode(current, event.nodeId, (node) =>
        withChat(node, (data) => ({
          ...data,
          messages: upsertMessage(data.messages, clone(event.message)),
        })),
      );
    case 'messageRemove':
      return mapNode(current, event.nodeId, (node) =>
        withChat(node, (data) => ({ ...data, messages: data.messages.filter((message) => message.id !== event.messageId) })),
      );
    case 'edgeAdd':
      return {
        ...current,
        edges: [...current.edges.filter((edge) => edge.id !== event.edge.id), clone(event.edge)],
      };
    case 'edgeRemove':
      return { ...current, edges: current.edges.filter((edge) => edge.id !== event.edgeId) };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function upsertMessage(messages: ChatMessage[], message: ChatMessage): ChatMessage[] {
  const index = messages.findIndex((item) => item.id === message.id);
  if (index < 0) return [...messages, message];
  return messages.map((item) => (item.id === message.id ? message : item));
}

function eventLabel(event: HistoryEvent): string {
  switch (event.op) {
    case 'baseline':
      return '기준 상태';
    case 'nodeAdd':
      return '카드 추가';
    case 'nodeRemove':
      return '카드 삭제';
    case 'nodeMove':
      return '카드 이동';
    case 'nodeResize':
      return '카드 크기 변경';
    case 'nodeUpdate':
      return '카드 수정';
    case 'messageAdd':
      return '메시지 추가';
    case 'messageUpdate':
      return '메시지 수정';
    case 'messageRemove':
      return '메시지 삭제';
    case 'edgeAdd':
      return '연결선 추가';
    case 'edgeRemove':
      return '연결선 삭제';
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function framesFrom(entries: HistoryEntry[], fallback: BoardDocument | null): Frame[] {
  if (entries.length === 0 && fallback) {
    return [{ document: clone(fallback), label: '현재 보드', at: fallback.updatedAt }];
  }
  let current = blank(fallback ?? undefined);
  const frames: Frame[] = [];
  for (const entry of entries) {
    current = applyHistory(current, entry.event);
    frames.push({ document: clone(current), label: eventLabel(entry.event), at: entry.t });
  }
  return frames;
}

function absolutePosition(node: BoardNode, nodes: BoardNode[], trail = new Set<string>()): NodePosition {
  if (!node.parentId || trail.has(node.id)) return node.position;
  const parent = nodes.find((item) => item.id === node.parentId);
  if (!parent) return node.position;
  trail.add(node.id);
  const origin = absolutePosition(parent, nodes, trail);
  return { x: origin.x + node.position.x, y: origin.y + node.position.y };
}

function Stage({ frame }: { frame: BoardDocument }) {
  const placed = frame.nodes.map((node) => ({
    node,
    position: absolutePosition(node, frame.nodes),
  }));
  if (placed.length === 0) {
    return (
      <div className="flex h-full items-center justify-center" style={{ color: 'var(--bs-muted)' }}>
        빈 캔버스
      </div>
    );
  }
  const minX = Math.min(...placed.map((item) => item.position.x));
  const minY = Math.min(...placed.map((item) => item.position.y));
  const maxX = Math.max(...placed.map((item) => item.position.x + (item.node.width ?? 180)));
  const maxY = Math.max(...placed.map((item) => item.position.y + (item.node.height ?? 96)));
  const boundsW = Math.max(1, maxX - minX);
  const boundsH = Math.max(1, maxY - minY);
  const viewW = 760;
  const viewH = 380;
  const scale = Math.min((viewW - 48) / boundsW, (viewH - 48) / boundsH, 1);
  const centers = new Map(
    placed.map((item) => [
      item.node.id,
      {
        x: (item.position.x - minX) * scale + 24 + ((item.node.width ?? 180) * scale) / 2,
        y: (item.position.y - minY) * scale + 24 + ((item.node.height ?? 96) * scale) / 2,
      },
    ]),
  );

  return (
    <div className="relative h-full w-full overflow-hidden" style={{ background: 'var(--bs-canvas)' }}>
      <svg className="absolute inset-0 h-full w-full" aria-hidden>
        {frame.edges.map((edge) => {
          const source = centers.get(edge.source);
          const target = centers.get(edge.target);
          if (!source || !target) return null;
          return (
            <line
              key={edge.id}
              x1={source.x}
              y1={source.y}
              x2={target.x}
              y2={target.y}
              stroke="var(--bs-edge-rest)"
              strokeWidth={1.5}
            />
          );
        })}
      </svg>
      {placed.map((item) => (
        <div
          key={item.node.id}
          className="absolute overflow-hidden px-2 py-1"
          style={{
            left: (item.position.x - minX) * scale + 24,
            top: (item.position.y - minY) * scale + 24,
            width: Math.max(72, (item.node.width ?? 180) * scale),
            height: Math.max(36, (item.node.height ?? 96) * scale),
            background: 'var(--bs-card)',
            border: '1px solid var(--bs-border)',
            borderRadius: 10,
            boxShadow: 'var(--bs-node-shadow)',
          }}
        >
          <p className="truncate" style={{ fontSize: 12, color: 'var(--bs-ink)' }}>
            {canvasNodeLabel(item.node)}
          </p>
          <p className="truncate" style={{ fontSize: 11, color: 'var(--bs-muted)' }}>
            {TYPE_LABEL[item.node.type]}
          </p>
        </div>
      ))}
    </div>
  );
}

export function ReplayModal() {
  const open = useBoardStore((state) => state.replayOpen);
  const setReplayOpen = useBoardStore((state) => state.setReplayOpen);
  const boardId = useBoardStore((state) => state.document?.id ?? null);
  const [frames, setFrames] = useState<Frame[]>([]);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) {
      setPlaying(false);
      return;
    }
    if (!boardId) return;
    let alive = true;
    setLoading(true);
    setError('');
    void api
      .boardHistory(boardId)
      .then((entries) => {
        if (!alive) return;
        const next = framesFrom(entries, useBoardStore.getState().document);
        setFrames(next);
        setIndex(0);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!alive) return;
        setError(reason instanceof Error ? reason.message : '기록을 불러오지 못했습니다');
        setFrames([]);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, boardId]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setReplayOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setReplayOpen]);

  useEffect(() => {
    if (!playing || frames.length === 0) return;
    const timer = window.setInterval(() => {
      setIndex((current) => {
        if (current >= frames.length - 1) {
          setPlaying(false);
          return current;
        }
        return current + 1;
      });
    }, 900 / speed);
    return () => window.clearInterval(timer);
  }, [playing, speed, frames.length]);

  if (!open) return null;
  const frame = frames[index] ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-6"
      style={{ background: 'rgba(0, 0, 0, 0.28)' }}
      onMouseDown={() => setReplayOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="작업 기록"
        className="flex w-[860px] max-w-full flex-col overflow-hidden"
        style={{
          height: 560,
          maxHeight: 'calc(100vh - 48px)',
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 16,
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between px-4 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
          <div>
            <h2 className="text-sm font-medium">작업 기록</h2>
            <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              {frame ? `${frame.label} · ${new Date(frame.at).toLocaleString()}` : '보드 기록'}
            </p>
          </div>
          <button
            type="button"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
            aria-label="작업 기록 닫기"
            onClick={() => setReplayOpen(false)}
          >
            <X {...icon} />
          </button>
        </header>
        <div className="min-h-0 flex-1" style={{ borderBottom: '1px solid var(--bs-border)' }}>
          {loading ? (
            <div className="flex h-full items-center justify-center" style={{ color: 'var(--bs-muted)' }}>
              기록 불러오는 중
            </div>
          ) : error ? (
            <div className="flex h-full items-center justify-center px-6 text-center" style={{ color: 'var(--bs-secondary)' }}>
              {error}
            </div>
          ) : frame ? (
            <Stage frame={frame.document} />
          ) : (
            <div className="flex h-full items-center justify-center" style={{ color: 'var(--bs-muted)' }}>
              아직 기록이 없습니다
            </div>
          )}
        </div>
        <footer className="flex flex-col gap-3 px-4 py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="이전 단계"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg"
              style={{ border: '1px solid var(--bs-border)' }}
              disabled={frames.length === 0}
              onClick={() => {
                setPlaying(false);
                setIndex((current) => Math.max(0, current - 1));
              }}
            >
              <SkipBack {...icon} />
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1.5 rounded-full px-3"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
              aria-label={playing ? '일시정지' : '재생'}
              disabled={frames.length === 0}
              onClick={() => {
                if (playing) {
                  setPlaying(false);
                  return;
                }
                if (index >= frames.length - 1) setIndex(0);
                setPlaying(true);
              }}
            >
              {playing ? <Pause {...icon} /> : <Play {...icon} />}
              {playing ? '일시정지' : '재생'}
            </button>
            <button
              type="button"
              aria-label="다음 단계"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg"
              style={{ border: '1px solid var(--bs-border)' }}
              disabled={frames.length === 0}
              onClick={() => {
                setPlaying(false);
                setIndex((current) => Math.min(Math.max(0, frames.length - 1), current + 1));
              }}
            >
              <SkipForward {...icon} />
            </button>
            <div className="flex items-center rounded-full p-0.5" style={{ background: 'var(--bs-well)' }} role="group" aria-label="재생 속도">
              {SPEEDS.map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={speed === value}
                  className="rounded-full px-2.5 py-1"
                  style={{
                    background: speed === value ? 'var(--bs-card)' : 'transparent',
                    color: speed === value ? 'var(--bs-ink)' : 'var(--bs-muted)',
                  }}
                  onClick={() => setSpeed(value)}
                >
                  {value}x
                </button>
              ))}
            </div>
            <span className="ml-auto" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              {frames.length === 0 ? '0 / 0' : `${index + 1} / ${frames.length}`}
            </span>
          </div>
          <input
            aria-label="타임라인"
            type="range"
            min={0}
            max={Math.max(0, frames.length - 1)}
            value={frames.length === 0 ? 0 : index}
            disabled={frames.length === 0}
            onChange={(event) => {
              setPlaying(false);
              setIndex(Number(event.target.value));
            }}
          />
        </footer>
      </div>
    </div>
  );
}
