export type MissingPageCardProps = {
  title: string;
  onRemoveCard: () => void;
};

export function MissingPageCard({ title, onRemoveCard }: MissingPageCardProps) {
  return (
    <div
      className="nodrag nopan"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 14,
        borderRadius: 16,
        border: '1px dashed var(--bs-border)',
        background: 'var(--bs-card)',
        boxShadow: 'var(--bs-node-shadow)',
        color: 'var(--bs-secondary)',
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <p style={{ margin: 0, color: 'var(--bs-muted)', fontSize: 12 }}>이 기기에 없는 문서</p>
      <p
        style={{
          margin: 0,
          color: 'var(--bs-ink)',
          fontSize: 14,
          fontWeight: 560,
          lineHeight: 1.4,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {title}
      </p>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRemoveCard();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        style={{
          alignSelf: 'flex-start',
          height: 28,
          padding: '0 10px',
          borderRadius: 8,
          border: '1px solid var(--bs-border)',
          background: 'var(--bs-well)',
          color: 'var(--bs-secondary)',
          font: 'inherit',
          fontSize: 12,
          cursor: 'pointer',
        }}
      >
        카드 제거
      </button>
    </div>
  );
}
