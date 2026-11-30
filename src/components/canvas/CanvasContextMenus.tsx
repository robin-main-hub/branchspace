import { useState } from 'react';
import {
  FileText,
  Frame,
  Globe,
  Group,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  MessageSquare,
  PenLine,
  Clapperboard,
  StickyNote,
} from 'lucide-react';
import { useReactFlow } from '@xyflow/react';
import type { BoardNode, NodeType } from '../../lib/bindings';
import { api } from '../../lib/api';
import { useBoardStore, type CanvasContextMenu } from '../../store/board-store';
import { reportModuleError, useModulesStore } from '../../store/modules-store';
import { useSettingsStore } from '../../store/settings-store';
import { useCanvasFilterStore } from '../../modules/vellote/canvas/filter-store';

// Build-time Refero query: "canvas context menu zoom controls" (web).
// Mural 2b0da91d-a35d-4da0-befc-eafadfd5d2c7: contextual action groups;
// Endless c8aaf4bf-63ec-4439-8c64-cc9140bdcc84: compact side zoom controls.
// Adopt those placements; reject gradients and large tutorial overlays.
// Translate surfaces, borders, text and elevation into existing --bs-* tokens.
// The project design system remains authoritative; no runtime dependency.

const icon = { strokeWidth: 1.75, size: 14 } as const;

const ADDABLE: Array<{ type: NodeType; label: string; icon: typeof MessageSquare }> = [
  { type: 'chat', label: 'Chat', icon: MessageSquare },
  { type: 'image', label: 'Image', icon: ImageIcon },
  { type: 'note', label: 'Note', icon: StickyNote },
  { type: 'document', label: 'Document', icon: FileText },
  { type: 'webpage', label: 'Web page', icon: Globe },
  { type: 'mediaPost', label: 'Media', icon: Clapperboard },
  { type: 'sketch', label: 'Sketch', icon: PenLine },
  { type: 'group', label: 'Group', icon: Group },
  { type: 'deck', label: 'Deck', icon: Layers },
];

const TINTS: Array<{ id: string; label: string; value: string | null }> = [
  { id: 'none', label: 'Default', value: null },
  { id: 'stone', label: 'Stone', value: '#F5F5F4' },
  { id: 'paper', label: 'Paper', value: '#FFF7ED' },
  { id: 'warm', label: 'Warm', value: '#FFEDD5' },
  { id: 'sage', label: 'Sage', value: '#DCFCE7' },
  { id: 'sky', label: 'Sky', value: '#E0F2FE' },
  { id: 'lavender', label: 'Lavender', value: '#EDE9FE' },
  { id: 'rose', label: 'Rose', value: '#FEE2E2' },
];

const itemClass =
  'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10';

function MenuItem({ label, onClick, danger, disabled, title }: { label: string; onClick: () => void; danger?: boolean; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      title={title}
      className={danger ? `${itemClass} text-red-600 dark:text-red-400 hover:bg-red-500/10` : itemClass}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function PaneMenu({ menu }: { menu: Extract<CanvasContextMenu, { kind?: 'pane' }> }) {
  const flow = useReactFlow();
  const addNode = useBoardStore((state) => state.addNode);
  const tidyUpLayout = useBoardStore((state) => state.tidyUpLayout);
  const createAndPlacePage = useBoardStore((state) => state.createAndPlacePage);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  return (
    <>
      {ADDABLE.map((entry) => {
        const Icon = entry.icon;
        return (
          <button
            key={entry.type}
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              const position = flow.screenToFlowPosition({ x: menu.x, y: menu.y });
              void addNode(entry.type, position);
              closeContextMenu();
            }}
          >
            <Icon {...icon} />
            {entry.label}
          </button>
        );
      })}
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        onClick={() => {
          const position = flow.screenToFlowPosition({ x: menu.x, y: menu.y });
          void createAndPlacePage(undefined, undefined, position).catch(reportModuleError);
          closeContextMenu();
        }}
      >
        <FileText {...icon} />
        문서
      </button>
      <div className="my-1 h-px" style={{ background: 'var(--bs-border)' }} />
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        onClick={() => {
          void tidyUpLayout();
          closeContextMenu();
        }}
      >
        <LayoutGrid {...icon} />
        Tidy up
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        onClick={() => {
          void flow.fitView({ duration: 350, padding: 0.2 });
          closeContextMenu();
        }}
      >
        <Frame {...icon} />
        Fit view
      </button>
    </>
  );
}

