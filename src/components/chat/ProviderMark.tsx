import { PROVIDER_MARK_DEFAULT_SIZE, providerMarkShapes, type MarkShape, type ProviderMarkKind } from './provider-marks';

type ProviderMarkProps = {
  kind: ProviderMarkKind;
  size?: number;
};

export function ProviderMark({ kind, size = PROVIDER_MARK_DEFAULT_SIZE }: ProviderMarkProps) {
  const shapes = providerMarkShapes(kind);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      style={{ display: 'block', flexShrink: 0 }}
    >
      {shapes.map((shape, index) => (
        <MarkShapeView key={`${kind}-${shape.tag}-${index}`} shape={shape} />
      ))}
    </svg>
  );
}

function MarkShapeView({ shape }: { shape: MarkShape }) {
  if (shape.tag === 'path' && shape.d) {
    return (
      <path
        d={shape.d}
        fill={shape.fill ?? 'none'}
        stroke={shape.stroke}
        strokeWidth={shape.strokeWidth}
        strokeLinecap={shape.strokeLinecap}
        strokeLinejoin={shape.strokeLinejoin}
      />
    );
  }
  if (shape.tag === 'circle' && shape.cx !== undefined && shape.cy !== undefined && shape.r !== undefined) {
    return (
      <circle
        cx={shape.cx}
        cy={shape.cy}
        r={shape.r}
        fill={shape.fill ?? 'none'}
        stroke={shape.stroke}
        strokeWidth={shape.strokeWidth}
      />
    );
  }
  if (shape.tag === 'rect' && shape.x !== undefined && shape.y !== undefined && shape.width !== undefined && shape.height !== undefined) {
    return (
      <rect
        x={shape.x}
        y={shape.y}
        width={shape.width}
        height={shape.height}
        rx={shape.rx}
        fill={shape.fill ?? 'none'}
        stroke={shape.stroke}
        strokeWidth={shape.strokeWidth}
      />
    );
  }
  if (shape.tag === 'polygon' && shape.points) {
    return (
      <polygon
        points={shape.points}
        fill={shape.fill ?? 'none'}
        stroke={shape.stroke}
        strokeWidth={shape.strokeWidth}
        strokeLinejoin={shape.strokeLinejoin}
      />
    );
  }
  return null;
}
