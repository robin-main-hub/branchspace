import type { NodeTypes } from '@xyflow/react';
import type { NodeType } from '../../lib/bindings';
import { ChatNode } from './ChatNode';
import { DeckNode } from './DeckNode';
import { DocumentNode } from './DocumentNode';
import { GroupNode } from './GroupNode';
import { ImageNode } from './ImageNode';
import { MediaPostNode } from './MediaPostNode';
import { NoteNode } from './NoteNode';
import { PageNode } from './PageNode';
import { SketchNode } from './SketchNode';
import { WebpageNode } from './WebpageNode';

export const nodeTypes = {
  chat: ChatNode,
  note: NoteNode,
  document: DocumentNode,
  image: ImageNode,
  webpage: WebpageNode,
  mediaPost: MediaPostNode,
  media_post: MediaPostNode,
  sketch: SketchNode,
  group: GroupNode,
  deck: DeckNode,
  page: PageNode,
} satisfies Record<NodeType | 'media_post', NodeTypes[string]>;