function EdgeMenu({ menu }: { menu: Extract<CanvasContextMenu, { kind: 'edge' }> }) {
  const setEdgeLabel = useBoardStore((state) => state.setEdgeLabel);
  const reverseEdge = useBoardStore((state) => state.reverseEdge);
  const pinRelevanceEdge = useBoardStore((state) => state.pinRelevanceEdge);
  const deleteEdges = useBoardStore((state) => state.deleteEdges);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  if (menu.isRelevance) {
    return (
      <>
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          onClick={() => {
            if (menu.sourceNodeId && menu.targetNodeId) {
              void pinRelevanceEdge(menu.sourceNodeId, menu.targetNodeId, menu.reason).catch(reportModuleError);
            }
            closeContextMenu();
          }}
        >
          실선으로 고정
        </button>
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          onClick={() => {
            useCanvasFilterStore.getState().setShowRelevanceOverlay(false);
            closeContextMenu();
          }}
        >
          관련선 숨기기
        </button>
      </>
    );
  }
  return (
    <>
      <div className="grid grid-cols-3 gap-1 p-1">
        {(['참고', '선행', '후속'] as const).map((preset) => (
          <button
            key={preset}
            type="button"
            role="menuitem"
            className="rounded-lg px-2 py-1.5 text-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            onClick={() => {
              void setEdgeLabel(menu.edgeId, preset).catch(reportModuleError);
              closeContextMenu();
            }}
          >
            {preset}
          </button>
        ))}
      </div>
      {menu.currentLabel ? (
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          onClick={() => {
            void setEdgeLabel(menu.edgeId, null).catch(reportModuleError);
            closeContextMenu();
          }}
        >
          라벨 지우기
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        onClick={() => {
          void reverseEdge(menu.edgeId).catch(() => undefined);
          closeContextMenu();
        }}
      >
        방향 뒤집기
      </button>
      <div className="my-1 h-px" style={{ background: 'var(--bs-border)' }} />
      <button
        type="button"
        role="menuitem"
        className={`${itemClass} text-red-600 dark:text-red-400 hover:bg-red-500/10`}
        onClick={() => {
          void deleteEdges([menu.edgeId]).catch(reportModuleError);
          closeContextMenu();
        }}
      >
        연결선 삭제
      </button>
    </>
  );
}

function chatText(node: BoardNode): string {
  if (node.data.kind !== 'chat') return '';
  return node.data.messages
    .map((message) => message.parts.map((part) => (part.kind === 'text' || part.kind === 'reasoning' ? part.text : '')).join(' '))
    .join('\n');
}

