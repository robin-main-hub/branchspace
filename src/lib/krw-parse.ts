export type KrwParseResult =
  | { ok: true; krw: bigint }
  | { ok: false; reason: "shorthand_not_allowed"; suggestedKrw?: number; message: string }
  | { ok: false; reason: "decimal_not_allowed"; message: string }
  | { ok: false; reason: "missing_amount"; message: string }
  | { ok: false; reason: "invalid_amount"; message: string };

const MISSING = /^(?:미정|미상|\(미상\)|tbd|n\/a|na|없음|미확인|—|-)$/i;
const SHORTHAND = /^(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(만|억)\s*원?$/;

function formatKrw(value: number): string {
  return new Intl.NumberFormat("ko-KR").format(value);
}

function suggestShorthand(numeric: string, unit: "만" | "억"): number | undefined {
  const negative = numeric.startsWith("-");
  const [whole = "0", fraction = ""] = numeric.slice(negative ? 1 : 0).replace(/,/g, "").split(".");
  if (!/^\d+$/.test(whole) || (fraction !== "" && !/^\d+$/.test(fraction))) return undefined;
  const scale = unit === "만" ? 10_000n : 100_000_000n;
  const scaleDigits = unit === "만" ? 4 : 8;
  if (fraction.length > scaleDigits) return undefined;
  const magnitude = BigInt(whole) * scale + BigInt(fraction.padEnd(scaleDigits, "0") || "0");
  const signed = negative ? -magnitude : magnitude;
  const asNumber = Number(signed);
  return Number.isSafeInteger(asNumber) && BigInt(asNumber) === signed ? asNumber : undefined;
}

export function parseKrwInput(raw: string): KrwParseResult {
  const trimmed = raw.normalize("NFC").trim();
  if (!trimmed || MISSING.test(trimmed)) {
    return { ok: false, reason: "missing_amount", message: "금액이 없습니다. 빈 값·미정·TBD는 0원으로 바꾸지 않습니다." };
  }
  const withoutWon = trimmed.replace(/₩/g, "").replace(/원/g, "").trim();
  if (/[만억]/.test(withoutWon)) {
    const matched = SHORTHAND.exec(trimmed.replace(/₩/g, "").trim());
    const suggestedKrw = matched ? suggestShorthand(matched[1] ?? "", matched[2] === "억" ? "억" : "만") : undefined;
    const message = suggestedKrw === undefined
      ? "만/억 축약은 자동 환산하지 않습니다."
      : `만/억 축약은 자동 환산하지 않습니다. ${formatKrw(suggestedKrw)}으로 바꾸기`;
    return suggestedKrw === undefined
      ? { ok: false, reason: "shorthand_not_allowed", message }
      : { ok: false, reason: "shorthand_not_allowed", suggestedKrw, message };
  }
  if (trimmed.includes(".")) {
    return { ok: false, reason: "decimal_not_allowed", message: "소수 금액은 허용하지 않습니다. 소수점(.)을 지워 정수로 붙이지 않습니다." };
  }
  const compact = withoutWon.replace(/\s+/g, "").replace(/^krw/i, "");
  // Commas are grouping marks, not ignorable noise. Match money.rs: 1-3 digits, then groups of exactly 3.
  if (compact.includes(",") && !/^[+-]?\d{1,3}(,\d{3})*$/.test(compact)) {
    return { ok: false, reason: "invalid_amount", message: "원 단위 정수로 읽지 못했습니다." };
  }
  const numeric = compact.replace(/,/g, "");
  if (!/^[+-]?\d+$/.test(numeric)) {
    return { ok: false, reason: "invalid_amount", message: "원 단위 정수로 읽지 못했습니다." };
  }
  return { ok: true, krw: BigInt(numeric) };
}
