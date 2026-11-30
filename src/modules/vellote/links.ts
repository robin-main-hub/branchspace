import type {
  BacklinkRef,
  ForwardLink,
  LinkIndex,
  LinkSource,
  RelevanceEdge,
  RelevanceIndex,
  TaskChange,
  TaskItem,
  UnresolvedLink,
} from "./types";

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

type Span = { start: number; end: number };

type LineSpan = { content: string; start: number; next: number };

function lineSpans(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    let contentEnd = end;
    if (contentEnd > start && text[contentEnd - 1] === "\r") contentEnd -= 1;
    lines.push({ content: text.slice(start, contentEnd), start, next: newline < 0 ? text.length : newline + 1 });
    if (newline < 0) break;
    start = newline + 1;
  }
  return lines;
}

function openingFence(line: string): { char: "`" | "~"; length: number } | null {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  const char = line[index];
  if (char !== "`" && char !== "~") return null;
  let length = 0;
  while (index + length < line.length && line[index + length] === char) length += 1;
  if (length < 3) return null;
  const rest = line.slice(index + length);
  if (char === "`" && rest.includes("`")) return null;
  return { char, length };
}

function closingFence(line: string, char: "`" | "~", minLength: number): boolean {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  if (line[index] !== char) return false;
  let length = 0;
  while (index + length < line.length && line[index + length] === char) length += 1;
  if (length < minLength) return false;
  return /^[ \t]*$/.test(line.slice(index + length));
}

function inlineCodeSpans(line: string, base: number): Span[] {
  const spans: Span[] = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    let length = 0;
    while (index + length < line.length && line[index + length] === "`") length += 1;
    let cursor = index + length;
    let closer = -1;
    while (cursor < line.length) {
      if (line[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let closerLength = 0;
      while (cursor + closerLength < line.length && line[cursor + closerLength] === "`") closerLength += 1;
      if (closerLength === length) {
        closer = cursor;
        break;
      }
      cursor += closerLength;
    }
    if (closer >= 0) {
      spans.push({ start: base + index, end: base + closer + length });
      index = closer + length;
    } else {
      index += length;
    }
  }
  return spans;
}

function fenceSpans(text: string): Span[] {
  const spans: Span[] = [];
  let open: { char: "`" | "~"; length: number; start: number } | null = null;
  for (const line of lineSpans(text)) {
    if (open) {
      if (closingFence(line.content, open.char, open.length)) {
        spans.push({ start: open.start, end: line.next });
        open = null;
      }
      continue;
    }
    const fence = openingFence(line.content);
    if (fence) open = { char: fence.char, length: fence.length, start: line.start };
  }
  if (open) spans.push({ start: open.start, end: text.length });
  return spans;
}

function maskedSpans(text: string): Span[] {
  const spans = fenceSpans(text);
  const covered = (offset: number): boolean => spans.some((span) => offset >= span.start && offset < span.end);
  for (const line of lineSpans(text)) {
    if (covered(line.start)) continue;
    spans.push(...inlineCodeSpans(line.content, line.start));
  }
  return spans;
}

function maskFlags(text: string): Uint8Array {
  const flags = new Uint8Array(text.length);
  for (const span of maskedSpans(text)) {
    const end = Math.min(span.end, text.length);
    for (let index = span.start; index < end; index += 1) flags[index] = 1;
  }
  return flags;
}

function spanClear(flags: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (flags[index] === 1) return false;
  }
  return true;
}

