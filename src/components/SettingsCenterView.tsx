import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import {
  api,
  errorText,
  type NetworkConfig,
  type PublicSettings,
  type StationInfo,
  type ToolBackupsInfo,
  type User,
  type UserMembershipInfo,
} from '../api';
import { LANGS, useI18n, type Lang } from '../i18n';
import { CANONICAL_TIERS, getTierDisplayName, normalizeTierCode, resolveDisplayMembership, tierRank, type TierCode } from '../membership';
import { useTheme, useTierTheme, type ThemeMode, type TierThemePref } from '../theme';
import type { Updater } from '../update';
import type { DreamController } from '../useDreamMode';
import { openWebConsole } from '../webConsole';
import { Icon } from './Icon';
import { StationSwitcher } from './StationSwitcher';
import { updateLabel } from './UpdateButton';

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsCenterView({
  scopeKey,
  user,
  membership,
  station,
  publicSettings,
  switchingStation,
  updater,
  dream,
  onSwitchStation,
  onToast,
}: {
  scopeKey: string | null;
  user: User;
  membership: UserMembershipInfo | null;
  station: StationInfo | null;
  publicSettings: PublicSettings | null;
  switchingStation?: boolean;
  updater: Updater;
  dream?: DreamController;
  onSwitchStation: (target: 'global' | 'cn') => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang, setLang } = useI18n();
  const isZh = lang.startsWith('zh');
  const { mode: theme, setMode: setThemeMode } = useTheme();
  const resolvedMember = resolveDisplayMembership(membership, user.role);
  const { pref: tierPref, activeTier, setPref: setTierPref } = useTierTheme(
    scopeKey,
    resolvedMember.effectiveCode,
    resolvedMember.unlockAllPreviews,
  );
  const displayTierPref: TierThemePref =
    tierPref !== 'auto' && tierPref !== activeTier ? 'auto' : tierPref;

  const [backups, setBackups] = useState<ToolBackupsInfo | null>(null);
  const [pruning, setPruning] = useState(false);
  const [netMode, setNetMode] = useState<NetworkConfig['mode']>('system');
  const [proxyUrl, setProxyUrl] = useState('');
  const [netSaving, setNetSaving] = useState(false);
  const [dreamSaving, setDreamSaving] = useState(false);

  const loadLocal = useCallback(async () => {
    api.toolBackupsInfo().then(setBackups).catch(() => {});
    api
      .networkConfigGet()
      .then((cfg) => {
        setNetMode(cfg.mode);
        setProxyUrl(cfg.proxy_url ?? '');
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void loadLocal();
  }, [loadLocal]);

  function handleTheme(mode: ThemeMode, e: MouseEvent<HTMLButtonElement>) {
    setThemeMode(mode, { x: e.clientX, y: e.clientY });
  }

  async function handlePruneBackups() {
    setPruning(true);
    try {
      const res = await api.toolBackupsPrune(3);
      onToast(
        t('settings.backupsPrunedToast', {
          n: res.removed,
          size: formatBytes(res.freed_bytes),
        }),
      );
      await loadLocal();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setPruning(false);
    }
  }

  async function handleSaveNetwork() {
    setNetSaving(true);
    try {
      await api.networkConfigSet({
        mode: netMode,
        proxy_url: netMode === 'custom' ? proxyUrl.trim() || null : null,
      });
      onToast(t('settings.networkSaved'));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setNetSaving(false);
    }
  }

  const updateActionLabel = updateLabel(updater.state, t, { includeBackgroundDownload: true });
  const updateCheckLabel =
    updater.state.kind === 'checking'
      ? t('update.checking')
      : updater.state.kind === 'latest'
        ? t('update.latest')
        : updater.state.kind === 'error'
          ? t('update.failed')
          : t('menu.checkUpdate');

  return (
    <div className="main-scroll">
      <div className="main-column space-y-5">
        <h1 className="text-lg font-semibold tracking-tight">{t('settings.title')}</h1>

        {/* Appearance, Tier Palette, Language & Station */}
        <div className="card space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[14px] font-medium">{t('theme.label')}</div>
            <div className="seg seg-sm" role="radiogroup" aria-label={t('theme.label')}>
              {(['system', 'light', 'dark'] as ThemeMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={theme === m}
                  className={theme === m ? 'on' : ''}
                  onClick={(e) => handleTheme(m, e)}
                >
                  <Icon
                    name={m === 'system' ? 'monitor' : m === 'light' ? 'sun' : 'moon'}
                    className="mr-1.5 size-3.5"
                  />
                  {t(`theme.${m}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="text-[14px] font-medium">{t('settings.tierThemeLabel')}</div>
            <div className="seg seg-sm flex-wrap" role="radiogroup" aria-label={t('settings.tierThemeLabel')}>
              <button
                type="button"
                role="radio"
                aria-checked={displayTierPref === 'auto'}
                className={displayTierPref === 'auto' ? 'on' : ''}
                onClick={() => setTierPref('auto')}
              >
                {t('settings.tierThemeAuto')}
              </button>
              {CANONICAL_TIERS.map((tier) => {
                const code = normalizeTierCode(tier.code) as TierCode;
                const unlocked =
                  resolvedMember.unlockAllPreviews || tierRank(code) <= tierRank(resolvedMember.effectiveCode);
                const active = unlocked && displayTierPref === code;
                const label = getTierDisplayName(tier, isZh);
                return (
                  <button
                    key={code}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={!unlocked}
                    title={!unlocked ? `${code} · ${label}` : undefined}
                    className={`${active ? 'on' : ''} ${!unlocked ? 'opacity-45 cursor-not-allowed' : ''}`}
                    onClick={() => {
                      if (unlocked) setTierPref(code as TierThemePref);
                    }}
                  >
                    <span className="cb-tier-swatch-dot mr-1.5" data-tier={code} aria-hidden />
                    {label}
                    {!unlocked && <Icon name="lock" className="ml-1 size-3 opacity-70" />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="text-[14px] font-medium">{t('menu.language')}</div>
            <div className="seg seg-sm" role="radiogroup" aria-label={t('menu.language')}>
              {LANGS.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  role="radio"
                  aria-checked={lang === l.id}
                  className={lang === l.id ? 'on' : ''}
                  onClick={() => setLang(l.id as Lang)}
                >
                  {l.name}
                </button>
              ))}
            </div>
          </div>

          {station?.can_switch && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <div className="text-[14px] font-medium">{t('settings.stationLabel')}</div>
              <StationSwitcher
                station={station}
                busy={Boolean(switchingStation)}
                onSwitch={onSwitchStation}
              />
            </div>
          )}
        </div>

        {/* App Version, Idle Auto-Update & Dream Mode */}
        <div className="card space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-[14px] font-medium">{t('settings.versionLabel')}</span>
              {updater.current && (
                <span className="rounded-md bg-[var(--quiet)] px-2 py-0.5 text-xs font-medium tabular-nums text-ink-2">
                  v{updater.current}
                </span>
              )}
            </div>
            {updateActionLabel ? (
              <button
                type="button"
                className="btn btn-primary h-8 px-3.5 text-xs"
                disabled={updater.state.kind === 'installing' || updater.state.kind === 'downloading'}
                onClick={updater.install}
              >
                {updater.state.kind !== 'installing' && updater.state.kind !== 'downloading' && (
                  <span className="update-dot" />
                )}
                {updateActionLabel}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-quiet h-8 px-3.5 text-xs"
                disabled={updater.state.kind === 'checking'}
                title={updater.state.kind === 'error' ? updater.state.message : undefined}
                onClick={updater.check}
              >
                <Icon
                  name="update"
                  className={`size-3.5 ${updater.state.kind === 'checking' ? 'animate-spin' : ''}`}
                />
                {updateCheckLabel}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="text-[14px] font-medium">{t('settings.autoUpdateLabel')}</div>
            <div className="seg seg-sm" role="radiogroup" aria-label={t('settings.autoUpdateLabel')}>
              <button
                type="button"
                role="radio"
                aria-checked={updater.autoUpdate}
                className={updater.autoUpdate ? 'on' : ''}
                onClick={() => updater.setAutoUpdate(true)}
              >
                {t('settings.autoUpdateOn')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!updater.autoUpdate}
                className={!updater.autoUpdate ? 'on' : ''}
                onClick={() => updater.setAutoUpdate(false)}
              >
                {t('settings.autoUpdateOff')}
              </button>
            </div>
          </div>

          {dream && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[14px] font-medium">
                  <Icon name="moon" className="size-3.5 text-ink-2" />
                  <span>{t('settings.dreamModeLabel')}</span>
                </div>
                <p className="mt-0.5 text-xs text-ink-2">{t('settings.dreamModeDesc')}</p>
              </div>
              <div className="seg seg-sm shrink-0" role="radiogroup" aria-label={t('settings.dreamModeLabel')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={dream.dreamEnabled}
                  disabled={dreamSaving}
                  className={dream.dreamEnabled ? 'on' : ''}
                  onClick={() => {
                    if (dream.dreamEnabled || dreamSaving) return;
                    setDreamSaving(true);
                    dream
                      .setDreamEnabled(true)
                      .then(() => onToast(t('memory.dreamSavedOn')))
                      .catch((e) => onToast(errorText(e, t('common.genericError'))))
                      .finally(() => setDreamSaving(false));
                  }}
                >
                  {t('settings.autoUpdateOn')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={!dream.dreamEnabled}
                  disabled={dreamSaving}
                  className={!dream.dreamEnabled ? 'on' : ''}
                  onClick={() => {
                    if (!dream.dreamEnabled || dreamSaving) return;
                    setDreamSaving(true);
                    dream
                      .setDreamEnabled(false)
                      .then(() => onToast(t('memory.dreamSavedOff')))
                      .catch((e) => onToast(errorText(e, t('common.genericError'))))
                      .finally(() => setDreamSaving(false));
                  }}
                >
                  {t('settings.autoUpdateOff')}
                </button>
              </div>
            </div>
          )}

          {backups && backups.count > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <div>
                <div className="text-[14px] font-medium">{t('profile.backupsTitle')}</div>
                <p className="mt-0.5 text-xs text-ink-2">
                  {t('profile.backupsSummary', {
                    count: backups.count,
                    size: formatBytes(backups.total_bytes),
                  })}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-quiet h-8 px-3 text-xs"
                disabled={pruning}
                onClick={() => void handlePruneBackups()}
              >
                {pruning ? t('common.wait') : t('profile.backupsPrune')}
              </button>
            </div>
          )}
        </div>

        {/* Network & Proxy */}
        <div className="card space-y-4 p-5">
          <div className="text-[14px] font-semibold">{t('settings.networkTitle')}</div>
          <div className="grid gap-2" role="radiogroup" aria-label={t('settings.networkTitle')}>
            {(
              [
                { id: 'direct', label: t('settings.networkDirect') },
                { id: 'system', label: t('settings.networkSystem') },
                { id: 'custom', label: t('settings.networkCustom') },
              ] as const
            ).map((opt) => {
              const selected = netMode === opt.id;
              return (
                <label key={opt.id} className={`cb-net-option ${selected ? 'is-on' : ''}`}>
                  <input
                    type="radio"
                    name="cb-network-mode"
                    className="sr-only"
                    value={opt.id}
                    checked={selected}
                    onChange={() => setNetMode(opt.id)}
                  />
                  <span className={`cb-net-radio ${selected ? 'is-on' : ''}`} aria-hidden />
                  <span className="min-w-0 flex-1 text-left text-[13.5px] font-medium text-ink">
                    {opt.label}
                  </span>
                </label>
              );
            })}
          </div>

          {netMode === 'custom' && (
            <div>
              <input
                type="text"
                className="field text-sm"
                value={proxyUrl}
                placeholder={t('settings.networkProxyPlaceholder')}
                onChange={(e) => setProxyUrl(e.target.value)}
              />
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              className="btn btn-primary h-9 px-4 text-xs"
              disabled={netSaving || (netMode === 'custom' && !proxyUrl.trim())}
              onClick={() => void handleSaveNetwork()}
            >
              {netSaving ? t('common.wait') : t('settings.networkSave')}
            </button>
          </div>
        </div>

        {/* Account, Billing & Security Web Handoff */}
        <div className="card flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium">{t('settings.webAccountCardTitle')}</div>
            <p className="mt-0.5 text-xs text-ink-2">{t('settings.webAccountCardDesc')}</p>
          </div>
          <button
            type="button"
            className="btn btn-quiet h-9 shrink-0 px-3.5 text-xs"
            onClick={() =>
              openWebConsole('profile', { publicSettings, user }).catch((e) =>
                onToast(errorText(e, t('common.genericError'))),
              )
            }
          >
            <span>{t('settings.webAccountCardAction')}</span>
            <Icon name="externalLink" className="size-3.5 text-ink-3" />
          </button>
        </div>
      </div>
    </div>
  );
}
