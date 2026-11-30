import { type Node, type NodeProps } from '@xyflow/react';
import { useBoardStore } from '../../store/board-store';
import { NodeShell, readKind } from './NodeShell';

export function GroupNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'group'>>) {
  const data = readKind(raw, 'group');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const ungroupNode = useBoardStore((state) => state.ungroupNode);

  if (!data) return null;

  async function tidy() {
    const document = useBoardStore.getState().document;
    if (!document) return;
    const members = document.nodes.filter((node) => node.parentId === id);
    if (members.length === 0) return;
    await useBoardStore.getState().tidyUpLayout(members.map((node) => node.id));
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      variant="group"
      title={data.title.trim() || '그룹'}
      minWidth={240}
      minHeight={160}
      onTitleChange={(title) => void updateNodeData(id, { ...data, title })}
      headerExtra={
        <span className="flex items-center gap-1">
          <button type="button" style={{ color: 'var(--bs-ink)', fontSize: 12 }} onClick={() => void tidy()}>
            자동 정렬
          </button>
          <button type="button" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={() => void ungroupNode(id)}>
            그룹 해제
          </button>
        </span>
      }
    />
  );
}