function NodeMenu({ menu }: { menu: Extract<CanvasContextMenu, { kind: 'node' }> }) {
  const node = useBoardStore((state) => state.document?.nodes.find((entry) => entry.id === menu.nodeId));
  const createBranch = useBoardStore((state) => state.createBranch);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const duplicateSelected = useBoardStore((state) => state.duplicateSelected);
  const setNodeColor = useBoardStore((state) => state.setNodeColor);
  const ungroupNode = useBoardStore((state) => state.ungroupNode);
  const unstackDeck = useBoardStore((state) => state.unstackDeck);
  const toggleDeckExpanded = useBoardStore((state) => state.toggleDeckExpanded);
  const expandRelatedPages = useBoardStore((state) => state.expandRelatedPages);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  if (!node) return null;
  const isPage = node.data.kind === 'page';
  const url = node.data.kind === 'webpage' || node.data.kind === 'mediaPost' ? node.data.url : null;
  const storageName = node.data.kind === 'document' ? node.data.meta.storageName : node.data.kind === 'image' ? node.data.storageName : undefined;
  const hasLocalFile = Boolean(storageName && !/^(data:|https?:|blob:)/i.test(storageName));
  const hasUserMessage = node.data.kind === 'chat' && node.data.messages.some((message) => message.role === 'user');

  const generateTitle = () => {
    const state = useBoardStore.getState();
    const document = state.document;
    const current = document?.nodes.find((entry) => entry.id === menu.nodeId);
    if (!document || !current || current.data.kind !== 'chat') {
      closeContextMenu();
      return;
    }
    const text = chatText(current);
    if (!text.trim()) {
      closeContextMenu();
      return;
    }
    closeContextMenu();
    let output = '';
    void api
      .generateTitle(
        { boardId: document.id, nodeId: menu.nodeId, text, baseRevision: document.revision, ...(useSettingsStore.getState().config.defaultTitleModel ? { model: useSettingsStore.getState().config.defaultTitleModel! } : {}) },
        (event) => {
          if (event.type === 'textDelta') output += event.text;
        },
      )
      .then(async () => {
        if (useBoardStore.getState().document?.id !== document.id) return;
        if (api.isTauriRuntime()) {
          const refreshed = await api.boardLoad(document.id);
          if (useBoardStore.getState().document?.id !== document.id) return;
          useBoardStore.getState().adoptReloadedBoard(refreshed);
        }
        const trimmed = output.trim();
        if (!trimmed) return;
        const latest = useBoardStore.getState().document?.nodes.find((entry) => entry.id === menu.nodeId);
        if (!latest || latest.data.kind !== 'chat') return;
        return useBoardStore.getState().updateNodeData(menu.nodeId, { ...latest.data, title: trimmed });
      })
      .catch(reportModuleError);
  };

  return (
    <>
      {node.data.kind === 'chat' ? (
        <>
          <MenuItem
            label="New branch"
            onClick={() => {
              void createBranch(menu.nodeId).catch(reportModuleError);
              closeContextMenu();
            }}
          />
          <MenuItem label="Generate title" onClick={generateTitle} disabled={!hasUserMessage} title={hasUserMessage ? undefined : 'Send a message first'} />
        </>
      ) : null}
      {url ? (
        <MenuItem
          label="Open link"
          onClick={() => {
            void api.openExternalUrl(url).catch(reportModuleError);
            closeContextMenu();
          }}
        />
      ) : null}
      {hasLocalFile ? (
        <MenuItem
          label="Reveal in folder"
          onClick={() => {
            const boardId = useBoardStore.getState().document?.id;
            if (!boardId) {
              closeContextMenu();
              return;
            }
            void api.revealNodeFile(boardId, menu.nodeId).catch(reportModuleError);
            closeContextMenu();
          }}
        />
      ) : null}
      {node.data.kind === 'deck' ? (
        <>
          <MenuItem
            label="Open deck"
            onClick={() => {
              if (node.data.kind === 'deck' && !node.data.expanded) void toggleDeckExpanded(menu.nodeId).catch(reportModuleError);
              closeContextMenu();
            }}
          />
          <MenuItem
            label="Unstack"
            onClick={() => {
              void unstackDeck(menu.nodeId).catch(reportModuleError);
              closeContextMenu();
            }}
          />
        </>
      ) : null}
      {node.data.kind === 'group' ? (
        <MenuItem
          label="Ungroup"
          onClick={() => {
            void ungroupNode(menu.nodeId).catch(reportModuleError);
            closeContextMenu();
          }}
        />
      ) : null}
      {node.data.kind === 'page' ? (
        <>
          <MenuItem
            label="Open"
            onClick={() => {
              const pageId = node.data.kind === 'page' ? node.data.pageId : null;
              if (pageId) void useModulesStore.getState().openPage(pageId).catch(reportModuleError);
              closeContextMenu();
            }}
          />
          <MenuItem
            label="연결 문서 펼치기"
            onClick={() => {
              void expandRelatedPages(menu.nodeId).catch(reportModuleError);
              closeContextMenu();
            }}
          />
        </>
      ) : null}
      <div className="my-1 h-px" style={{ background: 'var(--bs-border)' }} />
      <div className="flex items-center gap-1.5 px-2 py-1" role="group" aria-label="Color">
        {TINTS.map((swatch) => (
          <button
            key={swatch.id}
            type="button"
            role="menuitem"
            aria-label={swatch.label}
            title={swatch.label}
            className="h-4 w-4 rounded-full hover:scale-110"
            style={{ background: swatch.value ?? 'var(--bs-card)', border: '1px solid var(--bs-border)' }}
            onClick={() => {
              void setNodeColor(menu.nodeId, swatch.value).catch(reportModuleError);
              closeContextMenu();
            }}
          />
        ))}
      </div>
      {isPage ? null : (
        <MenuItem
          label="Duplicate"
          onClick={() => {
            useBoardStore.setState({ selectedNodeIds: [menu.nodeId] });
            void duplicateSelected().catch(reportModuleError);
            closeContextMenu();
          }}
        />
      )}
      {confirmingDelete ? (
        <div className="flex items-center justify-between gap-1 px-2 py-1.5" role="group" aria-label="삭제할까요?">
          <span style={{ fontSize: 12 }}>삭제할까요?</span>
          <span className="flex gap-1">
            <button
              type="button"
              role="menuitem"
              className="rounded-md px-2 py-0.5 hover:bg-black/5 dark:hover:bg-white/10"
              onClick={() => setConfirmingDelete(false)}
            >
              취소
            </button>
            <button
              type="button"
              role="menuitem"
              className="rounded-md px-2 py-0.5 text-red-600 dark:text-red-400 hover:bg-red-500/10"
              onClick={() => {
                void deleteNodes([menu.nodeId]).catch(reportModuleError);
                closeContextMenu();
              }}
            >
              삭제
            </button>
          </span>
        </div>
      ) : (
        <MenuItem label="Delete" danger onClick={() => setConfirmingDelete(true)} />
      )}
    </>
  );
}

