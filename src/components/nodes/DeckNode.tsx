import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../../lib/api';
import type { BoardNode } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { fanSlots, memberCard, resolveDeckStack, resolveImageUrl, type DeckCardLayer, type DeckPhotoLayer, type DeckStack } from './deck-preview';
import { canvasNodeLabel, NodeShell, readKind } from './NodeShell';

const icon = { strokeWidth: 1.75, size: 14 } as const;
const EMPTY_MEMBERS: BoardNode[] = [];
const EMPTY_MEMBER_ORDER: readonly string[] = [];

type DeckMemberCache = {
  nodes?: readonly BoardNode[];
  orderKey: string;
  contentKey: string;
  members: BoardNode[];
};

const deckMemberCaches = new Map<string, DeckMemberCache>();

function deckMemberSlice(deckId: string, nodes: readonly BoardNode[] | undefined, memberOrder: readonly string[]): BoardNode[] {
  const orderKey = memberOrder.join('\u0000');
  const cached = deckMemberCaches.get(deckId);
  if (cached && cached.nodes === nodes && cached.orderKey === orderKey) return cached.members;

  const byId = new Map<string, BoardNode>();
  if (nodes) {
    for (const node of nodes) byId.set(node.id, node);
  }
  const picked: BoardNode[] = [];
  const parts: string[] = [];
  for (const memberId of memberOrder) {
    const node = byId.get(memberId);
    if (!node) continue;
    picked.push(node);
    parts.push(memberId, JSON.stringify(node.data));
  }
  const contentKey = parts.join('\u0001');
  if (cached && cached.orderKey === orderKey && cached.contentKey === contentKey) {
    deckMemberCaches.set(deckId, { ...cached, nodes });
    return cached.members;
  }
  const members = picked.length === 0 ? EMPTY_MEMBERS : picked;
  deckMemberCaches.set(deckId, { nodes, orderKey, contentKey, members });
  return members;
}

