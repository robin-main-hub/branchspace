import { describe, expect, it } from 'vitest';
import { exportNodeAsset, openNodeFile, saveTextExport } from '../api';

describe('batch-c api text exports', () => {
  it('saveTextExport falls back to a download result on web', async () => {
    const saved = await saveTextExport('board.md', 'text/markdown;charset=utf-8', '# hi');
    expect(saved).not.toBeNull();
    expect(saved?.fileName).toBe('board.md');
    expect(saved?.byteLen).toBeGreaterThan(0);
  });

  it('openNodeFile resolves false on web where there are no local files', async () => {
    await expect(openNodeFile('board', 'node')).resolves.toBe(false);
  });

  it('exportNodeAsset resolves null on web', async () => {
    await expect(exportNodeAsset('board', 'node', 'asset.bin')).resolves.toBeNull();
  });
});
