export type SearchKeyAction = 'close' | 'prev' | 'next' | 'jump' | null;

export function searchKeyAction(event: { key: string }): SearchKeyAction {
  if (event.key === 'Escape') return 'close';
  if (event.key === 'ArrowDown') return 'next';
  if (event.key === 'ArrowUp') return 'prev';
  if (event.key === 'Enter') return 'jump';
  return null;
}
