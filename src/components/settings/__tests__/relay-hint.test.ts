import { describe, expect, it } from 'vitest';
import { plainHttpRelayHint } from '../SyncSharePane';

describe('plainHttpRelayHint', () => {
  it('warns when LAN binding is enabled', () => {
    expect(plainHttpRelayHint(true, '')).toBe(true);
    expect(plainHttpRelayHint(true, 'https://relay.example')).toBe(true);
  });

  it('warns for external plain http and ignores loopback or https', () => {
    expect(plainHttpRelayHint(false, 'http://192.168.1.20:47840')).toBe(true);
    expect(plainHttpRelayHint(false, 'http://100.64.1.1:47840')).toBe(true);
    expect(plainHttpRelayHint(false, 'http://127.0.0.1:47840')).toBe(false);
    expect(plainHttpRelayHint(false, 'http://localhost:47840')).toBe(false);
    expect(plainHttpRelayHint(false, 'http://[::1]:47840')).toBe(false);
    expect(plainHttpRelayHint(false, 'https://relay.example')).toBe(false);
    expect(plainHttpRelayHint(false, '')).toBe(false);
  });
});
