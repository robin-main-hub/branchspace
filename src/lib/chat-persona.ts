export function personaIdFromNode(data: object): string | undefined {
  if (!('personaId' in data)) return undefined;
  const value = (data as { personaId?: unknown }).personaId;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
