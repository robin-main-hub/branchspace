import { afterEach, describe, expect, it } from "vitest";
import { decomposeHangul, extractChoseong, scoreCommandMatch } from "../hangul";
import { registerCommand, registerCommands, searchCommands, unregisterCommand, type CommandItem } from "../registry";

const disposers: Array<() => void> = [];

function item(partial: Pick<CommandItem, "id" | "title"> & Partial<CommandItem>): CommandItem {
  return {
    category: "canvas",
    keywords: [],
    run: () => undefined,
    ...partial,
  };
}

afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
});

describe("hangul command matching", () => {
  it("decomposes syllables and extracts Choseong", () => {
    expect(decomposeHangul("금")).toEqual({ choseong: "ㄱ", jungseong: "ㅡ", jongseong: "ㅁ" });
    expect(decomposeHangul("그")).toEqual({ choseong: "ㄱ", jungseong: "ㅡ", jongseong: "" });
    expect(extractChoseong("브리핑")).toBe("ㅂㄹㅍ");
    expect(extractChoseong("금액 대조")).toBe("ㄱㅇㄷㅈ");
  });

  it("matches Choseong prefixes such as ㅂㄹㅍ and ㄱㅇ", () => {
    expect(scoreCommandMatch("ㅂㄹㅍ", "브리핑")).not.toBeNull();
    expect(scoreCommandMatch("ㄱㅇ", "금액 대조")).not.toBeNull();
    expect(scoreCommandMatch("ㅂㄹㅍ", "금액 대조")).toBeNull();
    expect(scoreCommandMatch("ㄱㅇ", "근거")).toBeNull();
  });

  it("treats a final open syllable as a Jongseong wildcard while IME is composing", () => {
    expect(scoreCommandMatch("/그", "금액 대조")).not.toBeNull();
    expect(scoreCommandMatch("/그", "근거")).not.toBeNull();
    expect(scoreCommandMatch("/그", "가격")).toBeNull();
    expect(scoreCommandMatch("/그", "기타")).toBeNull();
  });

  it("ranks exact prefix above Choseong, Jongseong wildcard, and substring", () => {
    const exact = scoreCommandMatch("그", "그다음");
    const choseong = scoreCommandMatch("ㄱㅇ", "금액 대조");
    const wildcard = scoreCommandMatch("/그", "금액 대조");
    const substring = scoreCommandMatch("대조", "금액 대조");
    expect(exact).not.toBeNull();
    expect(choseong).not.toBeNull();
    expect(wildcard).not.toBeNull();
    expect(substring).not.toBeNull();
    expect(exact!).toBeGreaterThan(choseong!);
    expect(choseong!).toBeGreaterThan(wildcard!);
    expect(wildcard!).toBeGreaterThan(substring!);
  });

  it("matches Korean and English aliases by substring without beating a prefix", () => {
    expect(scoreCommandMatch("recon", "reconcile")).not.toBeNull();
    expect(scoreCommandMatch("brief", "weekly briefing")).not.toBeNull();
    expect(scoreCommandMatch("brief", "briefing")!).toBeGreaterThan(scoreCommandMatch("brief", "weekly briefing")!);
  });
});

describe("command registry", () => {
  it("searches aliases and ranks a prefix above a weaker alias hit", () => {
    disposers.push(
      registerCommands([
        item({ id: "rank-exact", title: "브리핑", keywords: ["briefing"], category: "canvas" }),
        item({ id: "rank-sub", title: "주간 메모", keywords: ["프리브리핑"], category: "canvas" }),
        item({ id: "rank-hidden", title: "브리핑 숨김", available: () => false, category: "canvas" }),
        item({ id: "rank-other-scope", title: "브리핑 동기화", category: "sync" }),
      ]),
    );
    const hits = searchCommands("브리", "canvas").map((hit) => hit.command.id);
    expect(hits).toEqual(["rank-exact", "rank-sub"]);
    expect(searchCommands("briefing").some((hit) => hit.command.id === "rank-exact")).toBe(true);
    expect(searchCommands("ㅂㄹㅍ").some((hit) => hit.command.id === "rank-exact")).toBe(true);
  });

  it("matches /그 to 금액 대조 and unregisters without removing a replacement", () => {
    const first = registerCommand(item({ id: "amount-check", title: "금액 대조", keywords: ["reconcile"], subtitle: "근거 포함" }));
    disposers.push(first);
    expect(searchCommands("/그").some((hit) => hit.command.id === "amount-check")).toBe(true);
    expect(searchCommands("recon").some((hit) => hit.matchedText === "reconcile")).toBe(true);
    const replacement = registerCommand(item({ id: "amount-check", title: "금액 대조", keywords: ["ledger"] }));
    disposers.push(replacement);
    first();
    expect(searchCommands("ledger").some((hit) => hit.command.id === "amount-check")).toBe(true);
    unregisterCommand("amount-check");
    expect(searchCommands("/그").some((hit) => hit.command.id === "amount-check")).toBe(false);
  });
});
