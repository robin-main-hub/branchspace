import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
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
import { api, type CatalogModel, type ModelGroup } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { SyncSharePane } from './SyncSharePane';
import { SETTINGS_TABS, type SettingsTab, useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';

const icon = { strokeWidth: 1.75, size: 15 } as const;

const TAB_META: Record<SettingsTab, { label: string; icon: typeof UserRound }> = {
  personas: { label: 'Personas', icon: UserRound },
  skills: { label: 'Skills', icon: Sparkles },
  subscription: { label: 'Subscription', icon: Bot },
  apiProviders: { label: 'API providers', icon: KeyRound },
  ollama: { label: 'Ollama', icon: Box },
  custom: { label: 'Custom', icon: Server },
  connectors: { label: 'Connectors', icon: Cable },
  models: { label: 'Models', icon: Cpu },
  shortcuts: { label: 'Shortcuts', icon: Keyboard },
  system: { label: 'System', icon: SlidersHorizontal },
  syncShare: { label: 'Sync & Share', icon: Cloud },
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
  { id: 'default', label: 'Curve' },
  { id: 'straight', label: 'Straight' },
  { id: 'step', label: 'Step' },
  { id: 'smoothstep', label: 'Smooth step' },
  { id: 'simplebezier', label: 'Simple curve' },
];

const SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: 'Cmd/Ctrl K', action: 'Search the board' },
  { keys: 'Cmd/Ctrl Z', action: 'Undo' },
  { keys: 'Cmd/Ctrl Shift Z', action: 'Redo' },
  { keys: 'Cmd/Ctrl D', action: 'Duplicate selection' },
  { keys: 'Backspace / Delete', action: 'Delete selection' },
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
      setError('Name and prompt are required.');
      return;
    }
    setError('');
    const persona: PersonaPrompt = { id: draft.id || newId('persona'), name, prompt };
    await upsertPersona(persona);
    setDraft({ id: '', name: '', prompt: '' });
  }

  return (
    <div>
      <PaneTitle title="Personas" />
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input
          aria-label="Persona name"
          className={fieldClass}
          style={fieldStyle}
          placeholder="Name"
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
        <textarea
          aria-label="Persona prompt"
          className={`${fieldClass} min-h-24 resize-y`}
          style={fieldStyle}
          placeholder="Prompt"
          value={draft.prompt}
          onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
        />
        <div className="flex gap-2">
          <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save()}>
            {draft.id ? 'Save persona' : 'Add persona'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft({ id: '', name: '', prompt: '' })}>
              Cancel
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {personas.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>No personas yet.</li> : null}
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
                  Edit
                </button>
                <button type="button" aria-label={`Delete ${persona.name}`} className="inline-flex h-7 w-7 items-center justify-center rounded-lg" onClick={() => void deletePersona(persona.id)}>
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
        title="Skills"
        action={
          <RefreshButton
            label="Refresh"
            onClick={() => {
              setError('');
              void refreshSkills().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : 'Could not refresh skills');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <ul className="flex flex-col gap-2">
        {skills.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>No local skills found.</li> : null}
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
  const agents = useSettingsStore((state) => state.config.cliAgents);
  const refreshCliAgents = useSettingsStore((state) => state.refreshCliAgents);
  const refreshModels = useSettingsStore((state) => state.refreshModels);
  const [error, setError] = useState('');
  return (
    <div>
      <PaneTitle
        title="Subscription"
        action={
          <span className="flex gap-1">
          <RefreshButton label="Refresh Models" onClick={() => {
            setError('');
            void refreshModels().catch((reason: unknown) => {
              setError(errorText(reason, 'Could not refresh models'));
            });
          }} />
          <RefreshButton
            label="Refresh"
            onClick={() => {
              setError('');
              void refreshCliAgents().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : 'Could not detect CLIs');
              });
            }}
          />
          </span>
        }
      />
      <ErrorLine message={error} />
      <ul className="flex flex-col gap-2">
        {agents.map((agent) => (
          <li key={agent.agent} className="flex items-center justify-between rounded-xl px-3 py-3" style={{ border: '1px solid var(--bs-border)' }}>
            <div>
              <p className="font-medium">{agentLabel(agent.agent)}</p>
              <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{agent.version ?? 'Version unknown'}</p>
            </div>
            <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: agent.installed ? 'var(--bs-ink)' : 'var(--bs-muted)', fontSize: 12 }}>
              {agent.installed ? 'Detected' : 'Not found'}
            </span>
          </li>
        ))}
      </ul>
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
              Configured
            </span>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={`${spec.label} enabled`}
          className="rounded-full px-2.5 py-1"
          style={{ background: enabled ? 'var(--bs-cta)' : 'var(--bs-well)', color: enabled ? 'var(--bs-cta-text)' : 'var(--bs-secondary)' }}
          onClick={() => void toggle()}
        >
          {enabled ? 'On' : 'Off'}
        </button>
      </div>
      <div className="mt-2 flex gap-2">
        <input
          type="password"
          autoComplete="off"
          aria-label={`${spec.label} API key`}
          className={fieldClass}
          style={fieldStyle}
          placeholder={configured ? 'Replace keychain key' : 'API key'}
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
              .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not save key'));
          }}
        >
          Save
        </button>
        <button
          type="button"
          className="shrink-0 rounded-full px-3"
          style={{ background: 'var(--bs-well)' }}
          onClick={() => {
            setError('');
            void clearProviderCredential(spec.id)
              .then(() => setSecret(''))
              .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not clear key'));
          }}
        >
          Clear
        </button>
      </div>
      <ErrorLine message={error} />
    </li>
  );
}

