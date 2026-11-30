import type { BacklinkRef, ForwardLink, LinkIndex, LinkSource } from "./types";

const SCHEMES = ["page://", "node://", "table://"] as const;

type FoundLink = { uri: string; label: string | null };

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareLabel(left: string | null, right: string | null): number {
  if (left === null && right === null) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareText(left, right);
}

function compareForward(left: ForwardLink, right: ForwardLink): number {
  return (
    compareText(left.sourceKind, right.sourceKind) ||
    compareText(left.sourceId, right.sourceId) ||
    compareText(left.sourceTitle, right.sourceTitle) ||
    compareText(left.targetUri, right.targetUri) ||
    compareLabel(left.label, right.label)
  );
}

function linkIdentity(link: ForwardLink): string {
  return JSON.stringify([link.sourceKind, link.sourceId, link.sourceTitle, link.targetUri, link.label]);
}

function nextCodePoint(text: string, index: number): number {
  const code = text.codePointAt(index);
  if (code === undefined) return index + 1;
  return index + (code > 0xffff ? 2 : 1);
}

function typedUri(text: string): string | null {
  const scheme = SCHEMES.find((item) => text.startsWith(item));
  if (!scheme) return null;
  let end = scheme.length;
  const allowHash = scheme === "table://";
  let sawHash = false;
  while (end < text.length) {
    const ch = text[end] ?? "";
    if (/^[A-Za-z0-9]$/.test(ch) || ch === "-" || ch === "_" || ch === "." || ch === "~") {
      end += 1;
      continue;
    }
    if (allowHash && ch === "#" && !sawHash) {
      sawHash = true;
      end += 1;
      continue;
    }
    break;
  }
  while (end > scheme.length && text[end - 1] === ".") end -= 1;
  if (end === scheme.length || text[end - 1] === "#") return null;
  const uri = text.slice(0, end);
  if (allowHash) {
    const rest = uri.slice("table://".length);
    const hash = rest.indexOf("#");
    if (hash <= 0 || hash === rest.length - 1) return null;
    const tableId = rest.slice(0, hash);
    const rowId = rest.slice(hash + 1);
    if (!tableId || !rowId) return null;
  }
  return uri;
}

function parseMarkdownLink(text: string, start: number): { label: string; target: string; next: number } | null {
  if (!text.startsWith("[", start)) return null;
  const labelEnd = text.indexOf("]", start + 1);
  if (labelEnd < 0 || text[labelEnd + 1] !== "(") return null;
  const targetStart = labelEnd + 2;
  const targetEnd = text.indexOf(")", targetStart);
  if (targetEnd < 0) return null;
  return {
    label: text.slice(start + 1, labelEnd),
    target: text.slice(targetStart, targetEnd),
    next: targetEnd + 1,
  };
}

export function extractTypedLinks(text: string): FoundLink[] {
  const found: FoundLink[] = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("[", index)) {
      const parsed = parseMarkdownLink(text, index);
      if (parsed) {
        const trimmed = parsed.target.trim();
        const uri = typedUri(trimmed);
        if (uri && uri.length === trimmed.length) found.push({ uri, label: parsed.label });
        index = parsed.next;
        continue;
      }
    }
    const bare = typedUri(text.slice(index));
    if (bare && text.startsWith(bare, index)) {
      found.push({ uri: bare, label: null });
      index += bare.length;
      continue;
    }
    index = nextCodePoint(text, index);
  }
  return found;
}

/** Derived index. Forward links and backlinks are computed from source text; nothing is dual-written. */
export function deriveLinks(sources: readonly LinkSource[]): LinkIndex {
  const seen = new Set<string>();
  const forward: ForwardLink[] = [];
  for (const source of sources) {
    for (const found of extractTypedLinks(source.text)) {
      const link: ForwardLink = {
        sourceKind: source.kind,
        sourceId: source.id,
        sourceTitle: source.title,
        targetUri: found.uri,
        label: found.label,
      };
      const key = linkIdentity(link);
      if (seen.has(key)) continue;
      seen.add(key);
      forward.push(link);
    }
  }
  forward.sort(compareForward);
  const backlinks: Record<string, BacklinkRef[]> = {};
  for (const link of forward) {
    const bucket = backlinks[link.targetUri] ?? [];
    bucket.push({
      sourceKind: link.sourceKind,
      sourceId: link.sourceId,
      sourceTitle: link.sourceTitle,
      targetUri: link.targetUri,
      label: link.label,
    });
    backlinks[link.targetUri] = bucket;
  }
  for (const refs of Object.values(backlinks)) refs.sort(compareForward);
  return { forward, backlinks };
}
