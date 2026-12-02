import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  Bot,
  Box,
  Cable,
  Cloud,
  Cpu,
  Keyboard,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import type {
  AppConfig,
  CliAgentKind,
  EdgeStyle,
  GesturePreset,
  McpServerConfig,
  McpTransport,
  ModelConfig,
  PersonaPrompt,
  ProviderConfig,
  ProviderKind,
  ThemeMode,
  WireProtocol,
} from '../../lib/bindings';
import { api, type AppPaths, type CatalogModel, type ModelGroup } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { SyncSharePane } from './SyncSharePane';
import { SETTINGS_TABS, type SettingsTab, useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';

const icon = { strokeWidth: 1.75, size: 15 } as const;

const TAB_META: Record<SettingsTab, { label: string; icon: typeof UserRound }> = {
  personas: { label: '페르소나', icon: UserRound },
  skills: { label: '스킬', icon: Sparkles },
  subscription: { label: '구독 CLI', icon: Bot },
  apiProviders: { label: 'API 키', icon: KeyRound },
  ollama: { label: 'Ollama 로컬', icon: Box },
  custom: { label: '커스텀 모델', icon: Server },
  connectors: { label: '외부 연동 (MCP)', icon: Cable },
  models: { label: '모델 관리', icon: Cpu },
  shortcuts: { label: '단축키', icon: Keyboard },
  system: { label: '시스템 · 저장소', icon: SlidersHorizontal },
  syncShare: { label: '동기화 · 공유', icon: Cloud },
};

const API_SPECS: Array<{ id: string; kind: ProviderKind; label: string }> = [
  { id: 'anthropic', kind: 'anthropic', label: 'Anthropic' },
  { id: 'openai', kind: 'openAi', label: 'OpenAI' },
  { id: 'google', kind: 'google', label: 'Google' },
  { id: 'xai', kind: 'xAi', label: 'xAI' },
  { id: 'deepseek', kind: 'deepSeek', label: 'DeepSeek' },
  { id: 'groq', kind: 'groq', label: 'Groq' },
  { id: 'openrouter', kind: 'openRouter', label: 'OpenRouter' },
  { id: 'perplexity', kind: 'perplexity', label: 'Perplexity' },
  { id: 'fal', kind: 'fal', label: 'Fal' },
];

const EDGE_OPTIONS: Array<{ id: EdgeStyle; label: string }> = [
  { id: 'default', label: '곡선' },
  { id: 'straight', label: '직선' },
  { id: 'step', label: '직각' },
  { id: 'smoothstep', label: '부드러운 직각' },
  { id: 'simplebezier', label: '단순 곡선' },
];

const SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: 'Cmd/Ctrl K', action: '보드 내 검색' },
  { keys: 'Cmd/Ctrl Z', action: '실행 취소' },
  { keys: 'Cmd/Ctrl Shift Z', action: '다시 실행' },
  { keys: 'Cmd/Ctrl D', action: '선택 항목 복제' },
  { keys: 'Backspace / Delete', action: '선택 항목 삭제' },
];

const fieldClass = 'w-full rounded-lg px-2.5 py-1.5 outline-none';
const fieldStyle = { background: 'var(--bs-well)', color: 'var(--bs-ink)', border: '1px solid transparent' } as const;

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function encodeModel(model: ModelConfig | undefined): string {
  if (!model) return '';
  return `${model.providerId}\t${model.modelId}`;
}

function modelFromKey(groups: ModelGroup[], key: string): ModelConfig | undefined {
  const split = key.indexOf('\t');
  if (split < 0) return undefined;
  const providerId = key.slice(0, split);
  const modelId = key.slice(split + 1);
  const model = groups.flatMap((group) => group.models).find((item) => item.providerId === providerId && item.modelId === modelId);
  if (!model) return undefined;
  return { providerId: model.providerId, modelId: model.modelId, displayName: model.displayName };
}

function agentLabel(agent: CliAgentKind): string {
  return agent === 'claudeCode' ? 'Claude Code' : 'Codex CLI';
}

// CLI subscription options. Local 1:1 mirror of
// crates/branchspace-core/src/models.rs (ClaudeCodeOptions / CodexOptions,
// read-only reference - the Rust structs are the contract). Kept local so
// this file stays tsc-clean until batch A regenerates bindings.ts.
// Serialized values: ClaudePermissionMode is camelCase
// ("default" | "acceptEdits" | "plan"); CodexApprovalPolicy and
// CodexSandboxMode are kebab-case ("on-request" | "untrusted" | "never",
// "workspace-write" | "read-only" | "danger-full-access").
export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan';
export type CodexApprovalPolicy = 'on-request' | 'untrusted' | 'never';
export type CodexSandboxMode = 'workspace-write' | 'read-only' | 'danger-full-access';

export interface ClaudeCodeOptions {
  permissionMode: ClaudePermissionMode;
  maxTurns: number;
  cliPath: string | null;
}

export interface CodexOptions {
  approvalPolicy: CodexApprovalPolicy;
  sandboxMode: CodexSandboxMode;
  cliPath: string | null;
}

export type AppConfigWithCliOptions = AppConfig & {
  claudeCodeOptions?: ClaudeCodeOptions | null;
  codexOptions?: CodexOptions | null;
};

export const MAX_CLAUDE_MAX_TURNS = 10000;
export const DEFAULT_CLAUDE_CODE_OPTIONS: ClaudeCodeOptions = { permissionMode: 'default', maxTurns: 100, cliPath: null };
export const DEFAULT_CODEX_OPTIONS: CodexOptions = { approvalPolicy: 'on-request', sandboxMode: 'workspace-write', cliPath: null };

export interface CliDangerSelection {
  permissionMode: string;
  approvalPolicy: string;
  sandboxMode: string;
}

export function isDangerousCliSelection(selection: CliDangerSelection): boolean {
  return (
    selection.sandboxMode === 'danger-full-access' ||
    selection.approvalPolicy === 'never' ||
    selection.permissionMode === 'bypassPermissions'
  );
}

export function normalizeClaudeMaxTurns(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CLAUDE_CODE_OPTIONS.maxTurns;
  return Math.min(MAX_CLAUDE_MAX_TURNS, Math.max(0, Math.round(value)));
}

function PaneTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <h2 className="text-sm font-medium">{title}</h2>
      {action}
    </div>
  );
}

function ErrorLine({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p className="mb-3" role="alert" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
      {message}
    </p>
  );
}

function RefreshButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1"
      style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
      onClick={onClick}
    >
      <RefreshCw {...icon} />
      {label}
    </button>
  );
}

