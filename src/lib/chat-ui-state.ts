import type { ChatMessage } from './bindings';

export function messageShortcut(event: {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): 'regenerate' | 'editInBranch' | null {
  if (!event.altKey || event.metaKey || event.ctrlKey) return null;
  if (event.code === 'KeyR') return 'regenerate';
  if (event.code === 'KeyE') return 'editInBranch';
  return null;
}

export function shouldOfferSaveAndRerun(role: ChatMessage['role']): boolean {
  return role === 'user';
}

export function composerCanSubmit(text: string): boolean {
  return text.trim().length > 0;
}
