import type { BoardNode, ChatMessage } from '../../lib/bindings';

export type DeckAssetUrl = (boardId: string, storageName: string, folder: 'images') => string;

export type DeckPhotoLayer = {
  id: string;
  url: string;
  alt: string;
};

export type DeckCardLayer = {
  id: string;
  title: string;
  excerpt: string;
};

export type DeckStack =
  | { mode: 'photos'; layers: DeckPhotoLayer[] }
  | { mode: 'cards'; layers: DeckCardLayer[] };

export type FanSlots<T> = {
  left: T;
  right: T;
  front: T;
};

export function resolveImageUrl(storageName: string, boardId: string, assetUrl: DeckAssetUrl): string {
  if (storageName.startsWith('data:')) return storageName;
  if (!boardId) return '';
  return assetUrl(boardId, storageName, 'images');
}

export function resolveDeckStack(members: readonly BoardNode[], boardId: string, assetUrl: DeckAssetUrl): DeckStack | null {
  const photos: DeckPhotoLayer[] = [];
  for (const member of members) {
    if (member.data.kind !== 'image') continue;
    const storageName = member.data.storageName;
    if (!storageName) continue;
    const url = resolveImageUrl(storageName, boardId, assetUrl);
    if (!url) continue;
    photos.push({
      id: member.id,
      url,
      alt: member.data.alt?.trim() || 'Image',
    });
    if (photos.length === 3) break;
  }
  if (photos.length > 0) return { mode: 'photos', layers: photos };

  const cards: DeckCardLayer[] = [];
  for (const member of members) {
    if (member.data.kind === 'image') continue;
    cards.push(memberCard(member));
    if (cards.length === 3) break;
  }
  if (cards.length === 0) return null;
  return { mode: 'cards', layers: cards };
}

export function fanSlots<T>(layers: readonly T[]): FanSlots<T> | null {
  const front = layers[0];
  if (front === undefined) return null;
  return {
    front,
    right: layers[1] ?? front,
    left: layers[2] ?? layers[1] ?? front,
  };
}

export function memberCard(member: BoardNode): DeckCardLayer {
  const preview = memberPreview(member);
  return { id: member.id, title: preview.title, excerpt: preview.excerpt };
}

function memberPreview(member: BoardNode): { title: string; excerpt: string } {
  const data = member.data;
  switch (data.kind) {
    case 'page':
      return { title: data.title ?? '문서', excerpt: '' };
    case 'note':
      return { title: noteTitle(data.markdown), excerpt: noteExcerpt(data.markdown) };
    case 'document':
      return { title: data.meta.displayName.trim() || 'Document', excerpt: clip(data.text ?? '') };
    case 'chat':
      return { title: data.title?.trim() || 'Chat', excerpt: chatExcerpt(data.messages) };
    case 'webpage':
      return { title: data.title?.trim() || 'Web page', excerpt: clip(data.excerpt ?? data.markdown ?? data.url) };
    case 'mediaPost':
      return { title: data.title?.trim() || 'Media', excerpt: clip(data.transcript ?? data.url) };
    case 'sketch':
      return { title: 'Sketch', excerpt: '' };
    case 'group':
      return { title: data.title.trim() || 'Group', excerpt: '' };
    case 'deck':
      return { title: data.title.trim() || 'Deck', excerpt: '' };
    case 'image':
      return { title: data.alt?.trim() || 'Image', excerpt: '' };
    default: {
      const unreachable: never = data;
      return unreachable;
    }
  }
}

function noteTitle(markdown: string): string {
  const line = markdown.split('\n').find((item) => item.trim());
  const title = line?.replace(/^#+\s*/, '').trim();
  return title || 'Note';
}

function noteExcerpt(markdown: string): string {
  const lines = markdown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const rest = lines.slice(1).map((line) => line.replace(/^#{1,6}\s*/, '').replace(/^[-*]\s+/, ''));
  return clip(rest.join(' '));
}

function chatExcerpt(messages: readonly ChatMessage[]): string {
  const chunks: string[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.kind === 'text' && part.text.trim()) chunks.push(part.text.trim());
    }
  }
  const tail = chunks.slice(-2).join(' ');
  return clip(tail);
}

function clip(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}
