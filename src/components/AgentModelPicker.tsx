import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CUSTOM_PROVIDER_PRESETS,
  harnessSupportsLocalAccount,
  type AgentModels,
  type CredentialSelection,
  type CustomApiKeyProfile,
  type CustomWireProtocol,
} from '../agent';
import { errorText } from '../api';
import { HARNESS_LOGO_MAP, vendorOf } from '../brands';
import { canonicalModelLabel, groupAllVendorModels, modelTagOf } from '../curatedModels';
import { useI18n, type MessageKey } from '../i18n';
import type { Agent } from '../useAgent';
import { CloudborneCodeGlyph } from './CloudborneCodeHero';
import { Dialog } from './Dialog';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';
import { Logo } from './Logo';

function preferredVendorForHarness(harness: string): string | null {
  switch (harness) {
    case 'claude':
      return 'anthropic';
    case 'codex':
      return 'openai';
    case 'antigravity':
      return 'gemini';
    case 'dsh':
      return 'deepseek';
    case 'grok':
      return 'grok';
    case 'kimi':
      return 'kimi';
    case 'qwen':
      return 'qwen';
    case 'zcode':
      return 'zhipu';
    default:
      return null;
  }
}

function stripHostScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

/**
 * Mira-aligned unified two-column Agent + Credential + Model selector,
 * plus the built-in Own API Key (BYOK) configuration dialog.
 */
