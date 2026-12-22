import { lazy, Suspense, useCallback, useEffect, useState, type MouseEvent } from 'react';
import {
  api,
  errorText,
  isAdmin,
  type MembershipOverdraftStatus,
  type NetworkConfig,
  type PublicSettings,
  type StationInfo,
  type ToolBackupsInfo,
  type User,
  type UserMembershipInfo,
} from '../api';
import { LANGS, useI18n, type Lang } from '../i18n';
import { useTheme, type ThemeMode } from '../theme';
import { Icon, type IconName } from './Icon';
import { Mark } from './Mark';
import { StationSwitcher } from './StationSwitcher';
import { UsageRecordsView } from './UsageRecordsView';

const ProfileSettingsView = lazy(() =>
  import('./ProfileSettingsView').then((m) => ({ default: m.ProfileSettingsView })),
);
const PartnerView = lazy(() => import('./PartnerView').then((m) => ({ default: m.PartnerView })));
const AdminOverview = lazy(() => import('./AdminOverview').then((m) => ({ default: m.AdminOverview })));
const AdminUsers = lazy(() => import('./AdminUsers').then((m) => ({ default: m.AdminUsers })));
const AdminLottery = lazy(() => import('./AdminLottery').then((m) => ({ default: m.AdminLottery })));