function ApiProvidersPane() {
  return (
    <div>
      <PaneTitle title="API providers" />
      <p className="mb-3" style={{ color: 'var(--bs-muted)' }}>
        Keys are stored in the system keychain.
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
      setError('Base URL must start with http:// or https://');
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
        title="Ollama"
        action={
          <RefreshButton
            label="Refresh models"
            onClick={() => {
              setError('');
              void refreshModels('ollama').catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : 'Could not refresh models');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <label className="mb-1 block" style={{ color: 'var(--bs-secondary)' }} htmlFor="ollama-url">
        Base URL
      </label>
      <div className="mb-4 flex gap-2">
        <input id="ollama-url" className={fieldClass} style={fieldStyle} value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
        <button type="button" className="shrink-0 rounded-full px-3" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save()}>
          Save
        </button>
      </div>
      <ul className="flex flex-col gap-1">
        {models.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>No models listed.</li> : null}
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
  { id: 'chatCompletions', label: 'Chat Completions' },
  { id: 'responses', label: 'Responses API' },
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
  return WIRE_PROTOCOLS.find((option) => option.id === protocol)?.label ?? 'Chat Completions';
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
      setError('Name and an http(s) base URL are required.');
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
      setError(errorText(reason, 'Could not refresh models'));
    }
  }

  return (
    <div>
      <PaneTitle title="Custom providers" />
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input aria-label="Provider name" className={fieldClass} style={fieldStyle} placeholder="Display name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        <input aria-label="Base URL" className={fieldClass} style={fieldStyle} placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        <input aria-label="API key" type="password" autoComplete="off" className={fieldClass} style={fieldStyle} placeholder="API key" value={draft.secret} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} onKeyDown={(event) => commitCustomDraft(event, () => void save())} />
        <div role="radiogroup" aria-label="Wire protocol" className="flex gap-1">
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
          <button type="button" className="inline-flex items-center gap-1 rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save()}>
            <Plus {...icon} />
            {draft.id ? 'Save provider' : 'Add provider'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft(EMPTY_CUSTOM)}>
              Cancel
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {providers.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>No custom providers.</li> : null}
        {providers.map((provider) => {
          const configured = summaries.find((item) => item.id === provider.id)?.hasCredential ?? false;
          return (
            <li key={provider.id} className="rounded-xl px-3 py-2" style={{ border: '1px solid var(--bs-border)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-medium">
                    {provider.displayName}
                    {configured ? <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', fontSize: 11 }}>Configured</span> : null}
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
                    onClick={() => void upsertProvider({ ...provider, enabled: !provider.enabled })}
                  >
                    {provider.enabled ? 'On' : 'Off'}
                  </button>
                  <button
                    type="button"
                    className="rounded-lg px-2 py-1"
                    style={{ background: 'var(--bs-well)' }}
                    onClick={() => setDraft({ id: provider.id, name: provider.displayName, baseUrl: provider.baseUrl ?? '', secret: '', enabled: provider.enabled, wireProtocol: provider.wireProtocol ?? 'chatCompletions' })}
                  >
                    Edit
                  </button>
                  <button type="button" aria-label={`Delete ${provider.displayName}`} className="inline-flex h-7 w-7 items-center justify-center" onClick={() => void deleteProvider(provider.id)}>
                    <Trash2 {...icon} />
                  </button>
                  <button type="button" className="rounded-lg px-2 py-1" style={{ color: 'var(--bs-secondary)' }} onClick={() => void clearProviderCredential(provider.id)}>
                    Clear key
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
      throw new Error('Secret map must be a JSON object.');
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (!key.trim()) throw new Error('Secret map has an empty key.');
      if (typeof value !== 'string') throw new Error(`Secret "${key}" must be a string.`);
    }
    return JSON.stringify(Object.fromEntries(entries));
  }
  const result: Record<string, string> = {};
  trimmed.split('\n').forEach((line, index) => {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) return;
    const split = entry.indexOf('=');
    if (split <= 0) {
      throw new Error(`Line ${index + 1}: expected KEY=value.`);
    }
    const key = entry.slice(0, split).trim();
    if (!key) throw new Error(`Line ${index + 1}: key is empty.`);
    result[key] = entry.slice(split + 1).trim();
  });
  return JSON.stringify(result);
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
      setError('Name is required.');
      return;
    }
    if (draft.transport === 'stdio' && !draft.command.trim()) {
      setError('Stdio connectors need a command.');
      return;
    }
    if (draft.transport !== 'stdio' && !isHttpUrl(draft.url.trim())) {
      setError('HTTP and SSE connectors need an http(s) URL.');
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
      setError(reason instanceof Error ? reason.message : 'Invalid secret map.');
      return;
    }
    await upsertMcpServer(server);
    if (envSecret) await api.mcpSetSecret(id, 'env', envSecret);
    if (headerSecret) await api.mcpSetSecret(id, 'headers', headerSecret);
    setDraft(EMPTY_SERVER);
  }

  return (
    <div>
      <PaneTitle title="Connectors" />
      <ErrorLine message={error} />
      <div className="mb-4 flex flex-col gap-2">
        <input aria-label="Connector name" className={fieldClass} style={fieldStyle} placeholder="Name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        <select aria-label="Transport" className={fieldClass} style={fieldStyle} value={draft.transport} onChange={(event) => setDraft({ ...draft, transport: event.target.value as McpTransport })}>
          <option value="stdio">stdio</option>
          <option value="http">http</option>
          <option value="sse">sse</option>
        </select>
        {draft.transport === 'stdio' ? (
          <>
            <input aria-label="Command" className={fieldClass} style={fieldStyle} placeholder="Command" value={draft.command} onChange={(event) => setDraft({ ...draft, command: event.target.value })} />
            <input aria-label="Arguments" className={fieldClass} style={fieldStyle} placeholder="Arguments" value={draft.args} onChange={(event) => setDraft({ ...draft, args: event.target.value })} />
          </>
        ) : (
          <input aria-label="Server URL" className={fieldClass} style={fieldStyle} placeholder="https://example.com/mcp" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
        )}
        <textarea
          aria-label="Environment secrets"
          autoComplete="off"
          className={`${fieldClass} min-h-16 resize-y`}
          style={fieldStyle}
          placeholder={'KEY=value\nANOTHER_KEY=value'}
          value={draft.envSecret}
          onChange={(event) => setDraft({ ...draft, envSecret: event.target.value })}
        />
        <textarea
          aria-label="Header secrets"
          autoComplete="off"
          className={`${fieldClass} min-h-16 resize-y`}
          style={fieldStyle}
          placeholder={'Authorization=Bearer ...\nX-Api-Key=value'}
          value={draft.headerSecret}
          onChange={(event) => setDraft({ ...draft, headerSecret: event.target.value })}
        />
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
          Enabled
        </label>
        <div className="flex gap-2">
          <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void save()}>
            {draft.id ? 'Save connector' : 'Add connector'}
          </button>
          {draft.id ? (
            <button type="button" className="rounded-full px-3 py-1" style={{ background: 'var(--bs-well)' }} onClick={() => setDraft(EMPTY_SERVER)}>
              Cancel
            </button>
          ) : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {servers.length === 0 ? <li style={{ color: 'var(--bs-muted)' }}>No connectors.</li> : null}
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
                onClick={() => void upsertMcpServer({ ...server, enabled: !server.enabled })}
              >
                {server.enabled ? 'On' : 'Off'}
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
                Edit
              </button>
              <button type="button" aria-label={`Delete ${server.name}`} className="inline-flex h-7 w-7 items-center justify-center" onClick={() => void deleteMcpServer(server.id)}>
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
  groups,
  onChange,
}: {
  label: string;
  value: string;
  groups: ModelGroup[];
  onChange: (model: ModelConfig) => void;
}) {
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
          const next = modelFromKey(groups, event.target.value);
          if (next) onChange(next);
        }}
      >
        <option value="">Select a model</option>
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
    const latest = useSettingsStore.getState().config;
    await updateConfig({ ...latest, ...patch });
  }

  return (
    <div>
      <PaneTitle
        title="Models"
        action={
          <RefreshButton
            label="Refresh all"
            onClick={() => {
              setError('');
              void refreshModels().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : 'Could not refresh models');
              });
            }}
          />
        }
      />
      <ErrorLine message={error} />
      <ModelSelect label="Default Chat" value={encodeModel(config.defaultChatModel)} groups={groups} onChange={(model) => void assign({ defaultChatModel: model })} />
      <ModelSelect label="Default Title" value={encodeModel(config.defaultTitleModel)} groups={groups} onChange={(model) => void assign({ defaultTitleModel: model })} />
      <ModelSelect label="Default Orchestrator" value={encodeModel(config.defaultOrchestratorModel)} groups={groups} onChange={(model) => void assign({ defaultOrchestratorModel: model })} />
    </div>
  );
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
    const latest = useSettingsStore.getState().config;
    if (latest.globalShortcut === next) {
      setValue(next);
      return;
    }
    setSaving(true);
    try {
      await updateConfig({ ...latest, globalShortcut: next });
      setValue(next);
    } catch (reason) {
      setValue(latest.globalShortcut);
      setError(reason instanceof Error ? reason.message : 'Could not update the global shortcut.');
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
    if (event.key === 'Escape') {
      event.preventDefault();
      setValue(shortcut);
      return;
    }
    const bare = ['Control', 'Meta', 'Alt', 'Shift', 'CapsLock'];
    if (bare.includes(event.key)) return;
    const parts: string[] = [];
    if (event.metaKey) parts.push('CommandOrControl');
    else if (event.ctrlKey) parts.push('Control');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    const key = event.key === ' ' ? 'Space' : event.key;
    parts.push(key.length === 1 ? key.toUpperCase() : key);
    event.preventDefault();
    setValue(parts.join('+'));
  }

  function commit(): void {
    const next = value.trim();
    if (!next) {
      setError('Record a shortcut or turn the global shortcut off.');
      setValue(shortcut);
      return;
    }
    void apply(next);
  }

  return (
    <div>
      <PaneTitle title="Shortcuts" />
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
        <span>Global shortcut</span>
        <span style={{ color: 'var(--bs-muted)' }}>{enabled ? 'On' : 'Off'}</span>
      </button>
      <label className="block" htmlFor="global-shortcut">
        <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>
          Shortcut recorder
        </span>
        <input
          id="global-shortcut"
          aria-label="Global shortcut"
          className={fieldClass}
          style={fieldStyle}
          placeholder="Press keys..."
          value={value}
          readOnly
          disabled={saving}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
              event.preventDefault();
              commit();
              return;
            }
            record(event);
          }}
          onBlur={commit}
        />
      </label>
    </div>
  );
}

