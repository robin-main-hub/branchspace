import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../../lib/api';
import { useBoardStore } from '../../store/board-store';

export function RemixModal() {
  const setRemixOpen = useBoardStore((state) => state.setRemixOpen);
  const selectBoard = useBoardStore((state) => state.selectBoard);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function adopt(boardId: string): Promise<void> {
    const boards = await api.boardList();
    useBoardStore.setState({ boards });
    await selectBoard(boardId);
    setRemixOpen(false);
  }

  const remixFromUrl = useCallback(async (): Promise<void> => {
    const target = url.trim();
    if (busy || target.length === 0) return;
    setBusy(true);
    setError('');
    try {
      const board = await api.shareRemixFromUrl(target);
      await adopt(board.id);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : '이 링크를 복제하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }, [url, busy]);

  const importFromFile = useCallback(async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const board = await api.shareRemixFromFile();
      if (board) await adopt(board.id);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : '이 파일을 가져오지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }, [busy]);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setRemixOpen(false);
        return;
      }
      if (event.key === 'Enter') {
        if (event.target instanceof HTMLTextAreaElement) return;
        event.preventDefault();
        void remixFromUrl();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [remixFromUrl]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0, 0, 0, 0.28)' }} onMouseDown={() => setRemixOpen(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="가져오기 또는 복제"
        className="w-full max-w-lg p-5"
        style={{
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 16,
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-medium">가져오기 · 복제</h2>
          <button type="button" aria-label="가져오기 닫기" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" onClick={() => setRemixOpen(false)}>
            <X strokeWidth={1.75} size={16} />
          </button>
        </div>
        {error ? <p className="mb-3" style={{ color: '#DC2626' }}>{error}</p> : null}
        <label className="mb-3 block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>BranchSpace 공유 주소</span>
          <input
            aria-label="공유 주소"
            className="w-full rounded-lg px-2.5 py-1.5 outline-none"
            style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
            placeholder="http://127.0.0.1:47840/s/board"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="rounded-lg px-3 py-1.5"
            style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
            disabled={busy || url.trim().length === 0}
            onClick={() => void remixFromUrl()}
          >
            주소에서 복제
          </button>
          <button
            type="button"
            className="rounded-lg px-3 py-1.5"
            style={{ border: '1px solid var(--bs-border)' }}
            disabled={busy}
            onClick={() => void importFromFile()}
          >
            .branchspace 파일 가져오기
          </button>
        </div>
      </div>
    </div>
  );
}
