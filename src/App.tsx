import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  displayName,
  errorText,
  type ApiKey,
  type PublicSettings,
  type PublicStatusLevel,
  type PublicStatusV2,
  type SavedAccount,
  type StationInfo,
  type User,
  type UserMembershipInfo,
} from './api';
import { newestFirst } from './announcements';
import { About } from './components/About';
import { AccountMenu } from './components/AccountMenu';
import { AnnouncementDialog } from './components/AnnouncementDialog';
import { Icon, type IconName } from './components/Icon';
import { KeysView } from './components/KeysView';
import { Login } from './components/Login';
import { Mark } from './components/Mark';
import { OmniKeyBanner } from './components/OmniKeyBanner';
import { SettingsCenterView } from './components/SettingsCenterView';
import { StationSwitcher } from './components/StationSwitcher';
import { TaskList } from './components/TaskList';
import { TaskSearch } from './components/TaskSearch';
import { UpdateButton } from './components/UpdateButton';
import { UsageView } from './components/UsageView';
import { WorkbenchView } from './components/WorkbenchView';
import { dollarsGrouped } from './format';
import { useI18n } from './i18n';
import { resolveDisplayMembership } from './membership';
import { LatestSeqGuard, runScopedLatestRefresh } from './paymentAccess';
import { useTierTheme } from './theme';
import { useUpdater } from './update';
import { useAgent } from './useAgent';
import { useAnnouncements } from './useAnnouncements';
import { useDreamMode } from './useDreamMode';
import { openWebConsole } from './webConsole';

const RAIL_KEY = 'cloudborne.sidebar.rail';
const MOD = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function saveFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* choice not persisted */
  }
}

function normalizeStatusLevel(value: string | null | undefined): PublicStatusLevel {
  if (value === 'disrupted') return 'disrupted';
  if (value === 'degraded') return 'degraded';
  return 'operational';
}

function ViewFallback() {
  return (
    <div className="main-scroll">
      <div className="main-column grid gap-3">
        <div className="cb-sk-bone h-10 w-60" />
        <div className="cb-sk-bone h-32 w-full" />
        <div className="cb-sk-bone h-32 w-full" />
      </div>
    </div>
  );
}

function NavButton({
  icon,
  label,
  hint,
  rail,
  selected,
  onClick,
  children,
}: {
  icon: IconName;
  label: string;
  hint?: string;
  rail: boolean;
  selected: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      className={`nav-item ${selected ? 'selected' : ''}`}
      title={hint ? `${label} (${hint})` : rail ? label : undefined}
      aria-label={rail ? label : undefined}
      onClick={onClick}
    >
      <Icon name={icon} className="size-[17px]" />
      <span className="nav-label">{label}</span>
      {children}
    </button>
  );
}

type View = 'task' | 'usage' | 'keys' | 'settings';

