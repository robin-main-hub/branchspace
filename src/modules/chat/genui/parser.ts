import type {
  GenUiBarItem,
  GenUiCalloutTone,
  GenUiComponent,
  GenUiDocument,
  GenUiMetricItem,
  GenUiProgressItem,
} from './types';

const MAX_COMPONENTS = 24;
const MAX_ITEMS = 32;
const MAX_COLUMNS = 12;
const MAX_ROWS = 50;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asDisplayString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeComponent(raw: unknown): GenUiComponent | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const type = asNonEmptyString(rec.type)?.toLowerCase();
  if (!type) return null;

  if (type === 'metrics' && Array.isArray(rec.items)) {
    const items: GenUiMetricItem[] = [];
    for (const entry of rec.items.slice(0, MAX_ITEMS)) {
      const item = asRecord(entry);
      if (!item) continue;
      const label = asNonEmptyString(item.label);
      const value = asDisplayString(item.value);
      if (!label || value === undefined || value.length === 0) continue;
      const delta = asNonEmptyString(item.delta);
      items.push(delta ? { label, value, delta } : { label, value });
    }
    return items.length > 0 ? { type: 'metrics', items } : null;
  }

  if (type === 'bar_chart' && Array.isArray(rec.items)) {
    const items: GenUiBarItem[] = [];
    for (const entry of rec.items.slice(0, MAX_ITEMS)) {
      const item = asRecord(entry);
      if (!item) continue;
      const label = asNonEmptyString(item.label);
      const value = asFiniteNumber(item.value);
      if (!label || value === undefined) continue;
      const unit = asNonEmptyString(item.unit);
      items.push(unit ? { label, value: Math.max(0, value), unit } : { label, value: Math.max(0, value) });
    }
    if (items.length === 0) return null;
    const title = asNonEmptyString(rec.title);
    return title ? { type: 'bar_chart', title, items } : { type: 'bar_chart', items };
  }

  if (type === 'table' && Array.isArray(rec.columns) && Array.isArray(rec.rows)) {
    const columns = rec.columns
      .slice(0, MAX_COLUMNS)
      .map(asDisplayString)
      .filter((col): col is string => Boolean(col && col.length > 0));
    if (columns.length === 0) return null;
    const rows: string[][] = [];
    for (const rawRow of rec.rows.slice(0, MAX_ROWS)) {
      if (!Array.isArray(rawRow)) continue;
      const row = columns.map((_, idx) => asDisplayString(rawRow[idx]) ?? '');
      rows.push(row);
    }
    const title = asNonEmptyString(rec.title);
    return title ? { type: 'table', title, columns, rows } : { type: 'table', columns, rows };
  }

  if (type === 'progress' && Array.isArray(rec.items)) {
    const items: GenUiProgressItem[] = [];
    for (const entry of rec.items.slice(0, MAX_ITEMS)) {
      const item = asRecord(entry);
      if (!item) continue;
      const label = asNonEmptyString(item.label);
      const percent = asFiniteNumber(item.percent);
      if (!label || percent === undefined) continue;
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      const note = asNonEmptyString(item.note);
      items.push(note ? { label, percent: clamped, note } : { label, percent: clamped });
    }
    return items.length > 0 ? { type: 'progress', items } : null;
  }

  if (type === 'callout') {
    const body = asNonEmptyString(rec.body);
    if (!body) return null;
    const rawTone = asNonEmptyString(rec.tone)?.toLowerCase();
    const tone: GenUiCalloutTone =
      rawTone === 'accent' || rawTone === 'warning' ? rawTone : 'info';
    const title = asNonEmptyString(rec.title);
    return title ? { type: 'callout', tone, title, body } : { type: 'callout', tone, body };
  }

  return null;
}

/**
 * Extracts complete top-level JSON objects inside a `"components": [...]` array
 * even when the outer JSON document is still streaming and truncated.
 */
function extractStreamingComponents(source: string): GenUiComponent[] {
  const anchor = /"components"\s*:\s*\[/.exec(source);
  if (!anchor) return [];
  const start = anchor.index + anchor[0].length;
  const components: GenUiComponent[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  for (let i = start; i < source.length && components.length < MAX_COMPONENTS; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && objStart !== -1) {
        const slice = source.slice(objStart, i + 1);
        objStart = -1;
        try {
          const parsed: unknown = JSON.parse(slice);
          const normalized = normalizeComponent(parsed);
          if (normalized) components.push(normalized);
        } catch {
          // Ignore malformed individual object while streaming
        }
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return components;
}

export function parseGenUiSpec(source: string): GenUiDocument | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith('{')) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const root = asRecord(parsed);
    if (!root) return null;
    const rawList = Array.isArray(root.components) ? root.components : [root];
    const components = rawList
      .slice(0, MAX_COMPONENTS)
      .map(normalizeComponent)
      .filter((item): item is GenUiComponent => item !== null);
    if (components.length === 0) return null;
    const title = asNonEmptyString(root.title);
    const subtitle = asNonEmptyString(root.subtitle);
    return {
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      components,
    };
  } catch {
    const components = extractStreamingComponents(trimmed);
    if (components.length === 0) return null;
    const titleMatch = /"title"\s*:\s*"([^"\\]+)"/.exec(trimmed);
    return {
      ...(titleMatch?.[1] ? { title: titleMatch[1].trim() } : {}),
      components,
      partial: true,
    };
  }
}
