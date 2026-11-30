import { useEffect, useRef, useState } from 'react';
import { Copy, Radio, Server } from 'lucide-react';
import type { SyncConnectionState, SyncMode } from '../../lib/bindings';
import { copyText } from '../../lib/clipboard';
import { useSyncStore } from '../../store/sync-store';

const icon = { strokeWidth: 1.75, size: 15 } as const;

const MODES: Array<{ id: SyncMode; label: string }> = [
  { id: 'off', label: '끄기' },
  { id: 'relay', label: '자체 릴레이' },
  { id: 'folder', label: '폴더 미러' },
];

const fieldClass = 'w-full rounded-lg px-2.5 py-1.5 outline-none';
const fieldStyle = { background: 'var(--bs-well)', color: 'var(--bs-ink)', border: '1px solid transparent' } as const;

const STATUS_LABEL: Record<SyncConnectionState, string> = {
  off: '꺼짐',
  idle: '대기 중',
  syncing: '동기화 중',
  live: '연결됨',
  conflict: '충돌',
  offline: '오프라인',
  error: '오류',
};

const LOOPBACK_HOSTS = new Set(['localhost', '::1', '0:0:0:0:0:0:0:1']);

export function plainHttpRelayHint(allowLan: boolean, relayUrl: string): boolean {
  if (allowLan) return true;
  return externalPlainHttp(relayUrl);
}

function externalPlainHttp(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  return !loopbackHost(parsed.hostname);
}

function loopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_HOSTS.has(host)) return true;
  return host.startsWith('127.');
}

function RelayTlsNote() {
  return (
    <p className="mb-3" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
      내장 릴레이는 TLS 없이 HTTP로 동작합니다. Tailscale이나 WireGuard, 또는 https:// 주소를 제공하는 리버스 프록시 사용을 권장합니다.
    </p>
  );
}

function statusColor(state: SyncConnectionState): string {
  if (state === 'live') return '#16A34A';
  if (state === 'syncing') return 'var(--bs-accent-hex)';
  if (state === 'conflict') return '#D97706';
  if (state === 'error') return '#DC2626';
  return 'var(--bs-muted)';
}

function formatSynced(at: number | undefined): string {
  if (!at) return '아직 동기화하지 않음';
  return new Date(at).toLocaleString();
}

function displayFolder(name: string | undefined, linked: boolean): string {
  if (!linked || !name) return '선택한 폴더 없음';
  const parts = name.split(/[/\\]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] || 'BranchSpaceSync';
}