export type SettingsSection = 'member' | 'general' | 'network' | 'partner' | 'admin';
type AdminSubTab = 'overview' | 'users' | 'usage' | 'lottery';

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsCenterView({
  user,
  membership,
  station,
  publicSettings,
  switchingStation,
  initialSection = 'member',
  onSwitchStation,
  onRefreshUser,
  onRefreshMembership,
  onOverdraftUpdated,
  onGoRecharge,
  onUseExclusiveGroup,
  onToast,
}: {
  user: User;
  membership: UserMembershipInfo | null;
  station: StationInfo | null;
  publicSettings: PublicSettings | null;
  switchingStation?: boolean;
  initialSection?: SettingsSection;
  onSwitchStation: (target: 'global' | 'cn') => void;
  onRefreshUser: () => Promise<void> | void;
  onRefreshMembership: () => Promise<void> | void;
  onOverdraftUpdated?: (next: MembershipOverdraftStatus) => void;
  onGoRecharge: () => void;
  onUseExclusiveGroup: (groupId: number) => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang, setLang } = useI18n();
  const { mode: theme, setMode: setThemeMode } = useTheme();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [adminTab, setAdminTab] = useState<AdminSubTab>('overview');
  const [userFocus, setUserFocus] = useState<{ id: number; email: string } | null>(null);

  // Backups & Network config state
  const [backups, setBackups] = useState<ToolBackupsInfo | null>(null);
  const [pruning, setPruning] = useState(false);
  const [netMode, setNetMode] = useState<NetworkConfig['mode']>('system');
  const [proxyUrl, setProxyUrl] = useState('');
  const [netSaving, setNetSaving] = useState(false);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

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

  const navItems: { id: SettingsSection; icon?: IconName; brandMark?: boolean; label: string; show: boolean }[] = [
    { id: 'member', brandMark: true, label: t('settings.tabMember'), show: true },
    { id: 'general', icon: 'sliders', label: t('settings.tabGeneral'), show: true },
    { id: 'network', icon: 'network', label: t('settings.tabNetwork'), show: true },
    { id: 'partner', icon: 'shield', label: t('settings.tabPartner'), show: Boolean(user.is_partner) },
    { id: 'admin', icon: 'adminConsole', label: t('settings.tabAdmin'), show: isAdmin(user) },
  ];

  return (
    <div className="cb-settings-shell">
      {/* Mira-style Categorized Settings Navigation */}
      <aside className="cb-settings-nav">
        <h2 className="px-2.5 pb-2 text-xs font-semibold uppercase tracking-wider text-ink-3">
          {t('settings.title')}
        </h2>
        <div className="grid gap-0.5">
          {navItems
            .filter((x) => x.show)
            .map((item) => (
              <button
                key={item.id}
                type="button"
                className={`cb-settings-tab ${section === item.id ? 'on' : ''}`}
                onClick={() => setSection(item.id)}
              >
                {item.brandMark ? (
                  <span className="grid size-4 shrink-0 place-items-center">
                    <Mark className="h-[11.5px]" />
                  </span>
                ) : (
                  item.icon && <Icon name={item.icon} className="size-4" />
                )}
                <span>{item.label}</span>
              </button>
            ))}
        </div>
      </aside>

      {/* Settings Content Area */}
      <div className="cb-settings-content">
        {section === 'member' ? (
          <Suspense fallback={<div className="main-scroll" />}>
            <ProfileSettingsView
              user={user}
              membership={membership}
              station={station}
              publicSettings={publicSettings}
              switchingStation={switchingStation}
              onSwitchStation={onSwitchStation}
              onRefreshUser={onRefreshUser}
              onRefreshMembership={onRefreshMembership}
              onOverdraftUpdated={onOverdraftUpdated}
              onGoRecharge={onGoRecharge}
              onUseExclusiveGroup={onUseExclusiveGroup}
              onToast={onToast}
            />
          </Suspense>
        ) : section === 'general' ? (
          <div className="main-scroll">
            <div className="main-column space-y-4">
              <h1 className="text-lg font-semibold tracking-tight">{t('settings.generalTitle')}</h1>

              {/* Appearance & Language */}
              <div className="card space-y-4 p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium">{t('theme.label')}</div>
                  </div>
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
                  <div className="flex items-center gap-2 text-[14px] font-medium">
                    <span>{t('menu.language')}</span>
                    <span className="text-xs font-normal text-ink-3">Language</span>
                  </div>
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
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-medium">{t('settings.stationLabel')}</div>
                      <p className="mt-0.5 text-xs text-ink-3">{t('settings.stationDefaultHint')}</p>
                    </div>
                    <StationSwitcher
                      station={station}
                      busy={Boolean(switchingStation)}
                      onSwitch={onSwitchStation}
                    />
                  </div>
                )}
              </div>

              {/* Local Tool Config Backups */}
              <div className="card flex flex-wrap items-center justify-between gap-3 p-5">
                <div>
                  <div className="text-[14px] font-medium">{t('profile.backupsTitle')}</div>
                  <p className="mt-0.5 text-xs text-ink-2">
                    {backups
                      ? t('profile.backupsSummary', {
                          count: backups.count,
                          size: formatBytes(backups.total_bytes),
                        })
                      : '—'}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-quiet h-9 px-3.5 text-xs"
                  disabled={pruning || !backups || backups.count === 0}
                  onClick={() => void handlePruneBackups()}
                >
                  {pruning ? t('common.wait') : t('profile.backupsPrune')}
                </button>
              </div>
            </div>
          </div>
        ) : section === 'network' ? (
          <div className="main-scroll">
            <div className="main-column space-y-4">
              <div>
                <h1 className="text-lg font-semibold tracking-tight">{t('settings.networkTitle')}</h1>
                <p className="mt-1 text-[13px] text-ink-2">{t('settings.networkDesc')}</p>
              </div>

              <div className="card space-y-4 p-5">
                <div className="grid gap-2.5" role="radiogroup" aria-label={t('settings.networkTitle')}>
                  {(
                    [
                      { id: 'direct', label: t('settings.networkDirect'), desc: t('settings.networkDirectDesc') },
                      { id: 'system', label: t('settings.networkSystem'), desc: t('settings.networkSystemDesc') },
                      { id: 'custom', label: t('settings.networkCustom'), desc: t('settings.networkCustomDesc') },
                    ] as const
                  ).map((opt) => {
                    const selected = netMode === opt.id;
                    return (
                      <label
                        key={opt.id}
                        className={`cb-net-option ${selected ? 'is-on' : ''}`}
                      >
                        <input
                          type="radio"
                          name="cb-network-mode"
                          className="sr-only"
                          value={opt.id}
                          checked={selected}
                          onChange={() => setNetMode(opt.id)}
                        />
                        <span className={`cb-net-radio ${selected ? 'is-on' : ''}`} aria-hidden />
                        <span className="min-w-0 flex-1 text-left">
                          <span className="block text-[13.5px] font-medium text-ink">{opt.label}</span>
                          <span className="mt-0.5 block text-xs text-ink-3">{opt.desc}</span>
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
            </div>
          </div>
        ) : section === 'partner' && user.is_partner ? (
          <Suspense fallback={<div className="main-scroll" />}>
            <PartnerView onToast={onToast} />
          </Suspense>
        ) : section === 'admin' && isAdmin(user) ? (
          <div className="cb-hub-shell">
            <div className="cb-hub-topbar">
              <div className="cb-hub-topbar-inner">
                <div className="seg seg-sm">
                  <button
                    type="button"
                    className={adminTab === 'overview' ? 'on' : ''}
                    onClick={() => setAdminTab('overview')}
                  >
                    {t('nav.adminOverview')}
                  </button>
                  <button
                    type="button"
                    className={adminTab === 'users' ? 'on' : ''}
                    onClick={() => {
                      setUserFocus(null);
                      setAdminTab('users');
                    }}
                  >
                    {t('nav.adminUsers')}
                  </button>
                  <button
                    type="button"
                    className={adminTab === 'usage' ? 'on' : ''}
                    onClick={() => setAdminTab('usage')}
                  >
                    {t('nav.adminUsage')}
                  </button>
                  <button
                    type="button"
                    className={adminTab === 'lottery' ? 'on' : ''}
                    onClick={() => setAdminTab('lottery')}
                  >
                    {t('nav.adminLottery')}
                  </button>
                </div>
              </div>
            </div>
            <div className="cb-hub-content">
              <Suspense fallback={<div className="main-scroll" />}>
                {adminTab === 'overview' ? (
                  <AdminOverview
                    onOpenUser={(u) => {
                      setUserFocus(u);
                      setAdminTab('users');
                    }}
                    onOpenLottery={() => setAdminTab('lottery')}
                  />
                ) : adminTab === 'users' ? (
                  <AdminUsers key={userFocus?.id ?? 'all'} focus={userFocus} onToast={onToast} />
                ) : adminTab === 'usage' ? (
                  <UsageRecordsView admin />
                ) : (
                  <AdminLottery
                    onOpenUser={(u) => {
                      setUserFocus(u);
                      setAdminTab('users');
                    }}
                    onToast={onToast}
                  />
                )}
              </Suspense>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
