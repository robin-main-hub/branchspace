import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, ChevronDown, Settings } from 'lucide-react';
import type { ModelGroupKind } from '../../lib/api';
import type { ReasoningEffort } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { ProviderMark } from './ProviderMark';
import type { ProviderMarkKind } from './provider-marks';

const icon = { strokeWidth: 1.75, size: 14 } as const;

export const PROVIDER_ORDER: ModelGroupKind[] = [
  'claudeCode',
  'codex',
  'custom',
  'anthropic',
  'openAi',
  'google',
  'xAi',
  'deepSeek',
  'groq',
  'openRouter',
  'perplexity',
  'ollama',
  'fal',
];

const PROVIDER_LABEL: Record<ModelGroupKind, string> = {
  anthropic: 'Anthropic',
  openAi: 'OpenAI',
  google: 'Google',
  xAi: 'xAI',
  deepSeek: 'DeepSeek',
  groq: 'Groq',
  openRouter: 'OpenRouter',
  perplexity: 'Perplexity',
  fal: 'Fal',
  ollama: 'Ollama',
  custom: '사용자 지정',
  claudeCode: 'Claude Code',
  codex: 'Codex',
};

const EFFORTS = ['off', 'low', 'medium', 'high', 'max'] as const;

type EffortChoice = (typeof EFFORTS)[number];

export type ModelSelection = {
  providerId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
};

type ModelPickerProps = {
  providerId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  onChange: (selection: ModelSelection) => void;
};

const REASONING_SERIES = /\bo[134]\b/;

export function supportsReasoning(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (REASONING_SERIES.test(id)) return true;
  return (
    id.includes('reason') ||
    id.includes('reasoner') ||
    id.includes('opus') ||
    id.includes('sonnet') ||
    id.includes('haiku-4-5') ||
    id.includes('claude-haiku-4') ||
    id.includes('deepseek-r') ||
    id.includes('grok') ||
    id.includes('gemini') ||
    id.includes('gpt-5') ||
    id.includes('codex')
  );
}

type PickerOption = { kind: 'auto' } | { kind: 'model'; providerId: string; modelId: string };

function shiftOptionCursor(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  const base = Math.min(index, length - 1);
  return (base + delta + length) % length;
}

function effortLabel(effort: EffortChoice): string {
  if (effort === 'off') return '사용 안 함';
  if (effort === 'low') return '낮음';
  if (effort === 'medium') return '보통';
  if (effort === 'high') return '높음';
  return '최대';
}

export function providerAccent(kind: ModelGroupKind): string {
  if (kind === 'anthropic' || kind === 'claudeCode') return 'var(--bs-cta)';
  if (kind === 'openAi' || kind === 'codex') return '#10B981';
  if (kind === 'google') return '#3B82F6';
  if (kind === 'xAi') return 'var(--bs-ink)';
  if (kind === 'groq' || kind === 'perplexity') return '#F59E0B';
  if (kind === 'deepSeek') return '#6366F1';
  if (kind === 'ollama') return '#64748B';
  if (kind === 'fal') return '#EC4899';
  return 'var(--bs-secondary)';
}

