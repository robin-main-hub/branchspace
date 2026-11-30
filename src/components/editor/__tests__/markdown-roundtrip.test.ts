/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, markdownToHtml } from '../EditWithAiPopover';

function roundTrip(markdown: string): string {
  return htmlToMarkdown(markdownToHtml(markdown));
}

describe('markdown round-trip', () => {
  it('preserves headings, marks, fenced code, links, rules, and tables', () => {
    const source = [
      '# Title',
      '',
      '**bold** *italic* ~~strike~~ `code`',
      '',
      '```ts',
      'const value = 1;',
      '  const nested = true;',
      '```',
      '',
      '[site](https://example.com) [note](node://abc)',
      '',
      '---',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');

    const html = markdownToHtml(source);
    expect(html).toContain('language-ts');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="node://abc"');
    expect(html).toContain('<hr>');
    expect(html).toContain('language-markdown-table');
    expect(html.toLowerCase()).not.toContain('<script');
    expect(roundTrip(source)).toBe(source);
  });

  it('preserves page links, nested list indentation, and hard line breaks', () => {
    expect(roundTrip('[page](page://board)')).toBe('[page](page://board)');
    expect(roundTrip('- parent\n  - child')).toBe('- parent\n  - child');
    expect(roundTrip('line one\nline two')).toBe('line one\nline two');
  });

  it('strips script tags and unsafe links', () => {
    const html = markdownToHtml('safe\n\n<script>alert(1)</script>');
    expect(html.toLowerCase()).not.toContain('<script');
    expect(htmlToMarkdown('<script>alert(1)</script><p>kept</p>')).toBe('kept');
    const unsafe = markdownToHtml('[x](javascript:alert(1))');
    expect(unsafe.toLowerCase()).not.toContain('<a');
    expect(unsafe.toLowerCase()).not.toContain('href=');
    expect(htmlToMarkdown('<img src=x onerror=alert(1)><p>kept</p>')).toBe('kept');
  });
});