function offsetInSpans(offset: number, spans: readonly Span[]): boolean {
  return spans.some((span) => offset >= span.start && offset < span.end);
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
  const masked = maskFlags(text);
  let index = 0;
  while (index < text.length) {
    if (masked[index] === 1) {
      index += 1;
      continue;
    }
    if (text.startsWith("[", index)) {
      const parsed = parseMarkdownLink(text, index);
      if (parsed) {
        if (spanClear(masked, index, parsed.next)) {
          const trimmed = parsed.target.trim();
          const uri = typedUri(trimmed);
          if (uri && uri.length === trimmed.length) found.push({ uri, label: parsed.label });
          index = parsed.next;
          continue;
        }
      }
    }
    const bare = typedUri(text.slice(index));
    if (bare && text.startsWith(bare, index) && spanClear(masked, index, index + bare.length)) {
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

export type WikiLink = {
  raw: string;
  target: string;
  label: string | null;
  embed: boolean;
};

export function extractWikilinks(text: string): WikiLink[] {
  const masked = maskFlags(text);
  const links: WikiLink[] = [];
  let index = 0;
  while (index < text.length) {
    if (masked[index] === 1) {
      index += 1;
      continue;
    }
    const embed =
      text[index] === "!" &&
      text.startsWith("[[", index + 1) &&
      masked[index + 1] !== 1 &&
      masked[index + 2] !== 1;
    const open = embed ? index + 1 : text.startsWith("[[", index) ? index : -1;
    if (open < 0) {
      index += 1;
      continue;
    }
    const close = text.indexOf("]]", open + 2);
    if (close < 0) {
      index += 1;
      continue;
    }
    const end = close + 2;
    const inner = text.slice(open + 2, close);
    if (!spanClear(masked, embed ? index : open, end) || inner.includes("\n") || inner.includes("\r")) {
      index += 1;
      continue;
    }
    const pipe = inner.indexOf("|");
    const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
    const label = pipe >= 0 ? inner.slice(pipe + 1).trim() : null;
    links.push({
      raw: text.slice(embed ? index : open, end),
      target,
      label,
      embed,
    });
    index = end;
  }
  return links;
}

const TASK_LINE = /^([ \t]*)(?:>[ ]*)*(?:[-*+]|\d+[.)])[ ]\[([ xX])\][ ](.*)$/;
const TASK_CHECK = /^([ \t]*)(?:>[ ]*)*(?:[-*+]|\d+[.)])[ ]\[/;

type LocatedTask = TaskItem & { checkOffset: number };

function indentDepth(indent: string): number {
  let width = 0;
  for (const char of indent) width += char === "\t" ? 2 : 1;
  return Math.floor(width / 2);
}

function locateTasks(markdown: string): LocatedTask[] {
  const fences = fenceSpans(markdown);
  const tasks: LocatedTask[] = [];
  let lineNumber = 1;
  for (const line of lineSpans(markdown)) {
    if (!offsetInSpans(line.start, fences)) {
      const matched = TASK_LINE.exec(line.content);
      const check = TASK_CHECK.exec(line.content);
      if (matched && check && matched[2]) {
        tasks.push({
          index: tasks.length,
          line: lineNumber,
          depth: indentDepth(matched[1] ?? ""),
          checked: matched[2] !== " ",
          text: (matched[3] ?? "").trim(),
          checkOffset: line.start + check[0].length,
        });
      }
    }
    lineNumber += 1;
  }
  return tasks;
}

export function parseTasks(markdown: string): TaskItem[] {
  return locateTasks(markdown).map((task) => ({
    index: task.index,
    line: task.line,
    depth: task.depth,
    checked: task.checked,
    text: task.text,
  }));
}

export function applyTaskChanges(markdown: string, changes: readonly TaskChange[]): string {
  const tasks = locateTasks(markdown);
  const byIndex = new Map<number, TaskChange>();
  for (const change of changes) byIndex.set(change.taskIndex, change);
  const edits: Array<{ offset: number; char: string }> = [];
  for (const change of byIndex.values()) {
    const task = tasks.find((item) => item.index === change.taskIndex);
    if (!task || task.text !== change.expectedText) throw new Error("taskAnchorMismatch");
    edits.push({ offset: task.checkOffset, char: change.checked ? "x" : " " });
  }
  edits.sort((left, right) => right.offset - left.offset);
  let next = markdown;
  for (const edit of edits) {
    next = `${next.slice(0, edit.offset)}${edit.char}${next.slice(edit.offset + 1)}`;
  }
  return next;
}

export function normalizeTags(tags: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    if (raw.includes(",") || /[\r\n]/.test(raw)) throw new Error("invalidTag");
    const tag = raw.trim().replace(/^#+/, "").replace(/\s+/g, " ").trim();
    if (tag.length < 1 || tag.length > 32 || tag.includes(",")) throw new Error("invalidTag");
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    if (result.length >= 16) throw new Error("tooManyTags");
    seen.add(key);
    result.push(tag);
  }
  return result;
}

type RelevanceSource = {
  pageId: string;
  title: string;
  tags: readonly string[];
  markdown: string;
};

type MergedPage = {
  pageId: string;
  title: string;
  tags: string[];
  markdowns: string[];
};

function normalizeKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function softTag(raw: string): string | null {
  if (raw.includes(",") || /[\r\n]/.test(raw)) return null;
  const tag = raw.trim().replace(/^#+/, "").replace(/\s+/g, " ").trim();
  if (tag.length < 1 || tag.length > 32) return null;
  return tag;
}

function pagePartOf(target: string): string {
  const hash = target.indexOf("#");
  return (hash >= 0 ? target.slice(0, hash) : target).trim();
}

function pairKey(left: string, right: string): { a: string; b: string } {
  return left <= right ? { a: left, b: right } : { a: right, b: left };
}

type PairLink = {
  a: string;
  b: string;
  aLinksB: boolean;
  bLinksA: boolean;
  tags: string[];
};

export function computeRelevance(sources: readonly RelevanceSource[]): RelevanceIndex {
  const merged = new Map<string, MergedPage>();
  const order: string[] = [];
  for (const source of sources) {
    let page = merged.get(source.pageId);
    if (!page) {
      page = { pageId: source.pageId, title: source.title, tags: [], markdowns: [] };
      merged.set(source.pageId, page);
      order.push(source.pageId);
    }
    page.markdowns.push(source.markdown);
    page.tags.push(...source.tags);
  }
  const pages = order.map((pageId) => merged.get(pageId)).filter((page): page is MergedPage => page !== undefined);
  const ids = new Set(pages.map((page) => page.pageId));
  const titles = new Map<string, string[]>();
  for (const page of pages) {
    const key = normalizeKey(page.title);
    if (!key) continue;
    const bucket = titles.get(key) ?? [];
    bucket.push(page.pageId);
    titles.set(key, bucket);
  }

  const tagCanon = new Map<string, string>();
  const tagPages = new Map<string, Set<string>>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const raw of page.tags) {
      const spelling = softTag(raw);
      if (!spelling) continue;
      const key = spelling.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!tagCanon.has(key)) tagCanon.set(key, spelling);
      const owners = tagPages.get(key) ?? new Set<string>();
      owners.add(page.pageId);
      tagPages.set(key, owners);
    }
  }

  const pairs = new Map<string, PairLink>();
  const ensurePair = (left: string, right: string): PairLink | null => {
    if (left === right) return null;
    const { a, b } = pairKey(left, right);
    const key = `${a}\0${b}`;
    const existing = pairs.get(key);
    if (existing) return existing;
    const created: PairLink = { a, b, aLinksB: false, bLinksA: false, tags: [] };
    pairs.set(key, created);
    return created;
  };

  const unresolved: UnresolvedLink[] = [];
  const resolveTarget = (raw: string, target: string, sourceId: string): void => {
    const pagePart = pagePartOf(target);
    if (!pagePart) return;
    if (ids.has(pagePart)) {
      const pair = ensurePair(sourceId, pagePart);
      if (!pair) return;
      if (sourceId === pair.a) pair.aLinksB = true;
      else pair.bLinksA = true;
      return;
    }
    const titleKey = normalizeKey(pagePart);
    const matches = titleKey ? (titles.get(titleKey) ?? []) : [];
    if (matches.length === 1) {
      const resolved = matches[0] ?? "";
      const pair = ensurePair(sourceId, resolved);
      if (!pair) return;
      if (sourceId === pair.a) pair.aLinksB = true;
      else pair.bLinksA = true;
      return;
    }
    unresolved.push({
      sourcePageId: sourceId,
      raw,
      reason: matches.length > 1 ? "ambiguous" : "missing",
      candidates: matches.length > 1 ? [...matches].sort(compareText) : [],
    });
  };
  for (const page of pages) {
    for (const markdown of page.markdowns) {
      for (const link of extractWikilinks(markdown)) {
        resolveTarget(link.raw, link.target, page.pageId);
      }
      for (const found of extractTypedLinks(markdown)) {
        if (!found.uri.startsWith("page://")) continue;
        resolveTarget(found.uri, found.uri.slice("page://".length), page.pageId);
      }
    }
  }

  for (const [key, owners] of tagPages) {
    if (owners.size > 12) continue;
    const spelling = tagCanon.get(key);
    if (!spelling) continue;
    const pageIds = [...owners].sort(compareText);
    for (let left = 0; left < pageIds.length; left += 1) {
      for (let right = left + 1; right < pageIds.length; right += 1) {
        const pair = ensurePair(pageIds[left] ?? "", pageIds[right] ?? "");
        if (!pair || pair.tags.includes(spelling)) continue;
        pair.tags.push(spelling);
      }
    }
  }

  const edges: RelevanceEdge[] = [];
  for (const pair of pairs.values()) {
    const sharedTags = [...pair.tags].sort((left, right) => compareText(left.toLowerCase(), right.toLowerCase()) || compareText(left, right));
    let score = 0;
    if (pair.aLinksB) score += 100;
    if (pair.bLinksA) score += 100;
    score += sharedTags.length * 10;
    if (score <= 0) continue;
    edges.push({
      a: pair.a,
      b: pair.b,
      aLinksB: pair.aLinksB,
      bLinksA: pair.bLinksA,
      sharedTags,
      score,
    });
  }
  edges.sort((left, right) => right.score - left.score || compareText(left.a, right.a) || compareText(left.b, right.b));
  return { edges, unresolved };
}