export function ModelPicker({ providerId, modelId, reasoningEffort, onChange }: ModelPickerProps) {
  const groups = useSettingsStore((state) => state.modelGroups);
  const config = useSettingsStore((state) => state.config);
  const setSettingsOpen = useBoardStore((state) => state.setSettingsOpen);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof globalThis.Node && rootRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return PROVIDER_ORDER.flatMap((kind) => {
      const matched = groups.filter((group) => group.kind === kind && groupEnabled(group.kind, group.id, config));
      return matched
        .map((group) => ({
          ...group,
          label: PROVIDER_LABEL[group.kind],
          models: group.models.filter((model) => {
            if (!needle) return true;
            return `${model.displayName} ${model.modelId}`.toLowerCase().includes(needle);
          }),
        }))
        .filter((group) => group.models.length > 0 || needle.length === 0);
    }).filter((group) => group.models.length > 0);
  }, [config, groups, query]);

  const activeModelId = modelId ?? config.defaultChatModel?.modelId ?? '';
  const showEffort = activeModelId.length > 0 && supportsReasoning(activeModelId);
  const label = selectedLabel(groups, providerId, modelId);
  const activeKind = selectedKind(groups, providerId, modelId);
  const autoHidden = query.trim().length > 0 && !'auto'.includes(query.trim().toLowerCase());
  const options = useMemo(() => {
    const rows: PickerOption[] = [];
    if (!autoHidden) rows.push({ kind: 'auto' });
    for (const group of visible) {
      for (const model of group.models) {
        rows.push({ kind: 'model', providerId: model.providerId, modelId: model.modelId });
      }
    }
    return rows;
  }, [autoHidden, visible]);
  const activeIndex = options.length === 0 ? 0 : Math.min(cursor, options.length - 1);
  const activeOptionId = options.length > 0 ? `${listId}-opt-${activeIndex}` : undefined;

  useEffect(() => {
    setCursor(0);
  }, [open, query]);

  useEffect(() => {
    if (!open || !activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeOptionId, open]);

  function chooseAuto() {
    onChange({});
    setQuery('');
    setOpen(false);
  }

  function chooseModel(nextProviderId: string, nextModelId: string) {
    const keepEffort = reasoningEffort && supportsReasoning(nextModelId) ? reasoningEffort : undefined;
    onChange({
      providerId: nextProviderId,
      modelId: nextModelId,
      ...(keepEffort ? { reasoningEffort: keepEffort } : {}),
    });
    setQuery('');
    setOpen(false);
  }

  function chooseEffort(effort: EffortChoice) {
    const base = providerId && modelId ? { providerId, modelId } : {};
    if (effort === 'off') onChange(base);
    else onChange({ ...base, reasoningEffort: effort });
  }

  function activateOption(index: number) {
    const option = options[index];
    if (!option) return;
    if (option.kind === 'auto') chooseAuto();
    else chooseModel(option.providerId, option.modelId);
  }

  function onPickerKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    event.stopPropagation();
    const target = event.target;
    const element = target instanceof HTMLElement ? target : null;
    const optionButton = element?.getAttribute('role') === 'option';
    const search = element instanceof HTMLInputElement;
    const trigger = element?.classList.contains('bs-model-trigger') === true;
    if (!search && !optionButton && !trigger) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = shiftOptionCursor(activeIndex, delta, options.length);
      setCursor(next);
      if (optionButton) document.getElementById(`${listId}-opt-${next}`)?.focus();
      return;
    }
    if (event.key === 'Enter' && !optionButton) {
      event.preventDefault();
      activateOption(activeIndex);
    }
  }

  return (
    <div ref={rootRef} className="nodrag nopan relative min-w-0 max-w-[180px] shrink" onKeyDown={onPickerKeyDown}>
      <button
        type="button"
        className="bs-model-trigger inline-flex h-7 max-w-full items-center gap-1 whitespace-nowrap rounded-full px-2"
        style={{ color: 'var(--bs-ink)', fontSize: 12 }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? activeOptionId : undefined}
        title={label}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="shrink-0"><ProviderMark kind={activeKind} /></span>
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDown {...icon} color="var(--bs-muted)" className="shrink-0" />
      </button>
      {open ? (
        <div
          className="nowheel nopan nodrag absolute bottom-full left-0 z-30 mb-1 flex w-[304px] flex-col overflow-hidden"
          onWheel={(event) => event.stopPropagation()}
          style={{
            background: 'var(--bs-card)',
            border: '1px solid var(--bs-border)',
            borderRadius: 12,
            boxShadow: 'var(--bs-node-shadow)',
          }}
        >
          <div className="p-2" style={{ borderBottom: '1px solid var(--bs-border)' }}>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="모델 검색"
              aria-label="모델 검색"
              aria-controls={listId}
              aria-activedescendant={activeOptionId}
              className="nodrag nopan nowheel w-full rounded-lg bg-transparent outline-none"
              style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 13, padding: '5px 8px' }}
            />
          </div>
          <div id={listId} role="listbox" aria-label="모델" className="nowheel nopan overscroll-contain max-h-64 overflow-y-auto p-1">
            {autoHidden ? null : (
              <button
                type="button"
                id={`${listId}-opt-0`}
                role="option"
                aria-selected={!providerId || !modelId}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left"
                style={optionRowStyle(!providerId || !modelId, activeIndex === 0)}
                onClick={chooseAuto}
              >
                <span className="inline-flex items-center gap-1.5">
                  <ProviderMark kind="auto" />
                  자동
                </span>
                {!providerId || !modelId ? <Check {...icon} /> : null}
              </button>
            )}
            {visible.map((group) => (
              <div key={group.id} className="mt-1">
                <p
                  className="flex items-center gap-1.5 rounded-lg px-2 py-1"
                  style={{ color: providerAccent(group.kind), fontSize: 11, background: `color-mix(in srgb, ${providerAccent(group.kind)} 8%, transparent)` }}
                >
                  <ProviderMark kind={group.kind} />
                  {group.label}
                </p>
                {group.models.map((model) => {
                  const selected = providerId === model.providerId && modelId === model.modelId;
                  const index = options.findIndex(
                    (option) => option.kind === 'model' && option.providerId === model.providerId && option.modelId === model.modelId,
                  );
                  return (
                    <button
                      key={`${model.providerId}:${model.modelId}`}
                      type="button"
                      id={index >= 0 ? `${listId}-opt-${index}` : undefined}
                      role="option"
                      aria-selected={selected}
                      className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bs-well)]"
                      style={optionRowStyle(selected, index === activeIndex)}
                      onClick={() => chooseModel(model.providerId, model.modelId)}
                    >
                      <span className="truncate">{model.displayName}</span>
                      {selected ? <Check {...icon} /> : null}
                    </button>
                  );
                })}
              </div>
            ))}
            {visible.length === 0 && autoHidden ? (
              <p className="px-2 py-3" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                일치하는 모델이 없습니다.
              </p>
            ) : visible.length === 0 && query.trim().length === 0 ? (
              <p className="px-2 py-3" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                Claude Code 또는 Codex를 연결하거나 설정에서 API 키를 추가하세요.
              </p>
            ) : null}
          </div>
          {showEffort ? (
            <div className="flex flex-wrap gap-1 p-2" style={{ borderTop: '1px solid var(--bs-border)' }}>
              {EFFORTS.map((effort) => {
                const selected = effort === 'off' ? reasoningEffort === undefined : reasoningEffort === effort;
                return (
                  <button
                    key={effort}
                    type="button"
                    className="rounded-full px-2 py-0.5"
                    style={{
                      fontSize: 12,
                      background: selected ? 'var(--bs-cta)' : 'var(--bs-well)',
                      color: selected ? 'var(--bs-cta-text)' : 'var(--bs-secondary)',
                    }}
                    aria-pressed={selected}
                    onClick={() => chooseEffort(effort)}
                  >
                    {effortLabel(effort)}
                  </button>
                );
              })}
            </div>
          ) : null}
          <button
            type="button"
            className="flex items-center gap-1.5 px-3 py-2 text-left"
            style={{ color: 'var(--bs-secondary)', fontSize: 12, borderTop: '1px solid var(--bs-border)' }}
            onClick={() => {
              setOpen(false);
              setSettingsOpen(true, 'apiProviders');
            }}
          >
            <Settings {...icon} />
            설정에서 키 구성
          </button>
        </div>
      ) : null}
    </div>
  );
}

