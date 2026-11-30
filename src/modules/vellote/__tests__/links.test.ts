import { describe, expect, it } from 'vitest';
import { computeRelevance, extractTypedLinks, extractWikilinks, normalizeTags, parseTasks } from '../links';

describe('extractWikilinks', () => {
  it('reads targets, labels, and embeds, and skips fenced or broken links', () => {
    const text = [
      'See [[Alpha]] and [[Beta|shown]].',
      'Embed ![[Gamma#section]].',
      'Broken [[No close',
      '```',
      '[[Hidden]]',
      '```',
      'Inline `[[Also hidden]]` stays out.',
    ].join('\n');
    expect(extractWikilinks(text)).toEqual([
      { raw: '[[Alpha]]', target: 'Alpha', label: null, embed: false },
      { raw: '[[Beta|shown]]', target: 'Beta', label: 'shown', embed: false },
      { raw: '![[Gamma#section]]', target: 'Gamma#section', label: null, embed: true },
    ]);
  });
});

describe('normalizeTags', () => {
  it('trims, strips hashes, collapses spaces, and keeps the first spelling', () => {
    expect(normalizeTags(['  #Research  ', 'research', 'canvas   notes'])).toEqual(['Research', 'canvas notes']);
  });

  it('rejects commas, blank tags, overlong tags, and a seventeenth tag', () => {
    expect(() => normalizeTags(['one,two'])).toThrow('invalidTag');
    expect(() => normalizeTags(['   '])).toThrow('invalidTag');
    expect(() => normalizeTags(['x'.repeat(33)])).toThrow('invalidTag');
    expect(() => normalizeTags(Array.from({ length: 17 }, (_, index) => `tag${index}`))).toThrow('tooManyTags');
  });
});

describe('computeRelevance', () => {
  it('scores direct links and shared tags, and records missing or ambiguous targets', () => {
    const index = computeRelevance([
      { pageId: 'a', title: 'Alpha', tags: ['Shared', 'solo'], markdown: 'Go to [[Beta]] and [[Missing]] and [[Same Name]] and [[a]].' },
      { pageId: 'b', title: 'Beta', tags: ['shared'], markdown: 'Back to [[Alpha]].' },
      { pageId: 'c', title: 'Same Name', tags: [], markdown: '' },
      { pageId: 'd', title: 'Same Name', tags: [], markdown: '' },
    ]);
    expect(index.edges).toEqual([
      { a: 'a', b: 'b', aLinksB: true, bLinksA: true, sharedTags: ['Shared'], score: 210 },
    ]);
    expect(index.unresolved).toEqual([
      { sourcePageId: 'a', raw: '[[Missing]]', reason: 'missing', candidates: [] },
      { sourcePageId: 'a', raw: '[[Same Name]]', reason: 'ambiguous', candidates: ['c', 'd'] },
    ]);
  });
});

describe('typed page links and task parsing', () => {
  it('resolves page:// links with the same id/title rules as wikilinks', () => {
    const index = computeRelevance([
      { pageId: 'a', title: 'Alpha', tags: [], markdown: 'See [doc](page://b) and [gone](page://missing).' },
      { pageId: 'b', title: 'Beta', tags: [], markdown: 'plain' },
    ]);
    expect(index.edges).toEqual([
      { a: 'a', b: 'b', aLinksB: true, bLinksA: false, sharedTags: [], score: 100 },
    ]);
    expect(index.unresolved).toEqual([
      { sourcePageId: 'a', raw: 'page://missing', reason: 'missing', candidates: [] },
    ]);
    expect(extractTypedLinks('See [doc](page://b).')).toEqual([{ uri: 'page://b', label: 'doc' }]);
  });

  it('trims task text, uses single-space separators, floors indent/2, and allows spaces after quotes', () => {
    const tasks = parseTasks('- [ ]   spaced   \n\t- [x] tabbed\n> - [ ] quoted\n>\t- [ ] tab quote\n-  [ ] double space\n- [ ]\t tab sep\n  - [ ] nested\n     - [ ] deeper');
    expect(tasks.map((task) => [task.text, task.depth, task.checked])).toEqual([
      ['spaced', 0, false],
      ['tabbed', 1, true],
      ['quoted', 0, false],
      ['nested', 1, false],
      ['deeper', 2, false],
    ]);
  });
});
