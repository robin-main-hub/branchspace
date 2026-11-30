import { describe, expect, it } from 'vitest';
import { isFilterActive, matchesFilter, type CardFacets } from '../canvas/facets';

const facets: CardFacets = { statusId: 's1', tags: ['Seoul', 'MLB-Cap'], tasksOpen: 1, tasksTotal: 2 };

describe('batch-c tag filter', () => {
  it('matches tags case-insensitively', () => {
    expect(matchesFilter(facets, { statusIds: [], tags: ['seoul'], onlyOpenTasks: false })).toBe(true);
    expect(matchesFilter(facets, { statusIds: [], tags: ['mlb-cap'], onlyOpenTasks: false })).toBe(true);
    expect(matchesFilter(facets, { statusIds: [], tags: ['busan'], onlyOpenTasks: false })).toBe(false);
  });

  it('still honors status and open-task filters', () => {
    expect(matchesFilter(facets, { statusIds: ['s1'], tags: [], onlyOpenTasks: true })).toBe(true);
    expect(matchesFilter(facets, { statusIds: ['s2'], tags: [], onlyOpenTasks: false })).toBe(false);
    expect(isFilterActive({ statusIds: [], tags: [], onlyOpenTasks: false })).toBe(false);
  });
});