function optionRowStyle(selected: boolean, active: boolean): { color: string; fontSize: number; background: string; boxShadow: string } {
  return {
    color: 'var(--bs-ink)',
    fontSize: 13,
    background: selected || active ? 'var(--bs-well)' : 'transparent',
    boxShadow: active ? 'inset 0 0 0 1px var(--bs-border)' : 'none',
  };
}

export function groupEnabled(
  kind: ModelGroupKind,
  groupId: string,
  config: ReturnType<typeof useSettingsStore.getState>['config'],
): boolean {
  if (kind === 'claudeCode' || kind === 'codex') {
    return config.cliAgents.some(
      (agent) => agent.agent === kind && agent.installed && agent.authenticated !== false,
    );
  }
  const provider = config.providers.find((item) => item.id === groupId);
  if (!provider || provider.enabled !== true) return false;
  if (kind === 'ollama') return true;
  if (kind === 'custom') {
    const summary = config.providerSummaries.find((item) => item.id === provider.id);
    return summary?.hasCredential === true || Boolean(provider.baseUrl?.trim());
  }
  const summary = config.providerSummaries.find((item) => item.id === provider.id);
  return summary?.hasCredential === true;
}

function selectedLabel(
  groups: ReturnType<typeof useSettingsStore.getState>['modelGroups'],
  providerId: string | undefined,
  modelId: string | undefined,
): string {
  if (!providerId || !modelId) return '자동';
  for (const group of groups) {
    const match = group.models.find((model) => model.providerId === providerId && model.modelId === modelId);
    if (match) return match.displayName;
  }
  return modelId;
}

function selectedKind(
  groups: ReturnType<typeof useSettingsStore.getState>['modelGroups'],
  providerId: string | undefined,
  modelId: string | undefined,
): ProviderMarkKind {
  if (!providerId || !modelId) return 'auto';
  for (const group of groups) {
    const match = group.models.some((model) => model.providerId === providerId && model.modelId === modelId);
    if (match) return group.kind;
  }
  return 'custom';
}