export function App() {
  const { t, lang } = useI18n();

  const [station, setStation] = useState<StationInfo | null>(null);
  const [switchingStation, setSwitchingStation] = useState(false);
  const [publicSettings, setPublicSettings] = useState<PublicSettings | null>(null);
  const [membership, setMembership] = useState<UserMembershipInfo | null>(null);

  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [statusV2, setStatusV2] = useState<PublicStatusV2 | null>(null);
  const [toast, setToast] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [about, setAbout] = useState(false);

  const [view, setView] = useState<View>('task');

  const [accounts, setAccounts] = useState<SavedAccount[]>([]);
  const [passkeyEnabled, setPasskeyEnabled] = useState(false);
  const [authCapsReachable, setAuthCapsReachable] = useState(true);
  const [regionBlocked, setRegionBlocked] = useState(false);

  const [adding, setAdding] = useState(false);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const [prefill, setPrefill] = useState('');
  const [loginOpts, setLoginOpts] = useState<{ form?: boolean; twoFactor?: string; notice?: string }>({});

  const stationKey = station?.id ?? 'cn';
  const accountScopeKey = user ? `${stationKey}:${user.id}` : null;
  const agent = useAgent(lang, accountScopeKey);
  const dream = useDreamMode({
    accountScopeKey,
    workdir: agent.workdir,
    model: agent.model,
    lang,
    busy: agent.hasActiveWork || switchingStation || adding || memoryModalOpen,
  });
  const updater = useUpdater({
    busy: agent.hasActiveWork || switchingStation || adding || dream.dreamRunning,
  });
  const { setViewing, select: selectTask } = agent;

  const newTask = useCallback(() => {
    void selectTask(null);
    setView('task');
  }, [selectTask]);

  useEffect(() => setViewing(view === 'task' ? agent.currentId : null), [view, agent.currentId, setViewing]);

  const [rail, setRail] = useState(() => readFlag(RAIL_KEY));
  const [searching, setSearching] = useState(false);
  const toggleRail = useCallback(() => {
    setRail((r) => {
      saveFlag(RAIL_KEY, !r);
      return !r;
    });
  }, []);

  useEffect(() => {
    if (!user) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'n') newTask();
      else if (k === 'k') setSearching((s) => !s);
      else if (k === 'b') toggleRail();
      else return;
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [user, newTask, toggleRail]);

  const gen = useRef(0);
  const meFetchGuard = useRef(new LatestSeqGuard());
  const membershipFetchGuard = useRef(new LatestSeqGuard());

  const loadKeys = useCallback(async () => {
    const g = gen.current;
    try {
      const list = await api.keys();
      if (g === gen.current) setKeys(list);
    } catch {
      /* keys remain as-is */
    }
  }, []);

  const loadStatusSummary = useCallback(() => {
    const g = gen.current;
    api
      .serviceStatusV2()
      .then((data) => {
        if (g !== gen.current) return;
        setStatusV2({
          overall: normalizeStatusLevel(data.overall),
          updated_at: data.updated_at || '',
          providers: (data.providers ?? []).map((p) => ({
            provider: p.provider,
            status: normalizeStatusLevel(p.status),
            slots: (p.slots ?? []).map((s) => ({
              bucket_start: s.bucket_start,
              status: normalizeStatusLevel(s.status),
            })),
          })),
        });
      })
      .catch(() => {});
  }, []);

  const loadAccounts = useCallback(() => {
    api.accounts().then(setAccounts, () => {});
  }, []);

  const loadStationAndSettings = useCallback(async () => {
    const g = gen.current;
    const [stRes, psRes] = await Promise.allSettled([api.stationGet(), api.publicSettings()]);
    if (g !== gen.current) return;
    if (stRes.status === 'fulfilled') setStation(stRes.value);
    if (psRes.status === 'fulfilled') {
      const ps = psRes.value;
      setPublicSettings(ps);
      setStation(ps.station);
      setAuthCapsReachable(ps.reachable);
      setRegionBlocked(Boolean(ps.region_blocked));
      if (ps.reachable) setPasskeyEnabled(ps.passkey_enabled === true);
    }
  }, []);

  const loadAuthCapabilities = useCallback(() => {
    const g = gen.current;
    api
      .publicSettings()
      .then((ps) => {
        if (g !== gen.current) return;
        setPublicSettings(ps);
        setStation(ps.station);
        setAuthCapsReachable(ps.reachable === true);
        setRegionBlocked(Boolean(ps.region_blocked));
        if (ps.reachable) setPasskeyEnabled(ps.passkey_enabled === true);
      })
      .catch(() => {
        if (g !== gen.current) return;
        api
          .authCapabilities()
          .then((cap) => {
            if (g !== gen.current) return;
            setAuthCapsReachable(cap.reachable === true);
            setRegionBlocked(Boolean(cap.region_blocked));
            if (cap.station) setStation(cap.station);
            if (cap.reachable) setPasskeyEnabled(cap.passkey_enabled === true);
          })
          .catch(() => {
            if (g !== gen.current) return;
            setAuthCapsReachable(false);
          });
      });
  }, []);

  const loadMembership = useCallback((forUserId?: number, forStation?: string) => {
    const g = gen.current;
    const expectedScope = forUserId != null ? `${forStation ?? 'cn'}:${forUserId}` : null;
    const seq = membershipFetchGuard.current.next();
    return api
      .membershipInfo()
      .then((info) => {
        if (g !== gen.current || !membershipFetchGuard.current.isLatest(seq)) return;
        if (expectedScope !== null && activeScopeRef.current !== null && activeScopeRef.current !== expectedScope) return;
        setMembership(info);
      })
      .catch(() => {
        if (g === gen.current && membershipFetchGuard.current.isLatest(seq)) {
          setMembership((prev) => prev);
        }
      });
  }, []);

  const enter = useCallback(
    (u: User | null, overrideStation?: string) => {
      gen.current++;
      meFetchGuard.current.invalidate();
      membershipFetchGuard.current.invalidate();
      setUser(u);
      setView('task');
      setKeys([]);
      setStatusV2(null);
      setMembership(null);
      setAdding(false);
      setPrefill('');
      setLoginOpts({});
      if (u) {
        void loadKeys();
        loadStatusSummary();
        loadMembership(u.id, overrideStation ?? stationKey);
      } else {
        loadAuthCapabilities();
      }
      loadAccounts();
    },
    [loadKeys, loadStatusSummary, loadMembership, loadAccounts, loadAuthCapabilities, stationKey],
  );

  const handleSwitchStation = useCallback(
    async (target: 'global' | 'cn') => {
      if (switchingStation) return;
      gen.current++;
      setSwitchingStation(true);
      try {
        const res = await api.stationSwitch(target);
        const ps = await api.publicSettings().catch(() => null);
        setStation(ps?.station ?? res.station);
        if (ps) {
          setPublicSettings(ps);
          setAuthCapsReachable(ps.reachable);
          setRegionBlocked(Boolean(ps.region_blocked));
          if (ps.reachable) setPasskeyEnabled(ps.passkey_enabled === true);
        } else {
          setPublicSettings(null);
          setAuthCapsReachable(false);
          setRegionBlocked(false);
        }
        setAccounts(res.accounts);
        enter(res.user, (ps?.station ?? res.station).id);
        setToast(t('station.switched', { station: target === 'cn' ? t('station.cn') : t('station.global') }));
      } catch (e) {
        setToast(errorText(e, t('common.genericError')));
      } finally {
        setSwitchingStation(false);
      }
    },
    [switchingStation, enter, t],
  );

  const switchTo = useCallback(
    async (a: SavedAccount) => {
      if (!a.signed_in && !a.has_password) {
        setPrefill(a.email);
        setLoginOpts({});
        setAdding(true);
        return;
      }
      const r = await api.switchAccount(a.user_id);
      if (r.kind === 'done') enter(r.user);
      else if (r.kind === 'two_factor') {
        setPrefill(a.email);
        setLoginOpts({ twoFactor: r.email_masked });
        setAdding(true);
      } else {
        setPrefill(r.email);
        setLoginOpts(a.has_password ? { notice: t('login.passwordChanged', { email: r.email }) } : {});
        setAdding(true);
        loadAccounts();
      }
    },
    [enter, loadAccounts, t],
  );

  const removeAccount = useCallback(
    async (a: SavedAccount) => {
      try {
        const next = await api.removeAccount(a.user_id);
        if (a.active) enter(next);
        else loadAccounts();
      } catch (e) {
        setToast(errorText(e, t('common.genericError')));
      }
    },
    [enter, loadAccounts, t],
  );

  const addAccount = useCallback(() => {
    api.addAccountBegin().then(setAccounts, () => {});
    loadAuthCapabilities();
    setPrefill('');
    setLoginOpts({ form: true });
    setAdding(true);
  }, [loadAuthCapabilities]);

  const refresh = useCallback(async () => {
    const g = gen.current;
    const seq = meFetchGuard.current.next();
    setRefreshing(true);
    try {
      const [u] = await Promise.all([api.me(), loadKeys(), loadStationAndSettings()]);
      if (g !== gen.current || !meFetchGuard.current.isLatest(seq)) return;
      if (u?.id !== user?.id) {
        enter(u);
        return;
      }
      setUser(u);
      if (u) {
        loadStatusSummary();
        loadMembership(u.id, stationKey);
      }
    } catch (e) {
      if (g === gen.current) setToast(errorText(e, t('common.genericError')));
    } finally {
      setRefreshing(false);
    }
  }, [loadKeys, loadStatusSummary, loadStationAndSettings, loadMembership, enter, user?.id, stationKey, t]);

  useEffect(() => {
    let stop = false;
    (async () => {
      let currentStationId = 'cn';
      try {
        const ps = await api.publicSettings();
        if (!stop) {
          setPublicSettings(ps);
          setStation(ps.station);
          currentStationId = ps.station.id;
          setAuthCapsReachable(ps.reachable);
          setRegionBlocked(Boolean(ps.region_blocked));
          if (ps.reachable) setPasskeyEnabled(ps.passkey_enabled === true);
        }
      } catch {
        const st = await api.stationGet().catch(() => null);
        if (st && !stop) {
          setStation(st);
          currentStationId = st.id;
        }
      }

      for (let wait = 1000; !stop; wait = Math.min(wait * 2, 15000)) {
        try {
          const u = await api.me();
          const list = await api.accounts().catch(() => [] as SavedAccount[]);
          if (stop) return;
          setAccounts(list);
          const lapsed = !u && list.find((a) => a.active && !a.signed_in && !a.has_password);
          if (lapsed) setPrefill(lapsed.email);
          setUser(u);
          if (u) {
            void loadKeys();
            loadStatusSummary();
            loadMembership(u.id, currentStationId);
          }
          return;
        } catch {
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const uid = user?.id;
  const activeScopeRef = useRef<string | null>(accountScopeKey);
  activeScopeRef.current = accountScopeKey;
  const sessionGen = gen.current;

  const refetchMeAndMembership = useCallback(async () => {
    try {
      await runScopedLatestRefresh({
        capturedGen: sessionGen,
        capturedScope: accountScopeKey,
        getCurrentGen: () => gen.current,
        getCurrentScope: () => activeScopeRef.current,
        guard: meFetchGuard.current,
        fetcher: () => api.me(),
        onCommit: (u) => {
          if (u && u.id === uid) {
            setUser(u);
            loadMembership(u.id, stationKey);
          }
        },
      });
    } catch {
      /* ignore transient refresh failure */
    }
  }, [uid, sessionGen, accountScopeKey, loadMembership, stationKey]);

  // Silently sync read-only balance right after an active CB Code turn finishes.
  const prevBusyRef = useRef(agent.hasActiveWork);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = agent.hasActiveWork;
    if (wasBusy && !agent.hasActiveWork && uid != null) {
      void refetchMeAndMembership();
    }
  }, [agent.hasActiveWork, uid, refetchMeAndMembership]);

  const ann = useAnnouncements(switchingStation ? null : accountScopeKey);
  const [annOpen, setAnnOpen] = useState(false);
  const { load: loadAnnouncements } = ann;
  useEffect(() => {
    loadAnnouncements();
  }, [view, loadAnnouncements]);

  const annPopup = ann.popup.length > 0;
  const closeAnnouncements = useCallback(() => {
    if (annPopup) ann.dismissPopup();
    setAnnOpen(false);
  }, [annPopup, ann.dismissPopup]);

  const openWebTopUp = useCallback(() => {
    if (switchingStation) return;
    openWebConsole('wallet', { publicSettings, user }).catch((e) =>
      setToast(errorText(e, t('common.genericError'))),
    );
  }, [switchingStation, publicSettings, user, t]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    const onLoginScreen = user === null || adding;
    if (!onLoginScreen || authCapsReachable) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 3000;
    const retry = () => {
      api
        .publicSettings()
        .then((ps) => {
          if (cancelled) return;
          setPublicSettings(ps);
          setStation(ps.station);
          setRegionBlocked(Boolean(ps.region_blocked));
          if (ps.reachable) {
            setAuthCapsReachable(true);
            setPasskeyEnabled(ps.passkey_enabled === true);
          } else {
            timer = setTimeout(retry, delay);
            delay = Math.min(delay * 2, 15000);
          }
        })
        .catch(() => {
          if (cancelled) return;
          timer = setTimeout(retry, delay);
          delay = Math.min(delay * 2, 15000);
        });
    };
    timer = setTimeout(retry, delay);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [user, adding, authCapsReachable]);

  const isCnStation = Boolean(publicSettings?.balance_synced_from_primary || station?.id === 'cn');
  const activeAuthScope = user && !adding ? accountScopeKey : null;
  const resolvedMember = useMemo(
    () => resolveDisplayMembership(user ? membership : null, user?.role),
    [user, membership],
  );
  useTierTheme(activeAuthScope, resolvedMember.effectiveCode, resolvedMember.unlockAllPreviews);

  if (user === undefined) return <div className="h-full" data-tauri-drag-region />;
  if (user === null || adding)
    return (
      <Login
        key={`${stationKey}|${prefill}|${loginOpts.twoFactor ?? ''}|${loginOpts.notice ?? ''}|${loginOpts.form ? 1 : 0}`}
        update={<UpdateButton updater={updater} />}
        station={station}
        switchingStation={switchingStation}
        regionBlocked={regionBlocked}
        onSwitchStation={handleSwitchStation}
        accounts={accounts.filter((a) => !(user && a.user_id === user.id))}
        prefill={prefill}
        form={loginOpts.form}
        twoFactorFor={loginOpts.twoFactor ?? null}
        notice={loginOpts.notice}
        passkeyEnabled={passkeyEnabled}
        onSwitch={switchTo}
        onRemove={removeAccount}
        onBack={
          user
            ? () => {
                setAdding(false);
                setPrefill('');
                setLoginOpts({});
              }
            : undefined
        }
        onDone={(u) => enter(u)}
      />
    );

  const healthAlert =
    statusV2?.overall === 'disrupted'
      ? 'is-disrupted'
      : statusV2?.overall === 'degraded'
        ? 'is-degraded'
        : null;

  return (
    <div className={`workspace ${rail ? 'rail' : ''}`}>
      <div className="drag-strip" data-tauri-drag-region />

      <aside className={`sidebar ${rail ? 'collapsed' : ''}`}>
        <div className="sidebar-brand" data-tauri-drag-region>
          <Mark className="h-[18px]" />
          <span>Cloudborne</span>
          <button
            className="sidebar-toggle sidebar-bell"
            title={t('ann.title')}
            aria-label={ann.unread > 0 ? t('ann.titleUnread', { n: ann.unread }) : t('ann.title')}
            onClick={() => {
              setAnnOpen(true);
              loadAnnouncements();
            }}
          >
            <Icon name="bell" className="size-[17px]" />
            {ann.unread > 0 && <span className="bell-dot" aria-hidden />}
          </button>
          <button
            className="sidebar-toggle"
            title={`${t(rail ? 'nav.expand' : 'nav.collapse')} (${MOD}B)`}
            aria-label={t(rail ? 'nav.expand' : 'nav.collapse')}
            aria-expanded={!rail}
            onClick={toggleRail}
          >
            <Icon name="sidebar" className="size-[17px]" />
          </button>
        </div>

        {!rail && station?.can_switch && (
          <div className="px-2.5">
            <StationSwitcher station={station} busy={switchingStation} variant="sidebar" onSwitch={handleSwitchStation} />
          </div>
        )}

        {/* Primary CB Code Action */}
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <NavButton
              icon="newTask"
              label={t('nav.workbench')}
              hint={`${MOD}N`}
              rail={rail}
              selected={view === 'task' && !agent.currentId}
              onClick={newTask}
            />
          </div>
          {!rail && (
            <button
              type="button"
              className="sidebar-toggle"
              title={`${t('nav.search')} (${MOD}K)`}
              aria-label={t('nav.search')}
              onClick={() => setSearching(true)}
            >
              <Icon name="search" className="size-4" />
            </button>
          )}
        </div>

        {/* Multi-Agent Project & Session Orchestration List */}
        {!rail && (
          <TaskList
            agent={agent}
            active={view === 'task' ? agent.currentId : null}
            onOpen={(id) => {
              void agent.select(id);
              setView('task');
            }}
            onOpenSplit={(id) => {
              void agent.selectSplit(id);
              setView('task');
            }}
            onToast={setToast}
          />
        )}

        {/* Compact Utility Navigation & Read-Only Account Footer */}
        <div className="cb-sidebar-bottom">
          <nav className="cb-sidebar-util-nav" aria-label={t('nav.main')}>
            <NavButton
              icon="chart"
              label={t('nav.usageCache')}
              rail={rail}
              selected={view === 'usage'}
              onClick={() => setView('usage')}
            >
              {healthAlert && <span className={`cb-nav-health-dot ${healthAlert}`} aria-hidden />}
            </NavButton>
            <NavButton
              icon="key"
              label={t('nav.apiKeys')}
              rail={rail}
              selected={view === 'keys'}
              onClick={() => setView('keys')}
            />
            <NavButton
              icon="settings"
              label={t('nav.settings')}
              rail={rail}
              selected={view === 'settings'}
              onClick={() => setView('settings')}
            />
          </nav>

          <div className="sidebar-footer">
            {!rail && (
              <div className="cb-sidebar-balance">
                <div className="cb-sidebar-balance-head">
                  <span className="cb-sidebar-balance-label">{t('sidebar.balance')}</span>
                  <button
                    type="button"
                    className="cb-sidebar-topup-btn"
                    disabled={switchingStation}
                    onClick={openWebTopUp}
                  >
                    <span>{t('sidebar.topUpWeb')}</span>
                    <Icon name="externalLink" className="size-2.5" />
                  </button>
                </div>
                <div className="cb-sidebar-balance-body">
                  <strong
                    className={`cb-sidebar-balance-val ${user.balance < 0 ? 'is-neg' : ''}`}
                    title={dollarsGrouped(user.balance)}
                  >
                    {dollarsGrouped(user.balance)}
                  </strong>
                  <button
                    type="button"
                    className="cb-sidebar-balance-refresh"
                    title={t('home.refresh')}
                    aria-label={t('home.refresh')}
                    disabled={refreshing}
                    onClick={() => void refresh()}
                  >
                    <Icon name="refresh" className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>
            )}

            <AccountMenu
              user={user}
              accounts={accounts}
              updater={updater}
              membership={membership}
              publicSettings={publicSettings}
              switchingStation={switchingStation}
              onToast={setToast}
              onAbout={() => setAbout(true)}
              onSwitch={(a) => switchTo(a).catch((e) => setToast(errorText(e, t('common.genericError'))))}
              onRemove={removeAccount}
              onAdd={addAccount}
              onLogout={async () => {
                const next = await api.logout().catch(() => null);
                setAccounts(await api.accounts().catch(() => accounts));
                enter(next);
              }}
            />
          </div>
        </div>
      </aside>

      <main
        key={`${stationKey}:${user.id}`}
        className={`main-pane ${view === 'task' && agent.current?.turns.length ? 'in-session' : ''}`}
      >
        <div className="aurora-header" aria-hidden />
        {switchingStation ? (
          <div className="main-scroll">
            <div className="main-column grid gap-3 py-12 text-center">
              <Icon name="refresh" className="mx-auto size-5 animate-spin text-ink-3" />
              <p className="text-sm text-ink-2">{t('station.switching')}</p>
            </div>
          </div>
        ) : (
          <Suspense fallback={<ViewFallback />}>
            {view === 'task' ? (
              <WorkbenchView
                key={agent.currentId ?? 'new'}
                agent={agent}
                userName={displayName(user)}
                updater={updater}
                dream={dream}
                isCnStation={isCnStation}
                onMemoryOpenChange={setMemoryModalOpen}
                onSignIn={() => {
                  setPrefill(user.email);
                  setLoginOpts({});
                  setAdding(true);
                }}
                onToast={setToast}
              />
            ) : view === 'keys' ? (
              <KeysView
                user={user}
                membership={membership}
                publicSettings={publicSettings}
                onUpgrade={openWebTopUp}
                onToast={setToast}
                headerSlot={
                  <div className="mb-4">
                    <OmniKeyBanner
                      user={user}
                      membership={membership}
                      keys={keys}
                      isCnStation={isCnStation}
                      onKeysChanged={loadKeys}
                      onUpgrade={openWebTopUp}
                      onToast={setToast}
                    />
                  </div>
                }
                onAfterChange={loadKeys}
              />
            ) : view === 'usage' ? (
              <UsageView
                user={user}
                membership={membership}
                publicSettings={publicSettings}
                onOpenWebBilling={openWebTopUp}
                onToast={setToast}
              />
            ) : (
              <SettingsCenterView
                scopeKey={accountScopeKey}
                user={user}
                membership={membership}
                station={station}
                publicSettings={publicSettings}
                switchingStation={switchingStation}
                updater={updater}
                dream={dream}
                onSwitchStation={(target) => void handleSwitchStation(target)}
                onToast={setToast}
              />
            )}
          </Suspense>
        )}
      </main>

      {toast && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-6">
          <div key={toast} className="toast toast-in">
            {toast}
          </div>
        </div>
      )}

      {searching && (
        <TaskSearch
          recent={[
            ...agent.summaries.filter((x) => !x.archived && x.pinned),
            ...agent.summaries.filter((x) => !x.archived && !x.pinned),
          ].slice(0, 8)}
          onOpen={(id) => {
            void agent.select(id);
            setView('task');
          }}
          onClose={() => setSearching(false)}
        />
      )}

      {about && <About version={updater.current} station={station} publicSettings={publicSettings} onClose={() => setAbout(false)} />}

      {updater.autoApplying && <div className="fixed inset-0 z-[90] cursor-progress" aria-hidden />}

      <AnnouncementDialog
        open={annOpen || annPopup}
        items={ann.items}
        startId={annPopup ? newestFirst(ann.popup)[0].id : null}
        onClose={closeAnnouncements}
        onView={(id) => ann.markRead(id).catch(() => {})}
        onReadAll={() => ann.markAllRead().catch((e) => setToast(errorText(e, t('common.genericError'))))}
      />
    </div>
  );
}
