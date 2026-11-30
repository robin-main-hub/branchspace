import { describe, expect, it } from 'vitest';
import {
  buildPreview,
  decodeDelimitedBytes,
  parseDelimited,
  serializeDelimited,
  sniffDelimiter,
} from '../delimited';
import { computeElkLayout } from '../layout';
import { escapeApprovalPreview, sanitizeMarkdownUrl } from '../sanitize';

describe('delimited', () => {
  it('sniffs comma, semicolon, tab, and pipe, and can force TSV', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(sniffDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(sniffDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
    expect(sniffDelimiter('a|b|c\n1|2|3')).toBe('|');
    expect(sniffDelimiter('a,b,c\n1,2,3', true)).toBe('\t');
    expect(sniffDelimiter('"a;b";c\n"d;e";f')).toBe(';');
  });

  it('decodes UTF-16 BOMs, UTF-8, and falls back to windows-1252', () => {
    expect(decodeDelimitedBytes(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]))).toBe('AB');
    expect(decodeDelimitedBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x00, 0x42]))).toBe('AB');
    expect(decodeDelimitedBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe('hi');
    expect(decodeDelimitedBytes(new TextEncoder().encode('café,1'))).toBe('café,1');
    expect(decodeDelimitedBytes(new Uint8Array([0x80]))).toBe('\u20AC');
    expect(decodeDelimitedBytes(new Uint8Array([0xff]))).toBe('\u00FF');
  });

  it('parses quoted fields, escaped quotes, newlines, and empty fields', () => {
    expect(parseDelimited('a,"b,c",d', ',')).toEqual([['a', 'b,c', 'd']]);
    expect(parseDelimited('"say ""hi"""\nnext', ',')).toEqual([['say "hi"'], ['next']]);
    expect(parseDelimited('a,"line1\nline2",c\n1,2,3', ',')).toEqual([
      ['a', 'line1\nline2', 'c'],
      ['1', '2', '3'],
    ]);
    expect(parseDelimited('a,,c\r\n1,2,', ',')).toEqual([
      ['a', '', 'c'],
      ['1', '2', ''],
    ]);
    expect(parseDelimited('a\tb\n1\t2', '\t')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseDelimited('', ',')).toEqual([]);
  });

  it('round-trips serialization and builds a clipped preview', () => {
    const rows = [
      ['name', 'note', 'n'],
      ['Ada', 'she said "hi", then left', '1'],
      ['Lin', 'a\nb', '2'],
    ];
    const delimiter = sniffDelimiter('name,note,n\nAda,x,1');
    const text = serializeDelimited(rows, delimiter);
    expect(parseDelimited(text, delimiter)).toEqual(rows);

    const wide = Array.from({ length: 10 }, (_, index) => `c${index}`);
    const long = 'é'.repeat(100);
    const preview = buildPreview([[...wide], [long, 'keep'], ['skip']], 1, 2, 4);
    expect(preview.headers).toEqual(['c0', 'c1']);
    expect(preview.rows).toEqual([['éééé', 'keep']]);
    expect(preview.totalRows).toBe(3);
    expect(preview.totalCols).toBe(10);
    expect(preview.delimiter).toBe(',');
  });
});

describe('sanitize', () => {
  it('allows http, https, mailto, and node, and rejects active or relative URLs', () => {
    expect(sanitizeMarkdownUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(sanitizeMarkdownUrl('HTTP://Example.com')).toBe('http://example.com/');
    expect(sanitizeMarkdownUrl('mailto:ada@example.com')).toBe('mailto:ada@example.com');
    expect(sanitizeMarkdownUrl('node://pkg/mod')).toBe('node://pkg/mod');
    expect(sanitizeMarkdownUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownUrl(' JavaScript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownUrl('data:text/html,<script>')).toBeNull();
    expect(sanitizeMarkdownUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeMarkdownUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeMarkdownUrl('//evil.example')).toBeNull();
    expect(sanitizeMarkdownUrl('/relative')).toBeNull();
    expect(sanitizeMarkdownUrl('node://safe\u202Eexe')).toBeNull();
  });

  it('escapes bidi, zero-width, and control characters without truncating', () => {
    const input = `A\u202E\u200B\u2066\uFEFF\u0000\t\n`;
    const { safe, byteLength } = escapeApprovalPreview(input);
    expect(safe).toBe('A\\u202E\\u200B\\u2066\\uFEFF\\u0000\t\n');
    expect(safe.includes('\u202E')).toBe(false);
    expect(byteLength).toBe(new TextEncoder().encode(input).byteLength);

    const long = `${'x'.repeat(4000)}\u200F\u007F`;
    const escaped = escapeApprovalPreview(long);
    expect(escaped.safe.startsWith('x'.repeat(4000))).toBe(true);
    expect(escaped.safe.endsWith('\\u200F\\u007F')).toBe(true);
    expect(escaped.safe.length).toBeGreaterThan(long.length);
  });
});

describe('layout', () => {
  it('places a downward edge below its source and stays deterministic', () => {
    const nodes = [
      { id: 'a', width: 80, height: 40 },
      { id: 'b', width: 80, height: 40 },
    ];
    const edges = [{ id: 'a-b', source: 'a', target: 'b' }];

    return Promise.all([
      computeElkLayout(nodes, edges, 'DOWN'),
      computeElkLayout(nodes, edges, 'DOWN'),
    ]).then(([first, second]) => {
      const a = first.get('a');
      const b = first.get('b');
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(b!.y).toBeGreaterThan(a!.y);
      expect(first).toEqual(second);
    });
  });

  it('places a rightward edge to the right of its source', () => {
    return computeElkLayout(
      [
        { id: 'a', width: 80, height: 40 },
        { id: 'b', width: 80, height: 40 },
      ],
      [{ id: 'a-b', source: 'a', target: 'b' }],
      'RIGHT',
    ).then((positions) => {
      const a = positions.get('a');
      const b = positions.get('b');
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(b!.x).toBeGreaterThan(a!.x);
    });
  });
});