export function SyncSharePane() {
  const config = useSyncStore((state) => state.config);
  const status = useSyncStore((state) => state.status);
  const busy = useSyncStore((state) => state.busy);
  const error = useSyncStore((state) => state.error);
  const updateConfig = useSyncStore((state) => state.updateConfig);
  const setToken = useSyncStore((state) => state.setToken);
  const clearToken = useSyncStore((state) => state.clearToken);
  const pickFolder = useSyncStore((state) => state.pickFolder);
  const startLocalRelay = useSyncStore((state) => state.startLocalRelay);
  const stopLocalRelay = useSyncStore((state) => state.stopLocalRelay);
  const testConnection = useSyncStore((state) => state.testConnection);
  const syncNow = useSyncStore((state) => state.syncNow);

  const [deviceName, setDeviceName] = useState(config.deviceName);
  const [relayUrl, setRelayUrl] = useState(config.relayUrl ?? '');
  const [token, setTokenDraft] = useState('');
  const [port, setPort] = useState(String(config.localRelayPort || 47840));
  const [allowLan, setAllowLan] = useState(config.localRelayLan);

  useEffect(() => {
    setDeviceName(config.deviceName);
  }, [config.deviceName]);

  useEffect(() => {
    setRelayUrl(config.relayUrl ?? '');
  }, [config.relayUrl]);

  useEffect(() => {
    setPort(String(config.localRelayPort || 47840));
  }, [config.localRelayPort]);

  useEffect(() => {
    setAllowLan(config.localRelayLan);
  }, [config.localRelayLan]);

  const relay = status.localRelay;
  const effectiveRelayUrl = relayUrl.trim() || relay.localUrl || '';
  const savedRelayUrl = config.relayUrl?.trim() ?? '';
  const relayUrlDirty = relayUrl.trim() !== savedRelayUrl;
  const showRelay = config.mode === 'relay' || config.mode === 'off';

  return (
    <div>
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">동기화 · 공유</h2>
        <StatusBadge state={status.state} />
      </div>
      {error ? (
        <p className="mb-3" style={{ color: '#DC2626' }}>
          {error}
        </p>
      ) : null}

      <div className="mb-4 flex flex-wrap gap-1 rounded-full p-0.5" style={{ background: 'var(--bs-well)', width: 'fit-content' }} role="group" aria-label="동기화 방식">
        {MODES.map((mode) => {
          const selected = config.mode === mode.id;
          return (
            <button
              key={mode.id}
              type="button"
              aria-pressed={selected}
              className="whitespace-nowrap rounded-full px-3 py-1"
              style={{ background: selected ? 'var(--bs-card)' : 'transparent', color: selected ? 'var(--bs-ink)' : 'var(--bs-muted)' }}
              onClick={() => void updateConfig({ mode: mode.id })}
            >
              {mode.label}
            </button>
          );
        })}
      </div>

      {showRelay ? (
        <section className="mb-4 rounded-2xl p-4" style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)' }}>
          <div className="mb-3 flex items-center gap-2">
            <Server {...icon} />
            <h3 className="text-sm font-medium">릴레이</h3>
          </div>
          <label className="mb-3 block">
            <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
              기기 이름
            </span>
            <input
              aria-label="기기 이름"
              className={fieldClass}
              style={fieldStyle}
              value={deviceName}
              onChange={(event) => setDeviceName(event.target.value)}
              onBlur={() => {
                const next = deviceName.trim();
                if (next && next !== config.deviceName) void updateConfig({ deviceName: next });
              }}
            />
          </label>
          <div className="mb-3 flex items-center gap-2">
            <span style={{ color: 'var(--bs-secondary)' }}>기기 ID</span>
            <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontFamily: 'var(--bs-font-mono)', fontSize: 12 }}>
              {config.deviceId || '대기 중'}
            </span>
          </div>
          {config.mode === 'relay' ? (
            <>
              <label className="mb-1 block">
                <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
                  릴레이 주소
                </span>
                <div className="flex gap-2">
                  <input
                    aria-label="릴레이 주소"
                    className={fieldClass}
                    style={fieldStyle}
                    placeholder="http://127.0.0.1:47840"
                    value={relayUrl}
                    onChange={(event) => setRelayUrl(event.target.value)}
                  />
                  <button
                    type="button"
                    className="rounded-lg px-3"
                    style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                    onClick={() => {
                      const next = relayUrl.trim();
                      setRelayUrl(next);
                      void updateConfig({ relayUrl: next });
                    }}
                  >
                    저장
                  </button>
                </div>
              </label>
              <p className="mb-3" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                릴레이 주소를 변경하면 저장된 토큰이 지워집니다.
              </p>
            </>
          ) : null}
          <SyncTokenFields
            hasToken={config.hasRelayToken}
            token={token}
            busy={busy}
            onChange={setTokenDraft}
            onSave={() => {
              const next = token;
              void setToken(next).then((saved) => {
                if (saved) setTokenDraft('');
              });
            }}
            onClear={() => void clearToken()}
          />

          <div className="rounded-xl p-3" style={{ background: 'var(--bs-well)' }}>
            <div className="mb-2 flex items-center gap-2">
              <Radio {...icon} />
              <h4 className="text-sm font-medium">내장 로컬 릴레이</h4>
            </div>
            <div className="mb-2 flex flex-wrap items-end gap-3">
              <label>
                <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
                  포트
                </span>
                <input
                  aria-label="릴레이 포트"
                  className="w-28 rounded-lg px-2.5 py-1.5 outline-none"
                  style={{ ...fieldStyle, background: 'var(--bs-card)' }}
                  inputMode="numeric"
                  value={port}
                  onChange={(event) => {
                    const parsed = Number(event.target.value.replace(/[^\d]/g, '').slice(0, 5));
                    setPort(Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535 ? String(parsed) : '');
                  }}
                />
              </label>
              <label className="flex items-center gap-2 pb-2">
                <input type="checkbox" checked={allowLan} onChange={(event) => setAllowLan(event.target.checked)} />
                LAN / VPN 접근 허용 (0.0.0.0)
              </label>
            </div>
            {plainHttpRelayHint(allowLan, relayUrl) ? <RelayTlsNote /> : null}
            <button
              type="button"
              className="rounded-lg px-3 py-1.5"
              style={{ background: relay.running ? 'transparent' : 'var(--bs-cta)', color: relay.running ? 'var(--bs-ink)' : 'var(--bs-cta-text)', border: relay.running ? '1px solid var(--bs-border)' : '1px solid transparent' }}
              disabled={busy}
              onClick={() => {
                const parsed = Number(port);
                if (relay.running) void stopLocalRelay();
                else void startLocalRelay(Number.isFinite(parsed) && parsed > 0 ? parsed : 47840, allowLan);
              }}
            >
              {relay.running ? '릴레이 중지' : '내장 릴레이 시작'}
            </button>
            {relay.running ? (
              <div className="mt-3 flex flex-col gap-2">
                {relay.localUrl ? <RelayUrlRow label="로컬 주소" url={relay.localUrl} /> : null}
                {relay.tailscaleUrl ? <RelayUrlRow label="VPN 주소" url={relay.tailscaleUrl} /> : null}
              </div>
            ) : null}
            <p className="mt-3" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              위 동기화 토큰에 공용 암호를 설정하면 다른 기기가 같은 암호로 이 릴레이에 연결할 수 있습니다.
            </p>
          </div>

          {config.mode === 'relay' ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-label="연결 테스트"
                className="rounded-lg px-3 py-1.5"
                style={{ border: '1px solid var(--bs-border)' }}
                disabled={busy || effectiveRelayUrl.length === 0}
                onClick={() => {
                  const next = effectiveRelayUrl;
                  if (!next) return;
                  void (async () => {
                    const saved = await updateConfig({ relayUrl: next });
                    if (!saved) return;
                    await testConnection();
                  })();
                }}
              >
                연결 테스트
              </button>
              <button type="button" className="rounded-lg px-3 py-1.5" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} disabled={busy} onClick={() => void syncNow()}>
                지금 동기화
              </button>
              <span style={{ color: 'var(--bs-muted)' }}>{formatSynced(status.lastSyncedAt)}</span>
              {relayUrlDirty ? (
                <p className="mt-2" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                  테스트 시 현재 주소를 먼저 저장합니다.
                </p>
              ) : null}
            </div>
          ) : null}
          {status.lastError ? (
            <p className="mt-2" style={{ color: '#DC2626' }}>
              {status.lastError}
            </p>
          ) : null}
        </section>
      ) : null}

      {config.mode === 'folder' ? (
        <section className="mb-4 rounded-2xl p-4" style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)' }}>
          <h3 className="mb-2 text-sm font-medium">폴더 미러</h3>
          <p className="mb-3" style={{ color: 'var(--bs-ink)' }}>
            {displayFolder(config.folderDisplayName, config.hasFolderTarget)}
          </p>
          <p className="mb-3" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
            동기화된 클라우드 폴더나 네트워크 공유를 선택하세요.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="rounded-lg px-3 py-1.5" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} disabled={busy} onClick={() => void pickFolder()}>
              동기화 폴더 선택
            </button>
            <button type="button" className="rounded-lg px-3 py-1.5" style={{ border: '1px solid var(--bs-border)' }} disabled={busy} onClick={() => void syncNow()}>
              지금 동기화
            </button>
            <span style={{ color: 'var(--bs-muted)' }}>
              {STATUS_LABEL[status.state]} · {formatSynced(status.lastSyncedAt)}
            </span>
          </div>
        </section>
      ) : null}

      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={config.autoSync}
          onChange={(event) => void updateConfig({ autoSync: event.target.checked })}
        />
        저장할 때 보드 자동 동기화
      </label>
    </div>
  );
}

