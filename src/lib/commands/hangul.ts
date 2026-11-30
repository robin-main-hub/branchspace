const CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const JUNG = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const JONG = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];

export type HangulSyllable = { choseong: string; jungseong: string; jongseong: string };

export function decomposeHangul(syllable: string): HangulSyllable | null {
  if ([...syllable].length !== 1) return null;
  const code = syllable.charCodeAt(0);
  if (code < 0xac00 || code > 0xd7a3) return null;
  const offset = code - 0xac00;
  return {
    choseong: CHO[Math.floor(offset / 588)] ?? "",
    jungseong: JUNG[Math.floor((offset % 588) / 28)] ?? "",
    jongseong: JONG[offset % 28] ?? "",
  };
}

export function extractChoseong(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFC")) out += CHO.includes(ch) ? ch : (decomposeHangul(ch)?.choseong ?? "");
  return out;
}

const compactText = (value: string): string => value.normalize("NFC").replace(/\s+/g, "").toLowerCase();

function jongseongWildcardPrefix(query: string, candidate: string): boolean {
  const q = [...compactText(query)];
  const c = [...compactText(candidate)];
  if (q.length === 0 || q.length > c.length) return false;
  for (let i = 0; i < q.length; i += 1) {
    const left = q[i] ?? "";
    const right = c[i] ?? "";
    const qp = decomposeHangul(left);
    const cp = decomposeHangul(right);
    const open = i === q.length - 1 && qp && cp && qp.jongseong === "" && qp.choseong === cp.choseong && qp.jungseong === cp.jungseong;
    if (open) return true;
    if (left !== right) return false;
  }
  return true;
}

/** Priority: exact prefix, Choseong prefix, final-syllable Jongseong wildcard, substring. */
export function scoreCommandMatch(query: string, candidate: string): number | null {
  const normalized = query.normalize("NFC").trim().replace(/^\//, "").trim();
  const cq = compactText(normalized);
  const cc = compactText(candidate);
  if (!cq || !cc) return null;
  const band = (base: number, queryLen: number, targetLen: number, index = 0): number =>
    base + queryLen * 20 + Math.max(0, 180 - targetLen) - index;
  if (cc.startsWith(cq)) return band(4000, cq.length, cc.length);
  const choseongQuery = [...normalized.replace(/\s+/g, "")];
  if (choseongQuery.length > 0 && choseongQuery.every((ch) => CHO.includes(ch)) && extractChoseong(candidate).startsWith(extractChoseong(normalized))) {
    return band(3000, extractChoseong(normalized).length, extractChoseong(candidate).length);
  }
  if (jongseongWildcardPrefix(normalized, candidate)) return band(2000, cq.length, cc.length);
  const index = cc.indexOf(cq);
  return index >= 0 ? band(1000, cq.length, cc.length, index) : null;
}