export function DeckNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'deck'>>) {
  const data = readKind(raw, 'deck');
  const memberOrder = data?.memberOrder ?? EMPTY_MEMBER_ORDER;
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const members = useBoardStore(useShallow((state) => deckMemberSlice(id, state.document?.nodes, memberOrder)));
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const unstackDeck = useBoardStore((state) => state.unstackDeck);
  const [open, setOpen] = useState(data?.expanded ?? false);
  const [fanned, setFanned] = useState(false);

  useEffect(() => {
    return () => {
      deckMemberCaches.delete(id);
    };
  }, [id]);

  if (!data) return null;

  function move(memberId: string, direction: -1 | 1) {
    if (!data) return;
    const order = [...data.memberOrder];
    const index = order.indexOf(memberId);
    const next = index + direction;
    const swap = order[next];
    if (index < 0 || !swap || next < 0 || next >= order.length) return;
    order[index] = swap;
    order[next] = memberId;
    void updateNodeData(id, { ...data, memberOrder: order });
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      variant="deck"
      fanned={fanned}
      onFannedChange={setFanned}
      title={data.title.trim() || 'Deck'}
      minWidth={200}
      minHeight={240}
      onTitleChange={(title) => void updateNodeData(id, { ...data, title })}
      headerExtra={null}
    >
      <div className="flex flex-1 flex-col gap-2 p-3">
        <DeckFan stack={resolveDeckStack(members, boardId, api.assetUrl)} />
        <div className="mt-auto bs-card-actions flex items-center justify-between gap-2">
          <span
            className="nodrag nopan rounded-full px-2 py-0.5"
            style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 11 }}
          >
            {data.memberOrder.length} cards
          </span>
          <button
            type="button"
            className="nodrag nopan rounded-lg px-2 py-1"
            style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
            onClick={() => {
              setOpen(true);
              void updateNodeData(id, { ...data, expanded: true });
            }}
          >
            Open deck
          </button>
        </div>
      </div>
      {open
        ? createPortal(
            <div className="fixed inset-0 z-[80] flex items-center justify-center p-6" style={{ background: 'rgba(0,0,0,0.28)' }}>
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Deck"
                className="flex max-h-[80vh] w-full max-w-3xl flex-col gap-3 overflow-auto p-4"
                style={{ background: 'var(--bs-card)', borderRadius: 16, boxShadow: 'var(--bs-node-shadow)' }}
              >
                <div className="flex items-center justify-between">
                  <h2 style={{ color: 'var(--bs-ink)', fontSize: 13 }}>{data.title}</h2>
                  <div className="flex gap-2">
                    <button type="button" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={() => void unstackDeck(id)}>
                      Unstack
                    </button>
                    <button
                      type="button"
                      style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                      onClick={() => {
                        setOpen(false);
                        void updateNodeData(id, { ...data, expanded: false });
                      }}
                    >
                      Close
                    </button>
                  </div>
                </div>
                {members.length === 0 ? <p style={{ color: 'var(--bs-muted)', fontSize: 13 }}>This deck is empty</p> : null}
                <div className="grid grid-cols-2 gap-2">
                  {members.map((member) => (
                    <article key={member.id} className="bs-node-card p-3">
                      <h3 style={{ color: 'var(--bs-ink)', fontSize: 13 }}>{canvasNodeLabel(member)}</h3>
                      <div className="mt-2 min-h-16 overflow-hidden rounded-xl" style={{ background: 'var(--bs-well)' }}>
                        <MemberPreview node={member} boardId={boardId} />
                      </div>
                      <div className="mt-2 flex gap-1">
                        <button type="button" aria-label="Move earlier" onClick={() => move(member.id, -1)}>
                          <ChevronUp {...icon} />
                        </button>
                        <button type="button" aria-label="Move later" onClick={() => move(member.id, 1)}>
                          <ChevronDown {...icon} />
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </NodeShell>
  );
}

function DeckFan({ stack }: { stack: DeckStack | null }) {
  if (!stack) return null;
  if (stack.mode === 'photos') return <PhotoFan layers={stack.layers} />;
  return <CardFan layers={stack.layers} />;
}

function PhotoFan({ layers }: { layers: readonly DeckPhotoLayer[] }) {
  const slots = fanSlots(layers);
  if (!slots) return null;
  return (
    <div className="bs-deck-fan nodrag nopan">
      <PhotoCard slot="left" photo={slots.left} />
      <PhotoCard slot="right" photo={slots.right} />
      <PhotoCard slot="front" photo={slots.front} />
    </div>
  );
}

function CardFan({ layers }: { layers: readonly DeckCardLayer[] }) {
  const slots = fanSlots(layers);
  if (!slots) return null;
  return (
    <div className="bs-deck-fan nodrag nopan">
      <MiniCard slot="left" card={slots.left} />
      <MiniCard slot="right" card={slots.right} />
      <MiniCard slot="front" card={slots.front} />
    </div>
  );
}

function MemberPreview({ node, boardId }: { node: BoardNode; boardId: string }) {
  const data = node.data;
  if (data.kind === 'image' && data.storageName) {
    return <img src={resolveImageUrl(data.storageName, boardId, api.assetUrl)} alt={data.alt ?? ''} className="h-24 w-full object-cover" />;
  }
  const preview = memberCard(node);
  return (
    <div className="p-3">
      <p className="truncate" style={{ color: 'var(--bs-ink)', fontSize: 12, fontWeight: 500 }}>{preview.title}</p>
      <p className="mt-1 line-clamp-3" style={{ color: 'var(--bs-muted)', fontSize: 11, lineHeight: '15px' }}>{preview.excerpt || 'No preview yet'}</p>
    </div>
  );
}

function PhotoCard({ slot, photo }: { slot: 'left' | 'right' | 'front'; photo: DeckPhotoLayer }) {
  return (
    <div className="bs-deck-layer" data-slot={slot} aria-hidden={slot === 'front' ? undefined : true}>
      <img className="bs-deck-shot" src={photo.url} alt={slot === 'front' ? photo.alt : ''} draggable={false} />
    </div>
  );
}

function MiniCard({ slot, card }: { slot: 'left' | 'right' | 'front'; card: DeckCardLayer }) {
  return (
    <div className="bs-deck-layer" data-slot={slot} aria-hidden={slot === 'front' ? undefined : true}>
      <div className="flex h-full flex-col justify-end gap-0.5 p-2">
        <p className="truncate" style={{ color: 'var(--bs-ink)', fontSize: 11, fontWeight: 500 }}>
          {card.title}
        </p>
        {card.excerpt ? (
          <p className="line-clamp-2" style={{ color: 'var(--bs-muted)', fontSize: 10, lineHeight: '13px' }}>
            {card.excerpt}
          </p>
        ) : null}
      </div>
    </div>
  );
}