function SyncTokenFields({
  hasToken,
  token,
  busy,
  onChange,
  onSave,
  onClear,
}: {
  hasToken: boolean;
  token: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onClear: () => void;
}) {
  return (
    <>
      <label className="mb-2 block">
        <span className="mb-1 flex items-center gap-2" style={{ color: 'var(--bs-secondary)' }}>
          동기화 토큰
          {hasToken ? (
            <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 11 }}>
              설정됨
            </span>
          ) : null}
        </span>
        <input
          aria-label="동기화 토큰"
          type="password"
          autoComplete="off"
          className={fieldClass}
          style={fieldStyle}
          value={token}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      <div className="mb-4 flex gap-2">
        <button
          type="button"
          className="rounded-lg px-3 py-1.5"
          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
          disabled={busy || token.trim().length === 0}
          onClick={onSave}
        >
          키체인에 저장
        </button>
        <button type="button" className="rounded-lg px-3 py-1.5" style={{ border: '1px solid var(--bs-border)' }} disabled={busy} onClick={onClear}>
          토큰 지우기
        </button>
      </div>
    </>
  );
}

function StatusBadge({ state }: { state: SyncConnectionState }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}>
      <span aria-hidden className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: statusColor(state) }} />
      {STATUS_LABEL[state]}
    </span>
  );
}

function RelayUrlRow({ label, url }: { label: string; url: string }) {
  const updateConfig = useSyncStore((state) => state.updateConfig);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span style={{ color: 'var(--bs-secondary)', minWidth: 96 }}>{label}</span>
      <code className="truncate" style={{ fontFamily: 'var(--bs-font-mono)', fontSize: 12 }}>
        {url}
      </code>
      <button type="button" className="rounded-lg px-2 py-1" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-card)' }} onClick={() => void updateConfig({ mode: 'relay', relayUrl: url })}>
        릴레이 주소로 사용
      </button>
      <button
        type="button"
        aria-label={`${label} 복사`}
        className="inline-flex h-7 w-7 items-center justify-center rounded-lg"
        style={{ color: 'var(--bs-secondary)' }}
        onClick={() => {
          void copyText(url)
            .then(() => {
              setCopied(true);
              if (timer.current !== null) window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setCopied(false), 2000);
            })
            .catch(() => setCopied(false));
        }}
      >
        <Copy {...icon} />
      </button>
      <span role="status" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{copied ? '복사됨' : ''}</span>
    </div>
  );
}
