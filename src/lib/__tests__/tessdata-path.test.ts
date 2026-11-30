import { afterEach, describe, expect, it, vi } from 'vitest';
import { tessdataLangPath } from '../document-extract';

describe('tessdata path', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves the public tessdata directory from the page URL', () => {
    vi.stubGlobal('window', { location: { href: 'http://127.0.0.1:1420/index.html' } });
    const path = tessdataLangPath();
    expect(path.endsWith('/tessdata/')).toBe(true);
    expect(path.startsWith('http://127.0.0.1:1420/')).toBe(true);
    expect(path.includes('document-extract')).toBe(false);
    expect(path.includes('/src/')).toBe(false);
  });
});