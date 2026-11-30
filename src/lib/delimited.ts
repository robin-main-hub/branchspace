const DELIMITERS = [',', ';', '\t', '|'] as const;

export type Delimiter = (typeof DELIMITERS)[number];

export interface DelimitedPreview {
  headers: string[];
  rows: string[][];
  totalRows: number;
  totalCols: number;
  delimiter: string;
}

function countUnquoted(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes && line.startsWith(delimiter, index)) {
      count += 1;
      index += delimiter.length - 1;
    }
  }
  return count;
}

export function sniffDelimiter(sample: string, forceTsv = false): Delimiter {
  if (forceTsv) return '\t';

  const lines = sample
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, 50);
  if (lines.length === 0) return ',';

  let best: Delimiter = ',';
  let bestRank = -1;
  for (const delimiter of DELIMITERS) {
    const counts = lines.map((line) => countUnquoted(line, delimiter));
    const total = counts.reduce((sum, count) => sum + count, 0);
    if (total === 0) continue;
    const expected = counts[0] ?? 0;
    const consistent = expected > 0 && counts.every((count) => count === expected);
    const rank = (consistent ? 1_000_000 : 0) + total;
    if (rank > bestRank) {
      bestRank = rank;
      best = delimiter;
    }
  }
  return best;
}

export function decodeDelimitedBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export function parseDelimited(text: string, delimiter: string): string[][] {
  if (delimiter.length === 0) {
    throw new Error('Delimiter must not be empty');
  }
  if (text.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const pushRow = (): void => {
    row.push(field);
    field = '';
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    if (text.startsWith(delimiter, index)) {
      row.push(field);
      field = '';
      index += delimiter.length - 1;
      continue;
    }

    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      pushRow();
      continue;
    }

    field += char;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function quoteField(field: string, delimiter: string): string {
  if (
    field.includes('"') ||
    field.includes('\n') ||
    field.includes('\r') ||
    field.includes(delimiter)
  ) {
    return `"${field.replaceAll('"', '""')}"`;
  }
  return field;
}

export function serializeDelimited(rows: string[][], delimiter: string): string {
  return rows.map((row) => row.map((field) => quoteField(field, delimiter)).join(delimiter)).join('\n');
}

function clipCell(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const characters = Array.from(value);
  if (characters.length <= maxChars) return value;
  return characters.slice(0, maxChars).join('');
}

export function buildPreview(
  rows: string[][],
  maxRows = 16,
  maxCols = 8,
  maxCellChars = 80,
): DelimitedPreview {
  const totalRows = rows.length;
  const totalCols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const headers = (rows[0] ?? []).slice(0, maxCols).map((cell) => clipCell(cell, maxCellChars));
  const body = rows.slice(1, 1 + Math.max(0, maxRows)).map((row) =>
    row.slice(0, maxCols).map((cell) => clipCell(cell, maxCellChars)),
  );
  const sample = rows
    .slice(0, 50)
    .map((row) => row.join(','))
    .join('\n');

  return {
    headers,
    rows: body,
    totalRows,
    totalCols,
    delimiter: sniffDelimiter(sample),
  };
}