function SystemPane() {
  const config = useSettingsStore((state) => state.config);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const updateConfig = useSettingsStore((state) => state.updateConfig);
  const [pinch, setPinch] = useState(config.navigation.pinchZoomSensitivity);

  useEffect(() => {
    setPinch(config.navigation.pinchZoomSensitivity);
  }, [config.navigation.pinchZoomSensitivity]);

  function patch(recipe: (current: AppConfig) => AppConfig): void {
    const latest = useSettingsStore.getState().config;
    void updateConfig(recipe(latest));
  }

  function commitPinch(value: number): void {
    setPinch(value);
    patch((current) => ({ ...current, navigation: { ...current.navigation, pinchZoomSensitivity: value } }));
  }

  return (
    <div>
      <PaneTitle title="System" />
      <p className="mb-2" style={{ color: 'var(--bs-secondary)' }}>Theme</p>
      <div className="mb-4 flex gap-1 rounded-full p-0.5" style={{ background: 'var(--bs-well)', width: 'fit-content' }} role="group" aria-label="Theme">
        {(['system', 'light', 'dark'] as const satisfies readonly ThemeMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={config.theme === mode}
            className="rounded-full px-3 py-1 capitalize"
            style={{ background: config.theme === mode ? 'var(--bs-card)' : 'transparent', color: config.theme === mode ? 'var(--bs-ink)' : 'var(--bs-muted)' }}
            onClick={() => void setTheme(mode)}
          >
            {mode}
          </button>
        ))}
      </div>
      <p className="mb-2" style={{ color: 'var(--bs-secondary)' }}>Navigation</p>
      <div className="mb-3 flex gap-1 rounded-full p-0.5" style={{ background: 'var(--bs-well)', width: 'fit-content' }} role="group" aria-label="Navigation">
        {(['trackpad', 'mouse'] as const satisfies readonly GesturePreset[]).map((preset) => (
          <button
            key={preset}
            type="button"
            aria-pressed={config.navigation.gesturePreset === preset}
            className="rounded-full px-3 py-1 capitalize"
            style={{
              background: config.navigation.gesturePreset === preset ? 'var(--bs-card)' : 'transparent',
              color: config.navigation.gesturePreset === preset ? 'var(--bs-ink)' : 'var(--bs-muted)',
            }}
            onClick={() => patch((current) => ({ ...current, navigation: { ...current.navigation, gesturePreset: preset } }))}
          >
            {preset}
          </button>
        ))}
      </div>
      <label className="mb-4 block" htmlFor="pinch-zoom">
        <span className="mb-1 flex justify-between" style={{ color: 'var(--bs-secondary)' }}>
          Pinch zoom sensitivity
          <span>{pinch}</span>
        </span>
        <input
          id="pinch-zoom"
          aria-label="Pinch zoom sensitivity"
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
        <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>Edge style</span>
        <select
          id="edge-style"
          aria-label="Edge style"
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
      <div className="mb-4 flex flex-col gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={config.uiSounds}
          className="flex items-center justify-between rounded-xl px-3 py-2 text-left"
          style={{ border: '1px solid var(--bs-border)' }}
          onClick={() => patch((current) => ({ ...current, uiSounds: !current.uiSounds }))}
        >
          <span>UI sounds</span>
          <span style={{ color: 'var(--bs-muted)' }}>{config.uiSounds ? 'On' : 'Off'}</span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={config.recordHistory}
          className="flex items-center justify-between rounded-xl px-3 py-2 text-left"
          style={{ border: '1px solid var(--bs-border)' }}
          onClick={() => patch((current) => ({ ...current, recordHistory: !current.recordHistory }))}
        >
          <span>Record history</span>
          <span style={{ color: 'var(--bs-muted)' }}>{config.recordHistory ? 'On' : 'Off'}</span>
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
        aria-label="Settings"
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
        <nav className="flex w-56 shrink-0 flex-col gap-0.5 overflow-auto p-2" style={{ background: 'var(--bs-well)' }} aria-label="Settings sections">
          {SETTINGS_TABS.map((item) => {
            const meta = TAB_META[item];
            const ItemIcon = meta.icon;
            const selected = item === tab;
            return (
              <button
                key={item}
                type="button"
                aria-current={selected ? 'page' : undefined}
                className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left"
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
            <button type="button" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>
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
