import { scoreCommandMatch } from "./hangul";

export type CommandCategory = "canvas" | "vellote" | "ai" | "sync";

export type CommandItem = {
  id: string;
  title: string;
  subtitle?: string;
  category: CommandCategory;
  keywords: readonly string[];
  shortcut?: string;
  available?: () => boolean;
  run: () => void | Promise<void>;
};

export type CommandScope = CommandCategory | readonly CommandCategory[];

export type CommandHit = {
  command: CommandItem;
  score: number;
  matchedText: string;
};

type Slot = { item: CommandItem; generation: number };

const registry = new Map<string, Slot>();
let generation = 0;

export function registerCommand(item: CommandItem): () => void {
  const slot: Slot = { item, generation: ++generation };
  registry.set(item.id, slot);
  return () => {
    if (registry.get(item.id)?.generation === slot.generation) registry.delete(item.id);
  };
}

export function unregisterCommand(id: string): void {
  registry.delete(id);
}

export function registerCommands(items: readonly CommandItem[]): () => void {
  const disposeEach = items.map((item) => registerCommand(item));
  return () => {
    for (const dispose of disposeEach) dispose();
  };
}

function inScope(category: CommandCategory, scope: CommandScope | undefined): boolean {
  if (scope === undefined) return true;
  return typeof scope === "string" ? scope === category : scope.includes(category);
}

function haystacks(item: CommandItem): readonly string[] {
  return [item.title, item.subtitle ?? "", item.shortcut ?? "", ...item.keywords].filter((text) => text.length > 0);
}

export function searchCommands(query: string, scope?: CommandScope): CommandHit[] {
  const needle = query.trim();
  const hits: CommandHit[] = [];
  for (const { item } of registry.values()) {
    if (!inScope(item.category, scope)) continue;
    if (item.available && !item.available()) continue;
    if (!needle || needle === "/") {
      hits.push({ command: item, score: 0, matchedText: item.title });
      continue;
    }
    let best: CommandHit | null = null;
    for (const text of haystacks(item)) {
      const score = scoreCommandMatch(needle, text);
      if (score === null) continue;
      if (!best || score > best.score) best = { command: item, score, matchedText: text };
    }
    if (best) hits.push(best);
  }
  hits.sort(
    (a, b) => b.score - a.score || a.command.title.localeCompare(b.command.title, "ko") || a.command.id.localeCompare(b.command.id),
  );
  return hits;
}
