import { BookOpen, Clapperboard, FileText, Globe, Image as ImageIcon, MessageSquare, PenLine, Search, StickyNote } from 'lucide-react';
import type { NodeType } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { reportModuleError } from '../../store/modules-store';

const icon = { strokeWidth: 2, size: 18 } as const;

const FILLED_ACCENTS = new Set<NodeType>(['chat', 'note', 'mediaPost']);

const TOOLS: Array<{ type: NodeType; label: string; icon: typeof MessageSquare }> = [
  { type: 'chat', label: 'AI 채팅', icon: MessageSquare },
  { type: 'image', label: '이미지', icon: ImageIcon },
  { type: 'note', label: '노트', icon: StickyNote },
  { type: 'document', label: '첨부 파일', icon: FileText },
  { type: 'mediaPost', label: '영상 · 미디어', icon: Clapperboard },
  { type: 'webpage', label: '웹페이지', icon: Globe },
  { type: 'sketch', label: '스케치', icon: PenLine },
];

export function BottomDock() {
  const addNode = useBoardStore((state) => state.addNode);
  const setSearchOpen = useBoardStore((state) => state.setSearchOpen);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center">
      <nav
        className="bs-dock pointer-events-auto flex items-center gap-1 px-2"
        style={{ boxShadow: '0 8px 28px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.05)' }}
        aria-label="카드 만들기"
      >
        <button type="button" className="bs-dock-button inline-flex h-9 w-9 items-center justify-center rounded-xl hover:bg-black/5 dark:hover:bg-white/10" style={{ color: 'var(--bs-ink)' }} aria-label="문서" title="문서" onClick={() => void useBoardStore.getState().createAndPlacePage().catch(reportModuleError)}><BookOpen {...icon} /></button>
        {TOOLS.map((tool) => {
          const Icon = tool.icon;
          return (
            <button
              key={tool.type}
              type="button"
              className="bs-dock-button inline-flex h-9 w-9 items-center justify-center rounded-xl hover:bg-black/5 dark:hover:bg-white/10"
              style={{ color: 'var(--bs-ink)' }}
              aria-label={`${tool.label} 추가`}
              title={`${tool.label} 추가`}
              onClick={() => void addNode(tool.type)}
            >
              <Icon {...icon} fill={FILLED_ACCENTS.has(tool.type) ? 'currentColor' : 'none'} fillOpacity={FILLED_ACCENTS.has(tool.type) ? 0.12 : undefined} />
            </button>
          );
        })}
        <span className="mx-1 h-5 w-px" style={{ background: 'var(--bs-border)' }} aria-hidden />
        <button
          type="button"
          className="bs-dock-button inline-flex h-9 w-9 items-center justify-center rounded-xl hover:bg-black/5 dark:hover:bg-white/10"
          style={{ color: 'var(--bs-ink)' }}
          aria-label="검색 (Cmd+K)"
          title="검색 (Cmd/Ctrl+K)"
          aria-keyshortcuts="Meta+k Control+k"
          onClick={() => setSearchOpen(true)}
        >
          <Search {...icon} />
        </button>
      </nav>
    </div>
  );
}