function PersonasPane() {
  const personas = useSettingsStore((state) => state.config.personas);
  const upsertPersona = useSettingsStore((state) => state.upsertPersona);
  const deletePersona = useSettingsStore((state) => state.deletePersona);
  const [draft, setDraft] = useState<PersonaPrompt>({ id: '', name: '', prompt: '' });
  const [error, setError] = useState('');

  async function save(): Promise<void> {
    const name = draft.name.trim();
    const prompt = draft.prompt.trim();
    if (!name || !prompt) {
      setError('이름과 프롬프트를 입력해 주세요.');
      return;
    }
    setError('');
    const persona: PersonaPrompt = { id: draft.id || newId('persona'), name, prompt };
    await upsertPersona(persona);
    setDraft({ id: '', name: '', prompt: '' });
  }

  return (
    <div>
      <PaneTitle title="페르소나" />
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input
          aria-label="페르소나 이름"
          className={fieldClass}
          style={fieldStyle}
          placeholder="이름"
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
        <textarea
          aria-label="페르소나 프롬프트"
          className={`${fieldClass} min-h-24 resize-y`}
          style={fieldStyle}
          placeholder="프롬프트"
          value={draft.prompt}
          onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
        />
        <div className="flex gap-2">
          <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save().catch((reason: unknown) => setError(errorText(reason, '페르소나를 저장하지 못했습니다.')))}>
            {draft.id ? '페르소나 저장' : '페르소나 추가'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft({ id: '', name: '', prompt: '' })}>
              취소
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {personas.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>아직 페르소나가 없습니다.</li> : null}
        {personas.map((persona) => (
          <li key={persona.id} className="rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-border)' }}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-medium">{persona.name}</p>
                <p className="line-clamp-2" style={{ color: 'var(--bs-muted)' }}>
                  {persona.prompt}
                </p>
              </div>
              <span className="flex shrink-0 gap-1">
                <button type="button" className="rounded-lg px-2 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft(persona)}>
                  편집
                </button>
                <button type="button" aria-label={`${persona.name} 삭제`} className="inline-flex h-7 w-7 items-center justify-center rounded-lg" onClick={() => void deletePersona(persona.id).catch((reason: unknown) => setError(errorText(reason, '페르소나를 삭제하지 못했습니다.')))}>
                  <Trash2 {...icon} />
                </button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SkillsPane() {
  const skills = useSettingsStore((state) => state.config.skills);
  const refreshSkills = useSettingsStore((state) => state.refreshSkills);
  const [error, setError] = useState('');
  return (
    <div>
      <PaneTitle
        title="스킬"
        action={
          <RefreshButton
            label="새로고침"
            onClick={() => {
              setError('');
              void refreshSkills().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : '스킬을 새로고침하지 못했습니다.');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <ul className="flex flex-col gap-2">
        {skills.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>로컬 스킬이 없습니다.</li> : null}
        {skills.map((skill) => (
          <li key={`${skill.source}:${skill.name}`} className="rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-border)' }}>
            <p className="font-medium">{skill.name}</p>
            <p className="bs-mono truncate" style={{ color: 'var(--bs-muted)' }}>
              {skill.source}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SubscriptionPane() {
  const fullConfig = useSettingsStore((state) => state.config);
  const config = fullConfig as AppConfigWithCliOptions;
  const agents = fullConfig.cliAgents;
  const updateConfig = useSettingsStore((state) => state.updateConfig);
  const refreshCliAgents = useSettingsStore((state) => state.refreshCliAgents);
  const refreshModels = useSettingsStore((state) => state.refreshModels);
  const loginCliAgent = useSettingsStore((state) => state.loginCliAgent);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [dangerAck, setDangerAck] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [loginBusy, setLoginBusy] = useState<CliAgentKind | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const autoLoaded = useRef(false);
  const [claude, setClaude] = useState<ClaudeCodeOptions>(() => ({
    permissionMode: config.claudeCodeOptions?.permissionMode ?? DEFAULT_CLAUDE_CODE_OPTIONS.permissionMode,
    maxTurns: config.claudeCodeOptions?.maxTurns ?? DEFAULT_CLAUDE_CODE_OPTIONS.maxTurns,
    cliPath: config.claudeCodeOptions?.cliPath ?? null,
  }));
  const [codex, setCodex] = useState<CodexOptions>(() => ({
    approvalPolicy: config.codexOptions?.approvalPolicy ?? DEFAULT_CODEX_OPTIONS.approvalPolicy,
    sandboxMode: config.codexOptions?.sandboxMode ?? DEFAULT_CODEX_OPTIONS.sandboxMode,
    cliPath: config.codexOptions?.cliPath ?? null,
  }));

  useEffect(() => {
    if (config.claudeCodeOptions) {
      setClaude({
        permissionMode: config.claudeCodeOptions.permissionMode,
        maxTurns: config.claudeCodeOptions.maxTurns,
        cliPath: config.claudeCodeOptions.cliPath,
      });
    }
  }, [config.claudeCodeOptions]);

  useEffect(() => {
    if (config.codexOptions) {
      setCodex({
        approvalPolicy: config.codexOptions.approvalPolicy,
        sandboxMode: config.codexOptions.sandboxMode,
        cliPath: config.codexOptions.cliPath,
      });
    }
  }, [config.codexOptions]);

  useEffect(() => {
    if (autoLoaded.current) return;
    autoLoaded.current = true;
    setAccountBusy(true);
    void refreshCliAgents()
      .then(() => setStatusMessage('계정 정보를 불러왔습니다'))
      .catch((reason: unknown) => {
        setError(errorText(reason, 'CLI 계정 정보를 불러오지 못했습니다.'));
      })
      .finally(() => setAccountBusy(false));
  }, [refreshCliAgents]);

  const dangerous = isDangerousCliSelection({
    permissionMode: claude.permissionMode,
    approvalPolicy: codex.approvalPolicy,
    sandboxMode: codex.sandboxMode,
  });

  async function saveCliOptions(): Promise<void> {
    if (dangerous && !dangerAck) {
      setError('이 조합은 승인 없이 실행됩니다. 확인란을 체크한 뒤 적용해 주세요.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      const claudePath = claude.cliPath?.trim() ?? '';
      const codexPath = codex.cliPath?.trim() ?? '';
      await updateConfig((latest) => ({
        ...latest,
        claudeCodeOptions: {
          permissionMode: claude.permissionMode,
          maxTurns: normalizeClaudeMaxTurns(claude.maxTurns),
          cliPath: claudePath ? claudePath : null,
        },
        codexOptions: {
          approvalPolicy: codex.approvalPolicy,
          sandboxMode: codex.sandboxMode,
          cliPath: codexPath ? codexPath : null,
        },
      }));
      setDangerAck(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'CLI 옵션을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function loadAccounts(): Promise<void> {
    setError('');
    setStatusMessage('');
    setAccountBusy(true);
    try {
      await refreshCliAgents();
      setStatusMessage('계정 정보를 불러왔습니다');
    } catch (reason) {
      setError(errorText(reason, 'CLI 계정 정보를 불러오지 못했습니다.'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function loginAgent(agent: CliAgentKind): Promise<void> {
    setError('');
    setStatusMessage('');
    setLoginBusy(agent);
    try {
      await loginCliAgent(agent);
      setStatusMessage('계정이 연결되었습니다');
    } catch (reason) {
      setError(errorText(reason, 'OAuth 로그인을 완료하지 못했습니다.'));
    } finally {
      setLoginBusy(null);
    }
  }

  return (
    <div>
      <PaneTitle
        title="구독 CLI"
        action={
          <span className="flex gap-1">
            <RefreshButton label="모델 새로고침" onClick={() => {
              setError('');
              void refreshModels().catch((reason: unknown) => {
                setError(errorText(reason, '모델을 새로고침하지 못했습니다.'));
              });
            }} />
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 disabled:opacity-40"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
              disabled={accountBusy}
              onClick={() => void loadAccounts()}
            >
              <RefreshCw {...icon} />
              {accountBusy ? '불러오는 중…' : '내 컴퓨터 계정 불러오기'}
            </button>
          </span>
        }
      />
      <ErrorLine message={error} />
      {statusMessage ? (
        <p className="mb-3" role="status" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
          {statusMessage}
        </p>
      ) : null}
      <ul className="mb-5 flex flex-col gap-2">
        {agents.map((agent) => {
          const authenticated = agent.authenticated === true;
          const badgeLabel = !agent.installed ? '찾을 수 없음' : authenticated ? '연결됨' : '로그인 필요';
          const badgeStyle = !agent.installed
            ? { background: 'var(--bs-well)', color: 'var(--bs-muted)' }
            : authenticated
              ? { background: '#e6f4ea', color: '#1f6f3f' }
              : { background: '#fff4d6', color: '#8a5a00' };
          const installHint = agent.agent === 'claudeCode' ? 'npm i -g @anthropic-ai/claude-code' : 'npm i -g @openai/codex';
          const busy = loginBusy === agent.agent;
          return (
            <li key={agent.agent} className="flex items-start justify-between gap-2 rounded-xl px-3 py-3" style={{ border: '1px solid var(--bs-border)' }}>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="font-medium">{agentLabel(agent.agent)}</p>
                  <span className="rounded-full px-2 py-0.5" style={{ ...badgeStyle, fontSize: 12 }}>
                    {badgeLabel}
                  </span>
                </div>
                {agent.installed && authenticated && agent.accountLabel ? (
                  <p className="mt-1" style={{ color: 'var(--bs-ink)', fontSize: 12 }}>계정: {agent.accountLabel}</p>
                ) : null}
                <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{agent.version ?? '버전 정보 없음'}</p>
                {agent.binaryPath ? (
                  <p className="bs-mono truncate" title={agent.binaryPath} style={{ color: 'var(--bs-muted)', fontSize: 11 }}>
                    {agent.binaryPath}
                  </p>
                ) : null}
                {!agent.installed ? (
                  <p className="mt-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                    설치: <code className="bs-mono">{installHint}</code>
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {agent.installed && !authenticated ? (
                  <button
                    type="button"
                    className="rounded-full px-3 py-1 disabled:opacity-40"
                    style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                    disabled={busy}
                    onClick={() => void loginAgent(agent.agent)}
                  >
                    {busy ? '로그인 중…' : 'OAuth 로그인'}
                  </button>
                ) : null}
                {agent.installed && authenticated ? (
                  <button
                    type="button"
                    className="rounded-full px-3 py-1 disabled:opacity-40"
                    style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                    disabled={busy}
                    onClick={() => void loginAgent(agent.agent)}
                  >
                    {busy ? '로그인 중…' : '계정 다시 로그인'}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mb-2 font-medium">Claude Code 옵션</p>
      <div className="mb-5 flex flex-col gap-2">
        <label className="block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>권한 모드</span>
          <select aria-label="Claude Code 권한 모드" className={fieldClass} style={fieldStyle} value={claude.permissionMode} onChange={(event) => setClaude({ ...claude, permissionMode: event.target.value as ClaudePermissionMode })}>
            <option value="default">기본</option>
            <option value="acceptEdits">편집 자동 승인</option>
            <option value="plan">계획 전용</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1 flex items-center gap-2" style={{ color: 'var(--bs-secondary)' }}>
            턴당 단계 한도
            {claude.maxTurns === 0 ? <span className="text-xs opacity-70">무제한</span> : null}
          </span>
          <input aria-label="Claude Code 턴당 단계 한도" type="number" min={0} max={MAX_CLAUDE_MAX_TURNS} step={1} className={fieldClass} style={fieldStyle} value={claude.maxTurns} onChange={(event) => setClaude({ ...claude, maxTurns: event.target.value === '' ? 0 : Number(event.target.value) })} />
          <span className="mt-1 block text-xs" style={{ color: 'var(--bs-secondary)' }}>턴당 최대 단계 수로, 기본값은 100입니다(0은 무제한). 변경 사항은 다음 턴부터 적용됩니다. 한도를 높이면 소요 시간과 구독 사용량이 크게 늘어날 수 있습니다.</span>
        </label>
        <label className="block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>CLI 실행 경로 (선택)</span>
          <input aria-label="Claude Code CLI 실행 경로" className={fieldClass} style={fieldStyle} placeholder="/usr/local/bin/claude" value={claude.cliPath ?? ''} onChange={(event) => setClaude({ ...claude, cliPath: event.target.value })} />
        </label>
      </div>
      <p className="mb-2 font-medium">Codex 옵션</p>
      <div className="mb-4 flex flex-col gap-2">
        <label className="block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>승인 정책</span>
          <select aria-label="Codex 승인 정책" className={fieldClass} style={fieldStyle} value={codex.approvalPolicy} onChange={(event) => setCodex({ ...codex, approvalPolicy: event.target.value as CodexApprovalPolicy })}>
            <option value="on-request">요청 시 승인</option>
            <option value="untrusted">신뢰하지 않음</option>
            <option value="never">승인 안 함</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>샌드박스 모드</span>
          <select aria-label="Codex 샌드박스 모드" className={fieldClass} style={fieldStyle} value={codex.sandboxMode} onChange={(event) => setCodex({ ...codex, sandboxMode: event.target.value as CodexSandboxMode })}>
            <option value="workspace-write">작업 폴더 쓰기</option>
            <option value="read-only">읽기 전용</option>
            <option value="danger-full-access">전체 접근 (위험)</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>CLI 실행 경로 (선택)</span>
          <input aria-label="Codex CLI 실행 경로" className={fieldClass} style={fieldStyle} placeholder="/usr/local/bin/codex" value={codex.cliPath ?? ''} onChange={(event) => setCodex({ ...codex, cliPath: event.target.value })} />
        </label>
      </div>
      {dangerous ? (
        <label className="mb-3 flex items-start gap-2 rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-secondary)' }}>
          <input type="checkbox" className="mt-1" checked={dangerAck} onChange={(event) => setDangerAck(event.target.checked)} aria-label="위험한 CLI 옵션 확인" />
          <span style={{ fontSize: 12 }}>승인 없이 실행됩니다. 확인란을 체크한 뒤 저장해 주세요.</span>
        </label>
      ) : null}
      <button
        type="button"
        className="rounded-full px-3 py-1 disabled:opacity-40"
        style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
        disabled={saving || (dangerous && !dangerAck)}
        onClick={() => void saveCliOptions().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'CLI 옵션을 저장하지 못했습니다.'))}
      >
        {saving ? '저장 중…' : 'CLI 옵션 저장'}
      </button>
    </div>
  );
}

function ProviderRow({ spec }: { spec: (typeof API_SPECS)[number] }) {
  const provider = useSettingsStore((state) => state.config.providers.find((item) => item.id === spec.id));
  const summary = useSettingsStore((state) => state.config.providerSummaries.find((item) => item.id === spec.id));
  const upsertProvider = useSettingsStore((state) => state.upsertProvider);
  const setProviderCredential = useSettingsStore((state) => state.setProviderCredential);
  const clearProviderCredential = useSettingsStore((state) => state.clearProviderCredential);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const enabled = provider?.enabled ?? false;
  const configured = summary?.hasCredential ?? false;

  async function toggle(): Promise<void> {
    const current: ProviderConfig = provider ?? { id: spec.id, kind: spec.kind, displayName: spec.label, enabled: false };
    await upsertProvider({ ...current, enabled: !current.enabled });
  }

  return (
    <li className="rounded-xl px-3 py-3" style={{ border: '1px solid var(--bs-border)' }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="font-medium">{spec.label}</p>
          {configured ? (
            <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 11 }}>
              설정됨
            </span>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={`${spec.label} 사용`}
          className="rounded-full px-2.5 py-1"
          style={{ background: enabled ? 'var(--bs-cta)' : 'var(--bs-well)', color: enabled ? 'var(--bs-cta-text)' : 'var(--bs-secondary)' }}
          onClick={() => void toggle().catch((reason: unknown) => setError(errorText(reason, '공급자를 업데이트하지 못했습니다.')))}
        >
          {enabled ? '사용' : '끄기'}
        </button>
      </div>
      <div className="mt-2 flex gap-2">
        <input
          type="password"
          autoComplete="off"
          aria-label={`${spec.label} API 키`}
          className={fieldClass}
          style={fieldStyle}
          placeholder={configured ? '키체인 키 교체' : 'API 키'}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
        />
        <button
          type="button"
          className="shrink-0 rounded-full px-3"
          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
          onClick={() => {
            if (!secret.trim()) return;
            setError('');
            void setProviderCredential(spec.id, secret.trim())
              .then(() => setSecret(''))
              .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '키를 저장하지 못했습니다.'));
          }}
        >
          저장
        </button>
        <button
          type="button"
          className="shrink-0 rounded-full px-3"
          style={{ background: 'var(--bs-well)' }}
          onClick={() => {
            setError('');
            void clearProviderCredential(spec.id)
              .then(() => setSecret(''))
              .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '키를 지우지 못했습니다.'));
          }}
        >
          지우기
        </button>
      </div>
      <ErrorLine message={error} />
    </li>
  );
}

function ApiProvidersPane() {
  return (
    <div>
      <PaneTitle title="API 키" />
      <p className="mb-3" style={{ color: 'var(--bs-muted)' }}>
        본인의 AI API 키(BYOK)를 직접 입력해 연결합니다. 키는 이 Mac의 시스템 키체인에만 안전하게 저장됩니다.
      </p>
      <ul className="flex flex-col gap-2">
        {API_SPECS.map((spec) => (
          <ProviderRow key={spec.id} spec={spec} />
        ))}
      </ul>
    </div>
  );
}

export const EMPTY_OLLAMA_MODELS: CatalogModel[] = [];

export function settingsProviderList<T extends { config: { providers: ProviderConfig[] } }>(state: T): ProviderConfig[] {
  return state.config.providers;
}

export function settingsModelGroups<T extends { modelGroups: ModelGroup[] }>(state: T): ModelGroup[] {
  return state.modelGroups;
}

export function customProviderList(providers: readonly ProviderConfig[]): ProviderConfig[] {
  return providers.filter((item) => item.kind === 'custom');
}

function OllamaPane() {
  const provider = useSettingsStore((state) => state.config.providers.find((item) => item.kind === 'ollama'));
  const modelGroups = useSettingsStore(settingsModelGroups);
  const models = useMemo(
    () => modelGroups.find((group) => group.id === 'ollama')?.models ?? EMPTY_OLLAMA_MODELS,
    [modelGroups],
  );
  const upsertProvider = useSettingsStore((state) => state.upsertProvider);
  const refreshModels = useSettingsStore((state) => state.refreshModels);
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? 'http://127.0.0.1:11434');
  const [error, setError] = useState('');

  useEffect(() => {
    setBaseUrl(provider?.baseUrl ?? 'http://127.0.0.1:11434');
  }, [provider?.baseUrl]);

  async function save(): Promise<void> {
    if (!isHttpUrl(baseUrl.trim())) {
      setError('기본 주소는 http:// 또는 https://로 시작해야 합니다.');
      return;
    }
    setError('');
    const next: ProviderConfig = provider ?? {
      id: 'ollama',
      kind: 'ollama',
      displayName: 'Ollama',
      enabled: true,
    };
    await upsertProvider({ ...next, enabled: true, baseUrl: baseUrl.trim() });
  }

  return (
    <div>
      <PaneTitle
        title="Ollama 로컬"
        action={
          <RefreshButton
            label="모델 새로고침"
            onClick={() => {
              setError('');
              void refreshModels('ollama').catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : '모델을 새로고침하지 못했습니다.');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <label className="mb-1 block" style={{ color: 'var(--bs-secondary)' }} htmlFor="ollama-url">
        기본 주소
      </label>
      <div className="mb-4 flex gap-2">
        <input id="ollama-url" className={fieldClass} style={fieldStyle} value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
        <button type="button" className="shrink-0 rounded-full px-3" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save().catch((reason: unknown) => setError(errorText(reason, 'Ollama 설정을 저장하지 못했습니다.')))}>
          저장
        </button>
      </div>
      <ul className="flex flex-col gap-1">
        {models.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>표시할 모델이 없습니다.</li> : null}
        {models.map((model) => (
          <li key={model.modelId} className="rounded-lg px-2 py-1.5" style={{ background: 'var(--bs-well)' }}>
            {model.displayName}
          </li>
        ))}
      </ul>
    </div>
  );
}

const WIRE_PROTOCOLS: Array<{ id: WireProtocol; label: string }> = [
  { id: 'chatCompletions', label: '채팅 완성' },
  { id: 'responses', label: '응답 API' },
];

type CustomDraft = {
  id: string;
  name: string;
  baseUrl: string;
  secret: string;
  enabled: boolean;
  wireProtocol: WireProtocol;
};

const EMPTY_CUSTOM: CustomDraft = {
  id: '',
  name: '',
  baseUrl: '',
  secret: '',
  enabled: true,
  wireProtocol: 'chatCompletions',
};

function wireProtocolLabel(protocol: WireProtocol | undefined): string {
  return WIRE_PROTOCOLS.find((option) => option.id === protocol)?.label ?? '채팅 완성';
}

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.length > 0 ? reason.message : fallback;
}

function commitCustomDraft(event: { key: string; keyCode?: number; nativeEvent?: { isComposing?: boolean }; preventDefault: () => void }, commit: () => void): void {
  if (event.key !== 'Enter' || isImeConfirm(event)) return;
  event.preventDefault();
  commit();
}

function CustomPane() {
  const allProviders = useSettingsStore(settingsProviderList);
  const providers = useMemo(() => customProviderList(allProviders), [allProviders]);
  const summaries = useSettingsStore((state) => state.config.providerSummaries);
  const upsertProvider = useSettingsStore((state) => state.upsertProvider);
  const saveCustomProvider = useSettingsStore((state) => state.saveCustomProvider);
  const deleteProvider = useSettingsStore((state) => state.deleteProvider);
  const clearProviderCredential = useSettingsStore((state) => state.clearProviderCredential);
  const [draft, setDraft] = useState<CustomDraft>(EMPTY_CUSTOM);
  const [error, setError] = useState('');

  async function save(): Promise<void> {
    const name = draft.name.trim();
    const baseUrl = draft.baseUrl.trim();
    if (!name || !isHttpUrl(baseUrl)) {
      setError('이름과 http(s) 기본 주소를 입력해 주세요.');
      return;
    }
    setError('');
    const id = draft.id || newId('custom');
    try {
      await saveCustomProvider(
        {
          id,
          kind: 'custom',
          displayName: name,
          enabled: draft.enabled,
          baseUrl,
          wireProtocol: draft.wireProtocol,
        },
        draft.secret,
      );
      setDraft(EMPTY_CUSTOM);
    } catch (reason: unknown) {
      setDraft((current) => ({ ...current, id }));
      setError(errorText(reason, '공급자를 저장하지 못했습니다.'));
    }
  }

  return (
    <div>
      <PaneTitle title="커스텀 모델" />
      <p className="mb-3" style={{ color: 'var(--bs-muted)' }}>
        OpenAI 호환 커스텀 엔드포인트(Base URL + API 키)를 직접 등록해 사용할 수 있습니다.
      </p>
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input aria-label="공급자 이름" className={fieldClass} style={fieldStyle} placeholder="표시 이름" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        <input aria-label="기본 주소" className={fieldClass} style={fieldStyle} placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        {draft.id && draft.baseUrl.trim() && draft.baseUrl.trim() !== (providers.find((item) => item.id === draft.id)?.baseUrl ?? '') ? (
          <p role="note" style={{ color: '#D97706', fontSize: 12 }}>기본 주소를 변경하면 저장된 API 키가 초기화됩니다. 저장 후 키를 다시 입력해 주세요.</p>
        ) : null}
        <input aria-label="API 키" type="password" autoComplete="off" className={fieldClass} style={fieldStyle} placeholder="API 키" value={draft.secret} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        <div role="radiogroup" aria-label="통신 규약" className="flex gap-1">
          {WIRE_PROTOCOLS.map((option) => {
            const selected = draft.wireProtocol === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className="rounded-full px-3 py-1"
                style={{ background: selected ? 'var(--bs-cta)' : 'var(--bs-well)', color: selected ? 'var(--bs-cta-text)' : 'var(--bs-secondary)' }}
                onClick={() => setDraft({ ...draft, wireProtocol: option.id })}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <div className="flex gap-2">
          <button type="button" className="inline-flex items-center gap-1 rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save().catch((reason: unknown) => setError(errorText(reason, '공급자를 저장하지 못했습니다.')))}>
            <Plus {...icon} />
            {draft.id ? '공급자 저장' : '공급자 추가'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft(EMPTY_CUSTOM)}>
              취소
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {providers.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>커스텀 공급자가 없습니다.</li> : null}
        {providers.map((provider) => {
          const configured = summaries.find((item) => item.id === provider.id)?.hasCredential ?? false;
          return (
            <li key={provider.id} className="rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-border)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-medium">
                    {provider.displayName}
                    {configured ? <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', fontSize: 11 }}>설정됨</span> : null}
                  </p>
                  <p className="truncate" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{provider.baseUrl}</p>
                  <p style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>{wireProtocolLabel(provider.wireProtocol)}</p>
                </div>
                <span className="flex gap-1">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={provider.enabled}
                    className="rounded-full px-2 py-1"
                    style={{ background: provider.enabled ? 'var(--bs-cta)' : 'var(--bs-well)', color: provider.enabled ? 'var(--bs-cta-text)' : 'var(--bs-secondary)' }}
                    onClick={() => void upsertProvider({ ...provider, enabled: !provider.enabled }).catch((reason: unknown) => setError(errorText(reason, '공급자를 업데이트하지 못했습니다.')))}
                  >
                    {provider.enabled ? '사용' : '끄기'}
                  </button>
                  <button
                    type="button"
                    className="rounded-lg px-2 py-1"
                    style={{ background: 'var(--bs-well)' }}
                    onClick={() => setDraft({ id: provider.id, name: provider.displayName, baseUrl: provider.baseUrl ?? '', secret: '', enabled: provider.enabled, wireProtocol: provider.wireProtocol ?? 'chatCompletions' })}
                  >
                    편집
                  </button>
                  <button type="button" aria-label={`${provider.displayName} 삭제`} className="inline-flex h-7 w-7 items-center justify-center" onClick={() => void deleteProvider(provider.id).catch((reason: unknown) => setError(errorText(reason, '공급자를 삭제하지 못했습니다.')))}>
                    <Trash2 {...icon} />
                  </button>
                  <button type="button" className="rounded-lg px-2 py-1" style={{ color: 'var(--bs-secondary)' }} onClick={() => void clearProviderCredential(provider.id).catch((reason: unknown) => setError(errorText(reason, '키를 지우지 못했습니다.')))}>
                    키 지우기
                  </button>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type ServerDraft = {
  id: string;
  name: string;
  transport: McpTransport;
  command: string;
  args: string;
  url: string;
  enabled: boolean;
  envSecret: string;
  headerSecret: string;
};

const EMPTY_SERVER: ServerDraft = {
  id: '',
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  url: '',
  enabled: true,
  envSecret: '',
  headerSecret: '',
};

function normalizeSecretMap(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('비밀값 목록은 JSON 객체여야 합니다.');
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (!key.trim()) throw new Error('비밀값 목록에 빈 키가 있습니다.');
      if (typeof value !== 'string') throw new Error(`비밀값 "${key}"은(는) 문자열이어야 합니다.`);
    }
    return JSON.stringify(Object.fromEntries(entries));
  }
  const result: Record<string, string> = {};
  trimmed.split('\n').forEach((line, index) => {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) return;
    const split = entry.indexOf('=');
    if (split <= 0) {
      throw new Error(`${index + 1}번째 줄: KEY=value 형식이어야 합니다.`);
    }
    const key = entry.slice(0, split).trim();
    if (!key) throw new Error(`${index + 1}번째 줄: 키가 비어 있습니다.`);
    result[key] = entry.slice(split + 1).trim();
  });
  return JSON.stringify(result);
}

function SecretMapField({ label, value, placeholder, onChange }: { label: string; value: string; placeholder: string; onChange: (next: string) => void }) {
  const [visible, setVisible] = useState(false);
  return (
    <div>
      <textarea
        aria-label={label}
        autoComplete="off"
        className={`${fieldClass} min-h-16 resize-y`}
        style={visible ? fieldStyle : ({ ...fieldStyle, WebkitTextSecurity: 'disc' }) as typeof fieldStyle}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="mt-1 rounded-full px-2 py-0.5"
        style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)', fontSize: 12 }}
        aria-pressed={visible}
        aria-label={visible ? `${label} 숨기기` : `${label} 보기`}
        onClick={() => setVisible((next) => !next)}
      >
        {visible ? '숨기기' : '보기'}
      </button>
    </div>
  );
}

function ConnectorsPane() {
  const servers = useSettingsStore((state) => state.config.mcpServers);
  const upsertMcpServer = useSettingsStore((state) => state.upsertMcpServer);
  const deleteMcpServer = useSettingsStore((state) => state.deleteMcpServer);
  const [draft, setDraft] = useState<ServerDraft>(EMPTY_SERVER);
  const [error, setError] = useState('');

  async function save(): Promise<void> {
    const name = draft.name.trim();
    if (!name) {
      setError('이름을 입력해 주세요.');
      return;
    }
    if (draft.transport === 'stdio' && !draft.command.trim()) {
      setError('stdio 연결에는 명령이 필요합니다.');
      return;
    }
    if (draft.transport !== 'stdio' && !isHttpUrl(draft.url.trim())) {
      setError('HTTP/SSE 연결에는 http(s) 주소가 필요합니다.');
      return;
    }
    setError('');
    const id = draft.id || newId('mcp');
    const server: McpServerConfig = {
      id,
      name,
      transport: draft.transport,
      enabled: draft.enabled,
      args: draft.args.trim() ? draft.args.trim().split(/\s+/) : [],
      ...(draft.transport === 'stdio' ? { command: draft.command.trim() } : { url: draft.url.trim() }),
    };
    let envSecret = '';
    let headerSecret = '';
    try {
      envSecret = normalizeSecretMap(draft.envSecret);
      headerSecret = normalizeSecretMap(draft.headerSecret);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '비밀값 목록이 올바르지 않습니다.');
      return;
    }
    await upsertMcpServer(server);
    if (envSecret) await api.mcpSetSecret(id, 'env', envSecret);
    if (headerSecret) await api.mcpSetSecret(id, 'headers', headerSecret);
    setDraft(EMPTY_SERVER);
  }

  return (
    <div>
      <PaneTitle title="외부 연동 (MCP)" />
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input aria-label="연결 이름" className={fieldClass} style={fieldStyle} placeholder="이름" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        <select aria-label="전송 방식" className={fieldClass} style={fieldStyle} value={draft.transport} onChange={(event) => setDraft({ ...draft, transport: event.target.value as McpTransport })}>
          <option value="stdio">stdio</option>
          <option value="http">http</option>
          <option value="sse">sse</option>
        </select>
        {draft.transport === 'stdio' ? (
          <>
            <input aria-label="명령" className={fieldClass} style={fieldStyle} placeholder="명령" value={draft.command} onChange={(event) => setDraft({ ...draft, command: event.target.value })} />
            <input aria-label="인수" className={fieldClass} style={fieldStyle} placeholder="인수" value={draft.args} onChange={(event) => setDraft({ ...draft, args: event.target.value })} />
          </>
        ) : (
          <input aria-label="서버 주소" className={fieldClass} style={fieldStyle} placeholder="https://example.com/mcp" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
        )}
        <SecretMapField
          label="환경 변수 비밀값"
          placeholder={'KEY=value\nANOTHER_KEY=value'}
          value={draft.envSecret}
          onChange={(value) => setDraft({ ...draft, envSecret: value })}
        />
        <SecretMapField
          label="헤더 비밀값"
          placeholder={'Authorization=Bearer ...\nX-Api-Key=value'}
          value={draft.headerSecret}
          onChange={(value) => setDraft({ ...draft, headerSecret: value })}
        />
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
          사용
        </label>
        <div className="flex gap-2">
          <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '연결을 저장하지 못했습니다.'))}>
            {draft.id ? '연결 저장' : '연결 추가'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft(EMPTY_SERVER)}>
              취소
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {servers.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>외부 연동이 없습니다.</li> : null}
        {servers.map((server) => (
          <li key={server.id} className="flex items-center justify-between gap-2 rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-border)' }}>
            <div className="min-w-0">
              <p className="truncate font-medium">{server.name}</p>
              <p className="truncate" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                {server.transport}
                {server.command ? ` · ${server.command}` : ''}
                {server.url ? ` · ${server.url}` : ''}
              </p>
            </div>
            <span className="flex shrink-0 gap-1">
              <button
                type="button"
                role="switch"
                aria-checked={server.enabled}
                className="rounded-full px-2 py-1"
                style={{ background: server.enabled ? 'var(--bs-cta)' : 'var(--bs-well)', color: server.enabled ? 'var(--bs-cta-text)' : 'var(--bs-secondary)' }}
                onClick={() => void upsertMcpServer({ ...server, enabled: !server.enabled }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '연결을 업데이트하지 못했습니다.'))}
              >
                {server.enabled ? '사용' : '끄기'}
              </button>
              <button
                type="button"
                className="rounded-lg px-2 py-1"
                style={{ background: 'var(--bs-well)' }}
                onClick={() =>
                  setDraft({
                    id: server.id,
                    name: server.name,
                    transport: server.transport,
                    command: server.command ?? '',
                    args: server.args.join(' '),
                    url: server.url ?? '',
                    enabled: server.enabled,
                    envSecret: '',
                    headerSecret: '',
                  })
                }
              >
                편집
              </button>
              <button type="button" aria-label={`${server.name} 삭제`} className="inline-flex h-7 w-7 items-center justify-center" onClick={() => void deleteMcpServer(server.id).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '연결을 삭제하지 못했습니다.'))}>
                <Trash2 {...icon} />
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ModelSelect({
  label,
  value,
  current,
  groups,
  onChange,
}: {
  label: string;
  value: string;
  current: ModelConfig | undefined;
  groups: ModelGroup[];
  onChange: (model: ModelConfig | undefined) => void;
}) {
  // A saved custom/ollama default may be absent from the static catalog
  // (e.g. right after restart): always list it so the select never snaps
  // back to "Select a model".
  const known = value === '' || groups.some((group) => group.models.some((model) => encodeModel(model) === value));
  const missing = !known && current ? current : undefined;
  return (
    <label className="mb-3 block">
      <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
        {label}
      </span>
      <select
        aria-label={label}
        className={fieldClass}
        style={fieldStyle}
        value={value}
        onChange={(event) => {
          const key = event.target.value;
          if (key === '') {
            onChange(undefined);
            return;
          }
          if (missing && key === encodeModel(missing)) {
            onChange(missing);
            return;
          }
          const next = modelFromKey(groups, key);
          if (next) onChange(next);
        }}
      >
        <option value="">모델 선택</option>
        {missing ? <option value={encodeModel(missing)}>{missing.displayName}</option> : null}
        {groups.map((group) => (
          <optgroup key={group.id} label={group.label}>
            {group.models.map((model) => (
              <option key={`${model.providerId}:${model.modelId}`} value={encodeModel(model)}>
                {model.displayName}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

function ModelsPane() {
  const config = useSettingsStore((state) => state.config);
  const groups = useSettingsStore((state) => state.modelGroups);
  const updateConfig = useSettingsStore((state) => state.updateConfig);
  const refreshModels = useSettingsStore((state) => state.refreshModels);
  const [error, setError] = useState('');

  async function assign(patch: Partial<Pick<AppConfig, 'defaultChatModel' | 'defaultTitleModel' | 'defaultOrchestratorModel'>>): Promise<void> {
    await updateConfig((latest) => ({ ...latest, ...patch }));
  }

  return (
    <div>
      <PaneTitle
        title="모델 관리"
        action={
          <RefreshButton
            label="전체 새로고침"
            onClick={() => {
              setError('');
              void refreshModels().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : '모델을 새로고침하지 못했습니다.');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <ModelSelect label="기본 채팅 모델" value={encodeModel(config.defaultChatModel)} current={config.defaultChatModel} groups={groups} onChange={(model) => void assign({ defaultChatModel: model }).catch((reason: unknown) => setError(errorText(reason, '기본 모델을 저장하지 못했습니다.')))} />
      <ModelSelect label="기본 제목 모델" value={encodeModel(config.defaultTitleModel)} current={config.defaultTitleModel} groups={groups} onChange={(model) => void assign({ defaultTitleModel: model }).catch((reason: unknown) => setError(errorText(reason, '기본 모델을 저장하지 못했습니다.')))} />
      <ModelSelect label="기본 오케스트레이터 모델" value={encodeModel(config.defaultOrchestratorModel)} current={config.defaultOrchestratorModel} groups={groups} onChange={(model) => void assign({ defaultOrchestratorModel: model }).catch((reason: unknown) => setError(errorText(reason, '기본 모델을 저장하지 못했습니다.')))} />
    </div>
  );
}

const CODE_KEY_NAMES: Record<string, string> = {
  Slash: '/',
  Backslash: '\\',
  Period: '.',
  Comma: ',',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  BracketLeft: '[',
  BracketRight: ']',
};

export function codeToKeyName(code: string, fallbackKey: string): string {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  const numpadDigit = /^Numpad([0-9])$/.exec(code);
  if (numpadDigit) return numpadDigit[1];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  const mapped = CODE_KEY_NAMES[code];
  if (mapped) return mapped;
  return fallbackKey.length === 1 ? fallbackKey.toUpperCase() : fallbackKey;
}

export type ShortcutRecordOutcome =
  | { kind: 'recorded'; value: string }
  | { kind: 'ignored' }
  | { kind: 'cancelled' }
  | { kind: 'tab-exit' }
  | { kind: 'needs-modifier' };

export interface ShortcutRecordInput {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  composing: boolean;
}

export function recordShortcutStep(input: ShortcutRecordInput): ShortcutRecordOutcome {
  if (input.composing) return { kind: 'ignored' };
  if (input.key === 'Escape') return { kind: 'cancelled' };
  if (input.code === 'Tab' || input.key === 'Tab') return { kind: 'tab-exit' };
  if (['Control', 'Meta', 'Alt', 'Shift', 'CapsLock'].includes(input.key)) return { kind: 'ignored' };
  if (!input.metaKey && !input.ctrlKey && !input.altKey) return { kind: 'needs-modifier' };
  const parts: string[] = [];
  if (input.metaKey) parts.push('CommandOrControl');
  else if (input.ctrlKey) parts.push('Control');
  if (input.altKey) parts.push('Alt');
  if (input.shiftKey) parts.push('Shift');
  parts.push(codeToKeyName(input.code, input.key));
  return { kind: 'recorded', value: parts.join('+') };
}

function ShortcutsPane() {
  const shortcut = useSettingsStore((state) => state.config.globalShortcut);
  const updateConfig = useSettingsStore((state) => state.updateConfig);
  const [value, setValue] = useState(shortcut);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const enabled = shortcut.trim().length > 0;

  useEffect(() => {
    setValue(shortcut);
  }, [shortcut]);

  async function apply(next: string): Promise<void> {
    setError('');
    const previous = useSettingsStore.getState().config.globalShortcut;
    if (previous === next) {
      setValue(next);
      return;
    }
    setSaving(true);
    try {
      await updateConfig((current) => ({ ...current, globalShortcut: next }));
      setValue(next);
    } catch (reason) {
      setValue(previous);
      setError(reason instanceof Error ? reason.message : '전역 단축키를 업데이트하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  }

  function disable(): void {
    const current = useSettingsStore.getState().config.globalShortcut.trim();
    if (current) {
      try {
        localStorage.setItem('branchspace.shortcutBackup', current);
      } catch {
        // Best effort only; the shortcut can still be re-recorded.
      }
    }
    void apply('');
  }

  function enable(): void {
    let restore = 'Alt+/';
    try {
      restore = localStorage.getItem('branchspace.shortcutBackup') || restore;
    } catch {
      // Use the default when storage is unavailable.
    }
    void apply(restore);
  }

  function record(event: ReactKeyboardEvent<HTMLInputElement>): void {
    const outcome = recordShortcutStep({
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      composing: isImeConfirm(event),
    });
    if (outcome.kind === 'ignored' || outcome.kind === 'tab-exit') return;
    if (outcome.kind === 'cancelled') {
      event.preventDefault();
      event.stopPropagation();
      setValue(shortcut);
      return;
    }
    if (outcome.kind === 'needs-modifier') {
      setError('단축키에 Command, Control, Option 중 하나를 함께 눌러 주세요. 단일 키는 사용할 수 없습니다.');
      return;
    }
    event.preventDefault();
    setError('');
    setValue(outcome.value);
  }

  function cancelRecording(): void {
    setValue(shortcut);
  }

  function commit(): void {
    const next = value.trim();
    if (!next) {
      setError('단축키를 녹화하거나 전역 단축키를 꺼 주세요.');
      setValue(shortcut);
      return;
    }
    void apply(next);
  }

  return (
    <div>
      <PaneTitle title="단축키" />
      <table className="mb-4 w-full text-left">
        <tbody>
          {SHORTCUTS.map((row) => (
            <tr key={row.keys} style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <td className="py-2 pr-3" style={{ color: 'var(--bs-secondary)' }}>
                {row.keys}
              </td>
              <td className="py-2">{row.action}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorLine message={error} />
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        className="mb-3 flex w-full items-center justify-between rounded-xl px-3 py-2 text-left"
        style={{ border: '1px solid var(--bs-border)' }}
        onClick={() => (enabled ? disable() : enable())}
      >
        <span>전역 단축키</span>
        <span style={{ color: 'var(--bs-muted)' }}>{enabled ? '켜짐' : '꺼짐'}</span>
      </button>
      <label className="block" htmlFor="global-shortcut">
        <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
          단축키 녹화
        </span>
        <p className="mb-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>Enter로 저장, Esc로 취소</p>
        <input
          id="global-shortcut"
          aria-label="전역 단축키"
          className={fieldClass}
          style={fieldStyle}
          placeholder="키를 눌러 주세요…"
          value={value}
          readOnly
          disabled={saving}
          onKeyDown={(event) => {
            if (isImeConfirm(event)) return;
            if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
              event.preventDefault();
              commit();
              return;
            }
            record(event);
          }}
          onBlur={cancelRecording}
        />
      </label>
    </div>
  );
}

function PathRow({ label, value }: { label: string; value: string | undefined }) {
  return (
    <div>
      <dt style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{label}</dt>
      <dd className="bs-mono truncate">{value ?? '...'}</dd>
    </div>
  );
}

const THEME_LABELS: Record<ThemeMode, string> = {
  system: '시스템',
  light: '라이트',
  dark: '다크',
};

const GESTURE_LABELS: Record<GesturePreset, string> = {
  trackpad: '트랙패드',
  mouse: '마우스',
};

function SystemPane() {
  const config = useSettingsStore((state) => state.config);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const updateConfig = useSettingsStore((state) => state.updateConfig);
  const [pinch, setPinch] = useState(config.navigation.pinchZoomSensitivity);
  const [paths, setPaths] = useState<AppPaths | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setPinch(config.navigation.pinchZoomSensitivity);
  }, [config.navigation.pinchZoomSensitivity]);

  useEffect(() => {
    let alive = true;
    void api.getAppPaths().then((next) => {
      if (alive) setPaths(next);
    }).catch((reason: unknown) => {
      if (alive) setError(reason instanceof Error ? reason.message : '저장소 경로를 읽지 못했습니다.');
    });
    return () => {
      alive = false;
    };
  }, []);

  function patch(recipe: (current: AppConfig) => AppConfig): void {
    void updateConfig(recipe).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '설정을 업데이트하지 못했습니다.'));
  }

  function commitPinch(value: number): void {
    setPinch(value);
    patch((current) => ({ ...current, navigation: { ...current.navigation, pinchZoomSensitivity: value } }));
  }

  return (
    <div>
      <PaneTitle title="시스템 · 저장소" />
      <ErrorLine message={error} />
      <p className="mb-2" style={{ color: 'var(--bs-secondary)' }}>테마</p>
      <div className="mb-4 flex gap-1 rounded-full p-0.5" style={{ background: 'var(--bs-well)', width: 'fit-content' }} role="group" aria-label="테마">
        {(['system', 'light', 'dark'] as const satisfies readonly ThemeMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={config.theme === mode}
            className="whitespace-nowrap rounded-full px-3 py-1 capitalize"
            style={{ background: config.theme === mode ? 'var(--bs-card)' : 'transparent', color: config.theme === mode ? 'var(--bs-ink)' : 'var(--bs-muted)' }}
            onClick={() => void setTheme(mode).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '테마를 변경하지 못했습니다.'))}
          >
            {THEME_LABELS[mode]}
          </button>
        ))}
      </div>
      <p className="mb-2" style={{ color: 'var(--bs-secondary)' }}>캔버스 조작</p>
      <div className="mb-3 flex gap-1 rounded-full p-0.5" style={{ background: 'var(--bs-well)', width: 'fit-content' }} role="group" aria-label="캔버스 조작">
        {(['trackpad', 'mouse'] as const satisfies readonly GesturePreset[]).map((preset) => (
          <button
            key={preset}
            type="button"
            aria-pressed={config.navigation.gesturePreset === preset}
            className="whitespace-nowrap rounded-full px-3 py-1 capitalize"
            style={{
              background: config.navigation.gesturePreset === preset ? 'var(--bs-card)' : 'transparent',
              color: config.navigation.gesturePreset === preset ? 'var(--bs-ink)' : 'var(--bs-muted)',
            }}
            onClick={() => patch((current) => ({ ...current, navigation: { ...current.navigation, gesturePreset: preset } }))}
          >
            {GESTURE_LABELS[preset]}
          </button>
        ))}
      </div>
      <p className="mb-4 text-xs leading-5" style={{ color: 'var(--bs-muted)' }}>
        두 방식 모두 빈 캔버스에서 왼쪽 드래그, 캔버스 어디서나 가운데(휠) 버튼 드래그로 이동합니다. 트랙패드는 두 손가락 스크롤로 이동하고, 마우스는 휠로 확대·축소합니다.
      </p>
      <label className="mb-4 block" htmlFor="pinch-zoom">
        <span className="mb-1 flex justify-between" style={{ color: 'var(--bs-secondary)' }}>
          확대/축소 감도
          <span>{pinch}</span>
        </span>
        <input
          id="pinch-zoom"
          aria-label="확대/축소 감도"
          type="range"
          min={1}
          max={20}
          step={1}
          value={pinch}
          onChange={(event) => setPinch(Number(event.target.value))}
          onPointerUp={() => commitPinch(pinch)}
          onKeyUp={() => commitPinch(pinch)}
          onBlur={() => commitPinch(pinch)}
        />
      </label>
      <label className="mb-4 block" htmlFor="edge-style">
        <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>연결선 스타일</span>
        <select
          id="edge-style"
          aria-label="연결선 스타일"
          className={fieldClass}
          style={fieldStyle}
          value={config.edgeStyle}
          onChange={(event) => {
            const value = event.target.value;
            const match = EDGE_OPTIONS.find((option) => option.id === value);
            if (!match) return;
            patch((current) => ({ ...current, edgeStyle: match.id }));
          }}
        >
          {EDGE_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <p className="mb-2" style={{ color: 'var(--bs-secondary)' }}>저장소</p>
      <dl className="mb-4 flex flex-col gap-2">
        <PathRow label="데이터" value={paths?.dataDir} />
        <PathRow label="설정" value={paths?.configDir} />
        <PathRow label="작업 폴더" value={paths?.workspacesDir} />
      </dl>
      <div className="mb-4 flex flex-col gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={config.uiSounds}
          className="flex items-center justify-between rounded-xl px-3 py-2 text-left"
          style={{ border: '1px solid var(--bs-border)' }}
          onClick={() => patch((current) => ({ ...current, uiSounds: !current.uiSounds }))}
        >
          <span>UI 효과음</span>
          <span style={{ color: 'var(--bs-muted)' }}>{config.uiSounds ? '켜짐' : '꺼짐'}</span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={config.recordHistory}
          className="flex items-center justify-between rounded-xl px-3 py-2 text-left"
          style={{ border: '1px solid var(--bs-border)' }}
          onClick={() => patch((current) => ({ ...current, recordHistory: !current.recordHistory }))}
        >
          <span>변경 기록 저장</span>
          <span style={{ color: 'var(--bs-muted)' }}>{config.recordHistory ? '켜짐' : '꺼짐'}</span>
        </button>
      </div>
    </div>
  );
}

function ActivePane({ tab }: { tab: SettingsTab }) {
  switch (tab) {
    case 'personas':
      return <PersonasPane />;
    case 'skills':
      return <SkillsPane />;
    case 'subscription':
      return <SubscriptionPane />;
    case 'apiProviders':
      return <ApiProvidersPane />;
    case 'ollama':
      return <OllamaPane />;
    case 'custom':
      return <CustomPane />;
    case 'connectors':
      return <ConnectorsPane />;
    case 'models':
      return <ModelsPane />;
    case 'shortcuts':
      return <ShortcutsPane />;
    case 'system':
      return <SystemPane />;
    case 'syncShare':
      return <SyncSharePane />;
    default: {
      const exhaustive: never = tab;
      return exhaustive;
    }
  }
}

export function SettingsModal() {
  const open = useBoardStore((state) => state.settingsOpen);
  const tab = useBoardStore((state) => state.activeSettingsTab);
  const setSettingsOpen = useBoardStore((state) => state.setSettingsOpen);
  const setActiveSettingsTab = useBoardStore((state) => state.setActiveSettingsTab);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      setSettingsOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setSettingsOpen]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.28)' }}
      onMouseDown={() => setSettingsOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="설정"
        className="flex overflow-hidden"
        style={{
          width: 920,
          maxWidth: 'calc(100vw - 32px)',
          height: 640,
          maxHeight: 'calc(100vh - 48px)',
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 16,
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <nav className="flex w-56 shrink-0 flex-col gap-0.5 overflow-auto p-2" style={{ background: 'var(--bs-well)' }} aria-label="설정 항목">
          {SETTINGS_TABS.map((item) => {
            const meta = TAB_META[item];
            const ItemIcon = meta.icon;
            const selected = item === tab;
            return (
              <button
                key={item}
                type="button"
                aria-current={selected ? 'page' : undefined}
                className="flex items-center gap-2 whitespace-nowrap rounded-xl px-2.5 py-2 text-left"
                style={{ background: selected ? 'var(--bs-card)' : 'transparent', color: selected ? 'var(--bs-ink)' : 'var(--bs-secondary)' }}
                onClick={() => setActiveSettingsTab(item)}
              >
                <ItemIcon {...icon} />
                {meta.label}
              </button>
            );
          })}
        </nav>
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex justify-end px-3 pt-3">
            <button type="button" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" aria-label="설정 닫기" onClick={() => setSettingsOpen(false)}>
              <X {...icon} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
            <ActivePane tab={tab} />
          </div>
        </section>
      </div>
    </div>
  );
}