function SelectionMenu({ menu }: { menu: Extract<CanvasContextMenu, { kind: 'selection' }> }) {
  const canDuplicate = useBoardStore((state) => state.document?.nodes.some((node) => menu.nodeIds.includes(node.id) && node.type !== 'page') ?? false);
  const prepareSelection = () => useBoardStore.getState().setSelectedNodeIds(menu.nodeIds);
  const groupSelected = useBoardStore((state) => state.groupSelected);
  const stackSelected = useBoardStore((state) => state.stackSelected);
  const alignTop = useBoardStore((state) => state.alignTop);
  const distributeHorizontal = useBoardStore((state) => state.distributeHorizontal);
  const distributeVertical = useBoardStore((state) => state.distributeVertical);
  const tidyUpLayout = useBoardStore((state) => state.tidyUpLayout);
  const duplicateSelected = useBoardStore((state) => state.duplicateSelected);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  return (
    <>
      <MenuItem
        label="Group"
        onClick={() => {
          prepareSelection();
          void groupSelected().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      <MenuItem
        label="Deck"
        onClick={() => {
          prepareSelection();
          void stackSelected().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      <MenuItem
        label="Align Top"
        onClick={() => {
          prepareSelection();
          void alignTop().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      <MenuItem
        label="Distribute Horizontal"
        onClick={() => {
          prepareSelection();
          void distributeHorizontal().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      <MenuItem
        label="Distribute Vertical"
        onClick={() => {
          prepareSelection();
          void distributeVertical().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      <MenuItem
        label="Tidy up"
        onClick={() => {
          prepareSelection();
          void tidyUpLayout().catch(reportModuleError);
          closeContextMenu();
        }}
      />
      {canDuplicate ? <MenuItem
        label="Duplicate"
        onClick={() => {
          prepareSelection();
          void duplicateSelected().catch(reportModuleError);
          closeContextMenu();
        }}
      /> : null}
      {confirmingDelete ? (
        <div className="flex items-center justify-between gap-1 px-2 py-1.5" role="group" aria-label="선택 삭제할까요?">
          <span style={{ fontSize: 12 }}>선택 삭제할까요?</span>
          <span className="flex gap-1">
            <button
              type="button"
              role="menuitem"
              className="rounded-md px-2 py-0.5 hover:bg-black/5 dark:hover:bg-white/10"
              onClick={() => setConfirmingDelete(false)}
            >
              취소
            </button>
            <button
              type="button"
              role="menuitem"
              className="rounded-md px-2 py-0.5 text-red-600 dark:text-red-400 hover:bg-red-500/10"
              onClick={() => {
                const ids = menu.nodeIds;
                void deleteNodes(ids).catch(reportModuleError);
                closeContextMenu();
              }}
            >
              삭제
            </button>
          </span>
        </div>
      ) : (
        <MenuItem label="선택 삭제" danger onClick={() => setConfirmingDelete(true)} />
      )}
    </>
  );
}

const menuLabel: Record<string, string> = {
  pane: 'Canvas menu',
  edge: '연결선 메뉴',
  node: 'Node menu',
  selection: 'Selection menu',
};

export function CanvasContextMenus({ menu, top, left }: { menu: CanvasContextMenu; top: number; left: number }) {
  const kind = menu.kind ?? 'pane';
  const key = `${kind}:${menu.x}:${menu.y}:${menu.kind === 'node' ? menu.nodeId : ''}:${menu.kind === 'edge' ? menu.edgeId : ''}:${menu.kind === 'selection' ? menu.nodeIds.join(',') : ''}`;
  return (
    <div
      role="menu"
      aria-label={menuLabel[kind] ?? 'Canvas menu'}
      className="fixed z-50 w-52 p-1.5"
      style={{
        top,
        left,
        background: 'var(--bs-card)',
        border: '1px solid var(--bs-border)',
        borderRadius: 12,
        boxShadow: 'var(--bs-node-shadow)',
        color: 'var(--bs-ink)',
        maxHeight: 'calc(100vh - 16px)',
        overflowY: 'auto',
      }}
    >
      {kind === 'edge' ? (
        <EdgeMenu key={key} menu={menu as Extract<CanvasContextMenu, { kind: 'edge' }>} />
      ) : kind === 'node' ? (
        <NodeMenu key={key} menu={menu as Extract<CanvasContextMenu, { kind: 'node' }>} />
      ) : kind === 'selection' ? (
        <SelectionMenu key={key} menu={menu as Extract<CanvasContextMenu, { kind: 'selection' }>} />
      ) : (
        <PaneMenu key={key} menu={menu as Extract<CanvasContextMenu, { kind?: 'pane' }>} />
      )}
    </div>
  );
}