export function AgentModelPicker({
  agent,
  slot = 'primary',
  sessionId,
  running = false,
  harnessOverride,
  onHarnessChange,
  modelsOverride,
  modelOverride,
  onModelChange,
  onToast,
}: {
  agent: Agent;
  slot?: 'primary' | 'split';
  sessionId?: string | null;
  running?: boolean;
  harnessOverride?: string;
  onHarnessChange?: (h: string) => void;
  modelsOverride?: AgentModels | null;
  modelOverride?: string;
  onModelChange?: (m: string) => void;
  onToast?: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [credOpen, setCredOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [keyModal, setKeyModal] = useState<{ open: boolean; editing: CustomApiKeyProfile | null }>({
    open: false,
    editing: null,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);

  const targetSessionId =
    sessionId !== undefined ? sessionId : slot === 'split' ? agent.splitId : agent.currentId;
  const targetSession =
    slot === 'split'
      ? agent.splitSession?.id === targetSessionId
        ? agent.splitSession
        : null
      : agent.current?.id === targetSessionId
        ? agent.current
        : null;
  const targetSummary = targetSessionId
    ? (agent.summaries.find((s) => s.id === targetSessionId) ?? null)
    : null;

  const activeHarness =
    harnessOverride ??
    targetSession?.harness ??
    targetSummary?.harness ??
    (slot === 'split' ? agent.splitHarness : agent.harness);

  const activeCred: CredentialSelection =
    slot === 'split' ? agent.splitCredential : agent.credential;

  const slotModels =
    modelsOverride !== undefined
      ? modelsOverride
      : slot === 'split'
        ? agent.splitModels
        : agent.models;
  const slotModel =
    modelOverride !== undefined ? modelOverride : slot === 'split' ? agent.splitModel : agent.model;
  const slotError = slot === 'split' ? agent.splitModelsError : agent.modelsError;
  const slotLoading = slot === 'split' ? agent.splitModelsLoading : agent.modelsLoading;
  const selectSlotModel = onModelChange ?? (slot === 'split' ? agent.setSplitModel : agent.setModel);

  const activeHarnessInfo = useMemo(
    () =>
      agent.harnesses.find((h) => h.id === activeHarness) ?? {
        id: 'builtin',
        name: t('wb.harnessBuiltin'),
        installed: true,
        builtin: true,
        supports_local_account: false,
      },
    [agent.harnesses, activeHarness, t],
  );

  const supportsLocal = harnessSupportsLocalAccount(activeHarness, activeHarnessInfo);
  const localStatus = activeHarnessInfo.local_account ?? null;
  const activeKeyProfile =
    activeCred.kind === 'api_key' && activeCred.key_id
      ? (agent.customKeys.find((k) => k.id === activeCred.key_id) ?? null)
      : null;

  useEffect(() => {
    if (!open) {
      setCredOpen(false);
      setQuery('');
      return;
    }
    void agent.refreshHarnesses();
  }, [open, agent.refreshHarnesses]);

  const rawModels = slotModels?.models ?? [];
  const recommendedSet = useMemo(() => new Set(slotModels?.recommended ?? []), [slotModels?.recommended]);

  const vendorGroups = useMemo(
    () =>
      groupAllVendorModels(rawModels, {
        query,
        recommended: slotModels?.recommended,
        preferredVendor: preferredVendorForHarness(activeHarness),
      }),
    [rawModels, query, slotModels?.recommended, activeHarness],
  );

  // Detect duplicate display labels within the same vendor group so dated snapshots show disambiguating IDs.
  const duplicateLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of rawModels) {
      const label = canonicalModelLabel(m);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const dupes = new Set<string>();
    for (const [label, n] of counts) {
      if (n > 1) dupes.add(label);
    }
    return dupes;
  }, [rawModels]);

  useLayoutEffect(() => {
    if (!open || credOpen) return;
    const selectedEl = modelListRef.current?.querySelector<HTMLElement>(
      '.cb-mira-model-row.is-selected',
    );
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }, [open, credOpen, activeHarness, slotModel]);

  const pickHarness = (harnessId: string) => {
    setCredOpen(false);
    setQuery('');
    if (onHarnessChange) onHarnessChange(harnessId);
    else agent.setSessionHarness(targetSessionId, slot, harnessId);
  };

  const pickCredential = (next: CredentialSelection) => {
    setCredOpen(false);
    agent.setSessionCredential(targetSessionId, slot, activeHarness, next);
  };

  const pickModel = (m: string) => {
    selectSlotModel(m);
    setOpen(false);
  };

  const openAddKeyDialog = (editing: CustomApiKeyProfile | null = null) => {
    setCredOpen(false);
    setOpen(false);
    setKeyModal({ open: true, editing });
  };

  const handleDeleteKey = async (profile: CustomApiKeyProfile) => {
    try {
      await agent.deleteCustomKey(profile.id);
      onToast?.(t('picker.apiKeyDeletedToast'));
    } catch (e) {
      onToast?.(errorText(e, t('common.genericError')));
    }
  };

  const badgeTextFor = (cred: CredentialSelection): string => {
    if (cred.kind === 'local') return t('picker.badgeLocal');
    if (cred.kind === 'api_key') return t('picker.badgeApiKey');
    return t('picker.badgeCloudborne');
  };

  const activeHarnessDisplay =
    activeHarness === 'builtin' ? t('wb.harnessBuiltin') : activeHarnessInfo.name;
  const activeModelDisplay = slotModel ? canonicalModelLabel(slotModel) : '—';

  const trimmedQuery = query.trim();
  const canUseArbitraryQuery =
    trimmedQuery.length > 0 &&
    !/\s/.test(trimmedQuery) &&
    (activeCred.kind === 'api_key' || activeCred.kind === 'local') &&
    !rawModels.some((m) => m.toLowerCase() === trimmedQuery.toLowerCase());

  const credCardTitle =
    activeCred.kind === 'local'
      ? `${t('picker.localTitle')}${localStatus?.label ? ` · ${localStatus.label}` : ''}`
      : activeCred.kind === 'api_key'
        ? `${activeKeyProfile?.name ?? t('picker.apiKeyOption')}${activeKeyProfile?.masked_key ? ` · ${activeKeyProfile.masked_key}` : ''}`
        : t('picker.cloudborneTitle');

  const credCardSub =
    activeCred.kind === 'local'
      ? t('picker.localSub')
      : activeCred.kind === 'api_key'
        ? `${t('picker.groupOwn')}${activeKeyProfile?.base_url ? ` · ${stripHostScheme(activeKeyProfile.base_url)}` : ''}`
        : t('picker.cloudborneSub');

  return (
    <>
      <div className="cb-picker-wrap cb-picker-agent-model">
        <button
          ref={triggerRef}
          type="button"
          className={`model-trigger cb-agent-model-trigger ${activeHarness === 'builtin' ? 'cb-harness-builtin' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={running}
          title={`${activeHarnessDisplay} · ${activeModelDisplay} (${badgeTextFor(activeCred)})`}
          onClick={() => setOpen((v) => !v)}
        >
          {activeHarness === 'builtin' ? (
            <CloudborneCodeGlyph running={running} className="size-4" />
          ) : (
            <Logo id={HARNESS_LOGO_MAP[activeHarness] ?? 'cloudborne'} className="size-3.5 shrink-0" />
          )}
          <span className="cb-am-agent">{activeHarnessDisplay}</span>
          <span className="cb-am-model truncate">{activeModelDisplay}</span>
          {activeCred.kind === 'local' && (
            <Icon name="user" className="size-3 shrink-0 text-ink-3" />
          )}
          {activeCred.kind === 'api_key' && (
            <Icon name="key" className="size-3 shrink-0 text-ink-3" />
          )}
          <Icon name={open ? 'chevronUp' : 'chevronDown'} className="size-3 shrink-0 opacity-70" />
        </button>

        <FloatingMenu
          open={open}
          anchorRef={triggerRef}
          onClose={() => setOpen(false)}
          preferredPlacement="top-start"
          topSafe={52}
          maxHeight={476}
          defaultWidth={592}
          role="dialog"
          className="model-menu cb-mira-popover"
          ariaLabel={t('picker.agentsTitle')}
        >
          <div className="cb-mira-columns">
            {/* LEFT COLUMN: All 11 Agents with live credential / uninstalled badges */}
            <div className="cb-mira-left" role="listbox" aria-label={t('picker.agentsTitle')}>
              <div className="cb-mira-col-head">{t('picker.agentsTitle')}</div>
              <div className="cb-mira-agent-list">
                {agent.harnesses.map((h) => {
                  const isInstalled = Boolean(h.installed || h.builtin);
                  const selected = h.id === activeHarness;
                  const hCred = selected ? activeCred : agent.getCredentialFor(h.id);
                  const hName = h.id === 'builtin' ? t('wb.harnessBuiltin') : h.name;
                  return (
                    <button
                      key={h.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={!isInstalled}
                      className={`cb-mira-agent-row ${selected ? 'is-selected' : ''} ${!isInstalled ? 'is-uninstalled' : ''}`}
                      onClick={() => {
                        if (isInstalled) pickHarness(h.id);
                      }}
                    >
                      <span className="cb-mira-agent-icon">
                        {h.id === 'builtin' ? (
                          <CloudborneCodeGlyph className="size-4" />
                        ) : (
                          <Logo id={HARNESS_LOGO_MAP[h.id] ?? 'cloudborne'} className="size-4 shrink-0" />
                        )}
                      </span>
                      <span className="cb-mira-agent-name truncate">{hName}</span>
                      <span className={`cb-mira-agent-badge ${!isInstalled ? 'is-muted' : ''}`}>
                        {isInstalled ? badgeTextFor(hCred) : t('picker.notInstalled')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* RIGHT COLUMN: Credential Source Card + Model Search + Full Vendor-Grouped List + Refresh */}
            <div className="cb-mira-right">
              <div className="cb-mira-cred-wrap">
                <button
                  type="button"
                  className={`cb-mira-cred-card ${credOpen ? 'is-open' : ''}`}
                  aria-expanded={credOpen}
                  onClick={() => setCredOpen((v) => !v)}
                >
                  <span className="cb-mira-cred-icon">
                    {activeCred.kind === 'local' ? (
                      <Icon name="monitor" className="size-4" />
                    ) : activeCred.kind === 'api_key' ? (
                      <Icon name="key" className="size-4" />
                    ) : (
                      <Logo id="cloudborne" className="size-4" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1 text-left">
                    <div className="cb-mira-cred-title truncate">{credCardTitle}</div>
                    <div className="cb-mira-cred-sub truncate">{credCardSub}</div>
                  </div>
                  <Icon
                    name={credOpen ? 'chevronUp' : 'chevronDown'}
                    className="size-3.5 shrink-0 text-ink-3"
                  />
                </button>

                {credOpen && (
                  <div className="cb-mira-cred-dropdown" role="menu">
                    <div className="cb-mira-cred-section">{t('picker.groupCloudborne')}</div>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeCred.kind === 'cloudborne'}
                      className={`cb-mira-cred-option ${activeCred.kind === 'cloudborne' ? 'is-selected' : ''}`}
                      onClick={() => pickCredential({ kind: 'cloudborne' })}
                    >
                      <Icon name="wallet" className="size-4 shrink-0 text-ink-2" />
                      <div className="min-w-0 flex-1 text-left">
                        <div className="cb-mira-cred-opt-title">{t('picker.cloudborneOption')}</div>
                        <div className="cb-mira-cred-opt-sub truncate">{t('picker.cloudborneSub')}</div>
                      </div>
                      {activeCred.kind === 'cloudborne' && (
                        <Icon name="check" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
                      )}
                    </button>

                    <div className="cb-mira-cred-sep" />
                    <div className="cb-mira-cred-section">{t('picker.groupOwn')}</div>

                    {supportsLocal && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={activeCred.kind === 'local'}
                        className={`cb-mira-cred-option ${activeCred.kind === 'local' ? 'is-selected' : ''}`}
                        onClick={() => pickCredential({ kind: 'local' })}
                      >
                        <Icon name="monitor" className="size-4 shrink-0 text-ink-2" />
                        <div className="min-w-0 flex-1 text-left">
                          <div className="flex items-center gap-1.5">
                            <span className="cb-mira-cred-opt-title">{t('picker.localTitle')}</span>
                            <span className="cb-mira-cred-pill">{t('picker.localDefaultBadge')}</span>
                          </div>
                          <div className="cb-mira-cred-opt-sub truncate">
                            {localStatus?.available
                              ? localStatus.label
                                ? `${t('picker.localSubShared')} · ${localStatus.label}`
                                : t('picker.localSubShared')
                              : t('picker.localUnverified')}
                          </div>
                        </div>
                        {activeCred.kind === 'local' && (
                          <Icon name="check" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
                        )}
                      </button>
                    )}

                    {agent.customKeys.map((k) => {
                      const isKeySelected = activeCred.kind === 'api_key' && activeCred.key_id === k.id;
                      return (
                        <div
                          key={k.id}
                          className={`cb-mira-cred-option cb-mira-cred-key-row ${isKeySelected ? 'is-selected' : ''}`}
                        >
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={isKeySelected}
                            className="cb-mira-cred-key-main"
                            onClick={() => pickCredential({ kind: 'api_key', key_id: k.id })}
                          >
                            <Icon name="key" className="size-4 shrink-0 text-ink-2" />
                            <div className="min-w-0 flex-1 text-left">
                              <div className="cb-mira-cred-opt-title truncate">
                                {k.name} <span className="font-normal text-ink-3">· {k.masked_key}</span>
                              </div>
                              <div className="cb-mira-cred-opt-sub truncate">
                                {stripHostScheme(k.base_url)}
                              </div>
                            </div>
                            {isKeySelected && (
                              <Icon
                                name="check"
                                className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]"
                              />
                            )}
                          </button>
                          <div className="cb-mira-cred-key-actions">
                            <button
                              type="button"
                              className="cb-mira-icon-mini"
                              title={t('picker.apiKeyEditTitle')}
                              onClick={(e) => {
                                e.stopPropagation();
                                openAddKeyDialog(k);
                              }}
                            >
                              <Icon name="edit" className="size-3" />
                            </button>
                            <button
                              type="button"
                              className="cb-mira-icon-mini is-danger"
                              title={t('agent.delete')}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteKey(k);
                              }}
                            >
                              <Icon name="trash" className="size-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    <button
                      type="button"
                      role="menuitem"
                      className="cb-mira-cred-option"
                      onClick={() => openAddKeyDialog(null)}
                    >
                      <Icon name="key" className="size-4 shrink-0 text-ink-2" />
                      <div className="min-w-0 flex-1 text-left">
                        <div className="cb-mira-cred-opt-title">{t('picker.apiKeyOption')}</div>
                        <div className="cb-mira-cred-opt-sub truncate">{t('picker.apiKeyDesc')}</div>
                      </div>
                      <span className="cb-mira-cred-add">
                        {t('picker.apiKeyAdd')}
                        <Icon name="chevronRight" className="size-3" />
                      </span>
                    </button>
                  </div>
                )}
              </div>

              {/* Search Input */}
              <div className="cb-mira-search-wrap">
                <div className="cb-mira-search">
                  <Icon name="search" className="size-3.5 shrink-0 text-ink-3" />
                  <input
                    ref={searchRef}
                    type="text"
                    value={query}
                    placeholder={t('picker.searchModels')}
                    aria-label={t('picker.searchModels')}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && query) {
                        e.stopPropagation();
                        setQuery('');
                      } else if (e.key === 'Enter') {
                        const first = vendorGroups[0]?.models[0];
                        if (first) {
                          e.preventDefault();
                          pickModel(first);
                        } else if (canUseArbitraryQuery) {
                          e.preventDefault();
                          pickModel(trimmedQuery);
                        }
                      }
                    }}
                  />
                  {query && (
                    <button
                      type="button"
                      className="cb-mira-search-clear"
                      onClick={() => {
                        setQuery('');
                        searchRef.current?.focus();
                      }}
                    >
                      <Icon name="close" className="size-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Vendor-Grouped Model List */}
              <div ref={modelListRef} className="cb-mira-models">
                {slotLoading && rawModels.length === 0 ? (
                  <div className="cb-mira-empty">{t('picker.loadingModels')}</div>
                ) : slotError && rawModels.length === 0 ? (
                  <div className="cb-mira-empty">
                    <p className="m-0 text-[12px] text-ink-2">{slotError}</p>
                  </div>
                ) : vendorGroups.length === 0 && !canUseArbitraryQuery ? (
                  <div className="cb-mira-empty">
                    {trimmedQuery ? t('picker.noMatchingModels') : t('agent.noModels')}
                  </div>
                ) : (
                  vendorGroups.map((group) => (
                    <div key={group.vendorId} className="cb-mira-vendor-group">
                      {vendorGroups.length > 1 && (
                        <div className="cb-mira-vendor-head">
                          {group.logo ? (
                            <Logo id={group.logo} className="size-3 shrink-0" />
                          ) : (
                            <Icon name="sparkle" className="size-3 shrink-0" />
                          )}
                          <span>{group.vendorName}</span>
                        </div>
                      )}
                      {group.models.map((m) => {
                        const selected = m === slotModel;
                        const label = canonicalModelLabel(m);
                        const showRawId = duplicateLabels.has(label) && label.toLowerCase() !== m.toLowerCase();
                        const isTopFlagship = recommendedSet.has(m);
                        const tag = isTopFlagship ? modelTagOf(m) : null;
                        const mVendor = vendorOf(m);
                        const rowLogo = mVendor.logo ?? group.logo;
                        return (
                          <button
                            key={m}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            className={`cb-mira-model-row ${selected ? 'is-selected' : ''}`}
                            onClick={() => pickModel(m)}
                          >
                            {rowLogo ? (
                              <Logo id={rowLogo} className="size-4 shrink-0" />
                            ) : (
                              <Icon name="sparkle" className="size-3.5 shrink-0 text-ink-3" />
                            )}
                            <span className="cb-mira-model-name truncate">
                              {label}
                              {showRawId && <span className="cb-mira-model-raw">{m}</span>}
                            </span>
                            {tag && (
                              <span className={`cb-model-tag cb-model-tag--${tag}`}>
                                {t(`model.tag.${tag}` as MessageKey)}
                              </span>
                            )}
                            {selected && (
                              <Icon
                                name="check"
                                className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}

                {canUseArbitraryQuery && (
                  <button
                    type="button"
                    className="cb-mira-model-row cb-mira-custom-model-row"
                    onClick={() => pickModel(trimmedQuery)}
                  >
                    <Icon name="plus" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
                    <span className="cb-mira-model-name truncate">
                      {t('picker.useCustomModel', { model: trimmedQuery })}
                    </span>
                  </button>
                )}
              </div>

              {/* Bottom Footer: Refresh Model List */}
              <div className="cb-mira-footer">
                <button
                  type="button"
                  className="cb-mira-refresh-btn"
                  disabled={slotLoading}
                  onClick={() => {
                    void agent.refreshHarnesses();
                    agent.reloadModels({ slot, force: true });
                  }}
                >
                  <Icon
                    name="refresh"
                    className={`size-3.5 shrink-0 ${slotLoading ? 'animate-spin' : ''}`}
                  />
                  <span>{slotLoading ? t('picker.refreshing') : t('picker.refreshModels')}</span>
                </button>
              </div>
            </div>
          </div>
        </FloatingMenu>
      </div>

      {keyModal.open && (
        <CustomApiKeyDialog
          editing={keyModal.editing}
          onClose={() => setKeyModal({ open: false, editing: null })}
          onSave={async (input) => {
            const saved = await agent.saveCustomKey(input);
            agent.setSessionCredential(targetSessionId, slot, activeHarness, {
              kind: 'api_key',
              key_id: saved.id,
            });
            setKeyModal({ open: false, editing: null });
            onToast?.(t('picker.apiKeySavedToast', { name: saved.name }));
          }}
          onToast={onToast}
        />
      )}
    </>
  );
}

function CustomApiKeyDialog({
  editing,
  onClose,
  onSave,
  onToast,
}: {
  editing: CustomApiKeyProfile | null;
  onClose: () => void;
  onSave: (input: {
    id?: string | null;
    name: string;
    provider: string;
    base_url: string;
    wire: CustomWireProtocol;
    api_key?: string | null;
    models?: string[];
  }) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const { t } = useI18n();
  const initialPreset =
    CUSTOM_PROVIDER_PRESETS.find((p) => p.id === (editing?.provider ?? 'deepseek')) ??
    CUSTOM_PROVIDER_PRESETS[0]!;

  const [provider, setProvider] = useState(editing?.provider ?? initialPreset.id);
  const [name, setName] = useState(editing?.name ?? initialPreset.name);
  const [baseUrl, setBaseUrl] = useState(editing?.base_url ?? initialPreset.baseUrl);
  const [wire, setWire] = useState<CustomWireProtocol>(editing?.wire ?? initialPreset.wire);
  const [apiKey, setApiKey] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [modelsText, setModelsText] = useState(editing?.models.join(', ') ?? '');
  const [saving, setSaving] = useState(false);

  const activePreset =
    CUSTOM_PROVIDER_PRESETS.find((p) => p.id === provider) ??
    CUSTOM_PROVIDER_PRESETS[CUSTOM_PROVIDER_PRESETS.length - 1]!;

  const handlePresetChange = (nextId: string) => {
    setProvider(nextId);
    const preset = CUSTOM_PROVIDER_PRESETS.find((p) => p.id === nextId);
    if (!preset) return;
    if (!editing) {
      setName(preset.id === 'custom' ? '' : preset.name);
      setBaseUrl(preset.baseUrl);
      setWire(preset.wire);
    }
  };

  const canSubmit =
    !saving &&
    name.trim() !== '' &&
    /^https?:\/\/.+/i.test(baseUrl.trim()) &&
    (Boolean(editing) || apiKey.trim() !== '');

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    try {
      const parsedModels = modelsText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await onSave({
        id: editing?.id ?? null,
        name: name.trim(),
        provider,
        base_url: baseUrl.trim().replace(/\/+$/, ''),
        wire,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        models: parsedModels,
      });
    } catch (e) {
      onToast?.(errorText(e, t('common.genericError')));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={editing ? t('picker.apiKeyEditTitle') : t('picker.apiKeyDialogTitle')}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-solid"
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {saving ? t('picker.apiKeySaving') : t('picker.apiKeySave')}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeyProvider')}</span>
          <select
            className="field h-9 pl-2.5 pr-7 text-[13px]"
            value={provider}
            onChange={(e) => handlePresetChange(e.target.value)}
          >
            {CUSTOM_PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeyName')}</span>
            <input
              type="text"
              className="field h-9 px-3 text-[13px]"
              value={name}
              placeholder="DeepSeek"
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeyWire')}</span>
            <select
              className="field h-9 pl-2.5 pr-7 text-[12.5px]"
              value={wire}
              onChange={(e) => setWire(e.target.value as CustomWireProtocol)}
            >
              <option value="openai_chat">{t('picker.wireOpenaiChat')}</option>
              <option value="openai_responses">{t('picker.wireOpenaiResponses')}</option>
              <option value="anthropic_messages">{t('picker.wireAnthropic')}</option>
              <option value="gemini">{t('picker.wireGemini')}</option>
            </select>
          </label>
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeyBaseUrl')}</span>
          <input
            type="url"
            className="field h-9 px-3 font-mono text-[12.5px]"
            value={baseUrl}
            placeholder={activePreset.baseUrl || 'https://api.example.com'}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeySecret')}</span>
          <div className="relative flex items-center">
            <input
              type={showSecret ? 'text' : 'password'}
              className="field h-9 w-full pr-9 pl-3 font-mono text-[12.5px]"
              value={apiKey}
              autoFocus={!editing}
              placeholder={editing ? `${editing.masked_key} (${t('picker.apiKeySecretKeep')})` : 'sk-...'}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <button
              type="button"
              className="absolute right-2 grid size-6 place-items-center text-ink-3 hover:text-ink"
              tabIndex={-1}
              onClick={() => setShowSecret((v) => !v)}
            >
              <Icon name={showSecret ? 'eyeOff' : 'eye'} className="size-3.5" />
            </button>
          </div>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-2">{t('picker.apiKeyModels')}</span>
          <input
            type="text"
            className="field h-9 px-3 font-mono text-[12px]"
            value={modelsText}
            placeholder={activePreset.placeholderModels}
            onChange={(e) => setModelsText(e.target.value)}
          />
        </label>
      </div>
    </Dialog>
  );
}
