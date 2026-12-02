import { create } from 'zustand';
import {
  api,
  defaultAppConfig,
  defaultModelGroups,
  type CatalogModel,
  type ModelGroup,
} from '../lib/api';
import type {
  AppConfig,
  CliAgentKind,
  CliAgentStatus,
  LocalSkillInfo,
  McpServerConfig,
  PersonaPrompt,
  ProviderConfig,
  ThemeMode,
} from '../lib/bindings';

export type UiSound = 'connect' | 'addNode' | 'deleteNode' | 'sendMessage';

type SettingsState = {
  config: AppConfig;
  modelGroups: ModelGroup[];
  loaded: boolean;
  load: () => Promise<void>;
  setTheme: (theme: ThemeMode) => Promise<void>;
  updateConfig: (config: AppConfig | ((current: AppConfig) => AppConfig)) => Promise<void>;
  upsertProvider: (provider: ProviderConfig) => Promise<void>;
  saveCustomProvider: (provider: ProviderConfig, secret: string) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  setProviderCredential: (providerId: string, secret: string) => Promise<void>;
  clearProviderCredential: (providerId: string) => Promise<void>;
  refreshModels: (providerId?: string) => Promise<void>;
  upsertPersona: (persona: PersonaPrompt) => Promise<void>;
  deletePersona: (personaId: string) => Promise<void>;
  upsertMcpServer: (server: McpServerConfig) => Promise<void>;
  deleteMcpServer: (serverId: string) => Promise<void>;
  refreshSkills: () => Promise<LocalSkillInfo[]>;
  refreshCliAgents: () => Promise<CliAgentStatus[]>;
  loginCliAgent: (agent: CliAgentKind) => Promise<CliAgentStatus[]>;
  playUiSound: (kind: UiSound) => void;
};

let audio: AudioContext | null = null;
let systemMedia: MediaQueryList | null = null;

export function resolvedTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = resolvedTheme(mode);
}

function watchSystemTheme(): void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  systemMedia?.removeEventListener('change', onSystemTheme);
  systemMedia = window.matchMedia('(prefers-color-scheme: dark)');
  systemMedia.addEventListener('change', onSystemTheme);
}

function onSystemTheme(): void {
  if (useSettingsStore.getState().config.theme === 'system') applyTheme('system');
}

function tone(frequency: number, start: number, duration: number, wave: OscillatorType, peak: number): void {
  if (!audio) return;
  const oscillator = audio.createOscillator();
  const gain = audio.createGain();
  oscillator.type = wave;
  oscillator.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain);
  gain.connect(audio.destination);
  oscillator.start(start);
  oscillator.stop(start + duration + 0.02);
}

function synthesize(kind: UiSound): void {
  if (typeof window === 'undefined' || typeof window.AudioContext !== 'function') return;
  audio ??= new window.AudioContext();
  if (audio.state === 'suspended') void audio.resume();
  const now = audio.currentTime;
  if (kind === 'connect') tone(880, now, 0.07, 'sine', 0.03);
  if (kind === 'addNode') tone(523.25, now, 0.09, 'sine', 0.028);
  if (kind === 'deleteNode') tone(196, now, 0.11, 'triangle', 0.03);
  if (kind === 'sendMessage') {
    tone(740, now, 0.06, 'sine', 0.026);
    tone(988, now + 0.05, 0.07, 'sine', 0.022);
  }
}

let configWriteQueue: Promise<void> = Promise.resolve();

/** Serialize full-config writes so rapid consecutive toggles cannot clobber each other. */
function enqueueConfigWrite(work: () => Promise<AppConfig>): Promise<void> {
  const run = configWriteQueue.then(async () => {
    adopt(await work());
  });
  configWriteQueue = run.catch(() => undefined);
  return run;
}

function adopt(config: AppConfig, modelGroups?: ModelGroup[]): void {
  applyTheme(config.theme);
  watchSystemTheme();
  useSettingsStore.setState({
    config,
    loaded: true,
    ...(modelGroups ? { modelGroups } : {}),
  });
}

export function modelsFor(groups: ModelGroup[], providerId: string): CatalogModel[] {
  return groups.find((group) => group.id === providerId)?.models ?? [];
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  config: defaultAppConfig(),
  modelGroups: defaultModelGroups(),
  loaded: false,
  load: async () => {
    const [config, modelGroups] = await Promise.all([
      api.configGet(),
      api.modelsList(),
      api.getAppPaths().catch(() => null),
    ]);
    adopt(config, modelGroups);
    void get().refreshModels().catch(() => undefined);
  },
  setTheme: (theme) => enqueueConfigWrite(async () => api.configUpdate({ ...get().config, theme })),
  updateConfig: (config) => enqueueConfigWrite(async () => {
    const next = typeof config === 'function' ? config(get().config) : config;
    return api.configUpdate(next);
  }),
  upsertProvider: async (provider) => {
    adopt(await api.providerUpsert(provider));
  },
  saveCustomProvider: async (provider, secret) => {
    if (provider.kind !== 'custom') throw new Error('Only custom providers can be saved here');
    adopt(await api.providerUpsert(provider));
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      await api.providerSetCredential(provider.id, trimmed);
      adopt(await api.configGet());
    }
    await get().refreshModels(provider.id);
  },
  deleteProvider: async (providerId) => {
    adopt(await api.providerDelete(providerId));
  },
  setProviderCredential: async (providerId, secret) => {
    await api.providerSetCredential(providerId, secret);
    adopt(await api.configGet());
  },
  clearProviderCredential: async (providerId) => {
    await api.providerClearCredential(providerId);
    adopt(await api.configGet());
  },
  refreshModels: async (providerId) => {
    const refreshed = await api.modelsRefresh(providerId);
    if (!providerId) {
      set({ modelGroups: refreshed });
      return;
    }
    const current = get().modelGroups.filter((group) => group.id !== providerId);
    set({ modelGroups: [...current, ...refreshed] });
  },
  upsertPersona: async (persona) => {
    adopt(await api.personaUpsert(persona));
  },
  deletePersona: async (personaId) => {
    adopt(await api.personaDelete(personaId));
  },
  upsertMcpServer: async (server) => {
    adopt(await api.mcpUpsert(server));
  },
  deleteMcpServer: async (serverId) => {
    adopt(await api.mcpDelete(serverId));
  },
  refreshSkills: async () => {
    const skills = await api.skillsRefresh();
    set({ config: { ...get().config, skills } });
    return skills;
  },
  refreshCliAgents: async () => {
    const cliAgents = await api.cliRefresh();
    set({ config: { ...get().config, cliAgents } });
    await get().refreshModels();
    return cliAgents;
  },
  loginCliAgent: async (agent) => {
    const cliAgents = await api.cliLogin(agent);
    set({ config: { ...get().config, cliAgents } });
    await get().refreshModels();
    return cliAgents;
  },
  playUiSound: (kind) => {
    if (!get().config.uiSounds) return;
    synthesize(kind);
  },
}));
