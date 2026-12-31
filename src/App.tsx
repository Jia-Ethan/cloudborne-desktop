import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  displayName,
  errorText,
  type ApiKey,
  type LotteryStatus,
  type MembershipOverdraftStatus,
  type PublicSettings,
  type PublicStatusLevel,
  type PublicStatusV2,
  type Rates,
  type SavedAccount,
  type StationInfo,
  type ToolId,
  type ToolStatus,
  type User,
  type UserMembershipInfo,
} from './api';
import { newestFirst } from './announcements';
import { About } from './components/About';
import { AccountMenu } from './components/AccountMenu';
import { AgentHubView, type AgentHubTab } from './components/AgentHubView';
import { AnnouncementDialog } from './components/AnnouncementDialog';
import { HomeHubView } from './components/HomeHubView';
import { Icon, type IconName } from './components/Icon';
import { Login } from './components/Login';
import { Mark } from './components/Mark';
import { MemberTierUpgradeModal } from './components/MemberTierUpgradeModal';
import { SettingsCenterView, type SettingsSection } from './components/SettingsCenterView';
import { StationSwitcher } from './components/StationSwitcher';
import { TaskList } from './components/TaskList';
import { TaskSearch } from './components/TaskSearch';
import { UpdateButton } from './components/UpdateButton';
import type { WalletTab } from './components/WalletView';
import { WalletUsageHubView, type WalletUsageSection } from './components/WalletUsageHubView';
import { WorkbenchView } from './components/WorkbenchView';
import { useI18n } from './i18n';
import {
  canDisplayMembershipCard,
  formatMembershipDiscount,
  getTierDisplayName,
  isMembershipActive,
  normalizeTierCode,
  resolveDisplayMembership,
  tierRank,
} from './membership';
import { LatestSeqGuard, canUseOnlineTopup, runScopedLatestRefresh } from './paymentAccess';
import { useTierTheme } from './theme';
import { useUpdater } from './update';
import { useAgent } from './useAgent';
import { useAnnouncements } from './useAnnouncements';
import { useDreamMode } from './useDreamMode';

const LotteryView = lazy(() => import('./components/LotteryView').then((m) => ({ default: m.LotteryView })));

const RAIL_KEY = 'cloudborne.sidebar.rail';
const MOD = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';

// Tools targeting overseas-only upstreams; hidden on CN domestic station.
const OVERSEAS_ONLY_TOOLS = new Set<ToolId>(['codex', 'claude', 'antigravity', 'grok']);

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

function tierSeenKey(stationId: string, userId: number): string {
  return `cloudborne.tier.seen.${stationId}.${userId}`;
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

type View = 'home' | 'task' | 'agentHub' | 'walletUsage' | 'settings' | 'lottery';

export function App() {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');

  const [station, setStation] = useState<StationInfo | null>(null);
  const [switchingStation, setSwitchingStation] = useState(false);
  const [publicSettings, setPublicSettings] = useState<PublicSettings | null>(null);
  const [membership, setMembership] = useState<UserMembershipInfo | null>(null);
  const [celebrateMembership, setCelebrateMembership] = useState<UserMembershipInfo | null>(null);

  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [tools, setTools] = useState<ToolStatus[]>([]);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [statusV2, setStatusV2] = useState<PublicStatusV2 | null>(null);
  const [rates, setRates] = useState<Rates | null>(null);
  const [toast, setToast] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [about, setAbout] = useState(false);

  const [view, setView] = useState<View>('task');
  const [agentHubTab, setAgentHubTab] = useState<AgentHubTab>('keys');
  const [walletUsageSection, setWalletUsageSection] = useState<WalletUsageSection>('wallet');
  const [walletInitialTab, setWalletInitialTab] = useState<WalletTab | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('member');
  const [keysInitialGroupId, setKeysInitialGroupId] = useState<number | null>(null);

  const [lotteryOn, setLotteryOn] = useState(false);
  const [chests, setChests] = useState(0);
  const [reconciledLottery, setReconciledLottery] = useState<{ seq: number; status: LotteryStatus } | null>(null);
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
  const lotteryFetchGuard = useRef(new LatestSeqGuard());
  const membershipFetchGuard = useRef(new LatestSeqGuard());

  const loadTools = useCallback(async () => {
    setTools(await api.toolsStatus());
  }, []);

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

  const loadRates = useCallback(() => {
    api.rates().then(setRates, () => {});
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
        if (forUserId != null && info.enabled && info.eligible && !info.shadow_mode) {
          const code = normalizeTierCode(info.current_tier.code);
          const key = tierSeenKey(forStation ?? 'cn', forUserId);
          try {
            const seen = localStorage.getItem(key);
            if (!seen) {
              localStorage.setItem(key, code);
            } else if (tierRank(code) > tierRank(seen)) {
              localStorage.setItem(key, code);
              setCelebrateMembership(info);
            }
          } catch {
            /* ignore storage errors */
          }
        }
      })
      .catch(() => {
        if (g === gen.current && membershipFetchGuard.current.isLatest(seq)) {
          setMembership((prev) => prev);
        }
      });
  }, []);

  const lotteryStatus = useCallback((s: LotteryStatus) => {
    setLotteryOn(s.enabled);
    setChests(s.enabled ? s.chests : 0);
    if (!s.enabled) setView((v) => (v === 'lottery' ? 'task' : v));
  }, []);

  const checkLottery = useCallback(() => {
    const g = gen.current;
    const seq = lotteryFetchGuard.current.next();
    api.lottery().then(
      (s) => g === gen.current && lotteryFetchGuard.current.isLatest(seq) && lotteryStatus(s),
      () => g === gen.current && lotteryFetchGuard.current.isLatest(seq) && setLotteryOn(false),
    );
  }, [lotteryStatus]);

  const enter = useCallback(
    (u: User | null, overrideStation?: string) => {
      gen.current++;
      meFetchGuard.current.invalidate();
      membershipFetchGuard.current.invalidate();
      setUser(u);
      setView('task');
      setWalletUsageSection('wallet');
      setWalletInitialTab(null);
      setAgentHubTab('keys');
      setSettingsSection('member');
      setKeysInitialGroupId(null);
      setLotteryOn(false);
      setChests(0);
      setRates(null);
      setKeys([]);
      setStatusV2(null);
      setMembership(null);
      setCelebrateMembership(null);
      setAdding(false);
      setPrefill('');
      setLoginOpts({});
      if (u) {
        loadTools().catch(() => {});
        void loadKeys();
        loadStatusSummary();
        loadRates();
        loadMembership(u.id, overrideStation ?? stationKey);
        checkLottery();
      } else {
        loadAuthCapabilities();
      }
      loadAccounts();
    },
    [loadTools, loadKeys, loadStatusSummary, loadRates, loadMembership, loadAccounts, loadAuthCapabilities, checkLottery, stationKey],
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
      const [u] = await Promise.all([api.me(), loadTools(), loadKeys(), loadStationAndSettings()]);
      if (g !== gen.current || !meFetchGuard.current.isLatest(seq)) return;
      if (u?.id !== user?.id) {
        enter(u);
        return;
      }
      setUser(u);
      if (u) {
        loadRates();
        loadStatusSummary();
        loadMembership(u.id, stationKey);
        checkLottery();
      }
    } catch (e) {
      if (g === gen.current) setToast(errorText(e, t('common.genericError')));
    } finally {
      setRefreshing(false);
    }
  }, [loadTools, loadKeys, loadStatusSummary, loadStationAndSettings, loadRates, loadMembership, checkLottery, enter, user?.id, stationKey, t]);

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
            loadRates();
            loadMembership(u.id, currentStationId);
            checkLottery();
          }
          return;
        } catch {
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    })();
    loadTools().catch(() => {});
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

  const scopedRefreshMembership = useCallback(() => {
    if (uid == null || gen.current !== sessionGen || activeScopeRef.current !== accountScopeKey) return;
    return loadMembership(uid, stationKey);
  }, [uid, sessionGen, accountScopeKey, loadMembership, stationKey]);

  const scopedOverdraftUpdated = useCallback(
    (nextOd: MembershipOverdraftStatus) => {
      if (gen.current !== sessionGen || activeScopeRef.current !== accountScopeKey) return;
      membershipFetchGuard.current.invalidate();
      setMembership((prev) => (prev ? { ...prev, overdraft: nextOd } : prev));
    },
    [sessionGen, accountScopeKey],
  );

  const scopedLotteryStatus = useCallback(
    (s: LotteryStatus) => {
      if (gen.current !== sessionGen || activeScopeRef.current !== accountScopeKey) return;
      lotteryStatus(s);
    },
    [sessionGen, accountScopeKey, lotteryStatus],
  );

  const reconcileLottery = useCallback(() => {
    void refetchMeAndMembership();
    void runScopedLatestRefresh({
      capturedGen: sessionGen,
      capturedScope: accountScopeKey,
      getCurrentGen: () => gen.current,
      getCurrentScope: () => activeScopeRef.current,
      guard: lotteryFetchGuard.current,
      fetcher: () => api.lottery(),
      onCommit: (fresh) => {
        lotteryStatus(fresh);
        setReconciledLottery((prev) => ({ seq: (prev?.seq ?? 0) + 1, status: fresh }));
      },
    }).catch(() => {});
  }, [refetchMeAndMembership, sessionGen, accountScopeKey, lotteryStatus]);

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

  const openWalletRecharge = useCallback(() => {
    setWalletUsageSection('wallet');
    setWalletInitialTab('recharge');
    setView('walletUsage');
  }, []);

  const openMembershipSettings = useCallback(() => {
    setSettingsSection('member');
    setView('settings');
  }, []);

  const openMembershipCard = useCallback(() => {
    if (canDisplayMembershipCard(membership, user?.role)) {
      setWalletInitialTab(null);
      setWalletUsageSection('membership');
      setView('walletUsage');
      return;
    }
    setSettingsSection('member');
    setView('settings');
  }, [membership, user?.role]);

  const openCreateKeyForGroup = useCallback((groupId: number) => {
    setKeysInitialGroupId(groupId);
    setAgentHubTab('keys');
    setView('agentHub');
  }, []);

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
  const visibleTools = useMemo(
    () => (isCnStation ? tools.filter((tool) => !OVERSEAS_ONLY_TOOLS.has(tool.id)) : tools),
    [tools, isCnStation],
  );
  const canQuickRecharge = canUseOnlineTopup(publicSettings, user);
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

  const showMemberPlaque = canDisplayMembershipCard(membership, user.role);
  const plaqueTierCode = resolvedMember.effectiveCode;
  const plaqueTierObj =
    resolvedMember.tiers.find((x) => normalizeTierCode(x.code) === plaqueTierCode) ?? { code: plaqueTierCode };
  const memberDiscount = isMembershipActive(membership)
    ? formatMembershipDiscount(membership.current_tier.discount_percent, isZh)
    : '';
  const plaqueRightLabel =
    resolvedMember.specialBadge === 'admin'
      ? t('member.adminBadge')
      : resolvedMember.specialBadge === 'vip'
        ? t('member.vipBadge')
        : resolvedMember.specialBadge === 'partner'
          ? t('member.partnerBadge')
          : memberDiscount;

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

        {/* Streamlined 4-Point Primary Navigation */}
        <div className="sidebar-scroll">
          <nav className="grid gap-0.5" aria-label={t('nav.main')}>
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

            <NavButton
              icon="home"
              label={t('nav.hub')}
              rail={rail}
              selected={view === 'home'}
              onClick={() => setView('home')}
            />
            <NavButton
              icon="plug"
              label={t('nav.agentHub')}
              rail={rail}
              selected={view === 'agentHub'}
              onClick={() => setView('agentHub')}
            />
            <NavButton
              icon="wallet"
              label={t('nav.walletUsage')}
              rail={rail}
              selected={view === 'walletUsage'}
              onClick={() => setView('walletUsage')}
            />
            {lotteryOn && (
              <NavButton
                icon="pack"
                label={t('nav.lottery')}
                rail={rail}
                selected={view === 'lottery'}
                onClick={() => setView('lottery')}
              >
                {chests > 0 && (
                  <span className="nav-badge" aria-label={t('lottery.myChests', { n: chests })}>
                    {chests > 99 ? '99+' : chests}
                  </span>
                )}
              </NavButton>
            )}
            <NavButton
              icon="settings"
              label={t('nav.settings')}
              rail={rail}
              selected={view === 'settings'}
              onClick={() => setView('settings')}
            />
          </nav>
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

        <div className="sidebar-footer">
          {!rail && showMemberPlaque && (
            <button
              type="button"
              className="sidebar-tier-plaque"
              data-tier={plaqueTierCode}
              onClick={openMembershipCard}
            >
              <span className="sidebar-tier-plaque__main">
                <Mark className="h-[11px] opacity-90" />
                <span className="sidebar-tier-plaque__label">
                  {`${plaqueTierCode} · ${getTierDisplayName({ ...plaqueTierObj, code: plaqueTierCode }, isZh)}`}
                </span>
              </span>
              {plaqueRightLabel && <span className="sidebar-tier-plaque__sub">{plaqueRightLabel}</span>}
            </button>
          )}

          <AccountMenu
            user={user}
            accounts={accounts}
            updater={updater}
            membership={membership}
            passkeyEnabled={passkeyEnabled}
            onOpenProfile={openMembershipSettings}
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
      </aside>

      <main
        key={`${stationKey}:${user.id}`}
        className={`main-pane ${view === 'home' ? 'is-home' : ''} ${
          view === 'task' && agent.current?.turns.length ? 'in-session' : ''
        }`}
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
            ) : view === 'agentHub' ? (
              <AgentHubView
                user={user}
                membership={membership}
                publicSettings={publicSettings}
                keys={keys}
                tools={visibleTools}
                isCnStation={isCnStation}
                overallStatus={statusV2?.overall}
                initialTab={agentHubTab}
                initialGroupId={keysInitialGroupId}
                onInitialGroupConsumed={() => setKeysInitialGroupId(null)}
                onReloadKeys={loadKeys}
                onReloadTools={loadTools}
                onUpgrade={openMembershipSettings}
                onToast={setToast}
              />
            ) : view === 'walletUsage' ? (
              <WalletUsageHubView
                scopeKey={accountScopeKey ?? `${stationKey}:${user.id}`}
                user={user}
                membership={membership}
                publicSettings={publicSettings}
                section={walletUsageSection}
                onSectionChange={setWalletUsageSection}
                initialWalletTab={walletInitialTab}
                onInitialTabConsumed={() => setWalletInitialTab(null)}
                onBalanceChanged={refetchMeAndMembership}
                onRefreshMembership={scopedRefreshMembership}
                onOverdraftUpdated={scopedOverdraftUpdated}
                onCreateKeyForGroup={openCreateKeyForGroup}
                onSwitchToGlobal={station?.can_switch ? () => void handleSwitchStation('global') : undefined}
                onOpenMembership={openMembershipSettings}
                onToast={setToast}
              />
            ) : view === 'settings' ? (
              <SettingsCenterView
                scopeKey={accountScopeKey}
                user={user}
                membership={membership}
                station={station}
                publicSettings={publicSettings}
                switchingStation={switchingStation}
                updater={updater}
                dream={dream}
                initialSection={settingsSection}
                onSwitchStation={(target) => void handleSwitchStation(target)}
                onRefreshUser={refetchMeAndMembership}
                onRefreshMembership={scopedRefreshMembership}
                onOverdraftUpdated={scopedOverdraftUpdated}
                onGoRecharge={openWalletRecharge}
                onUseExclusiveGroup={openCreateKeyForGroup}
                onToast={setToast}
              />
            ) : view === 'lottery' ? (
              <LotteryView
                key={accountScopeKey ?? 'lottery'}
                balance={user.balance}
                onBalance={refetchMeAndMembership}
                onStatus={scopedLotteryStatus}
                onReconcile={reconcileLottery}
                statusGuard={lotteryFetchGuard.current}
                reconciledStatus={reconciledLottery}
              />
            ) : (
              <HomeHubView
                accountScopeKey={accountScopeKey}
                user={user}
                membership={membership}
                rates={rates}
                tools={visibleTools}
                keys={keys}
                statusV2={statusV2}
                isCnStation={isCnStation}
                canQuickRecharge={canQuickRecharge}
                refreshing={refreshing}
                updater={updater}
                agent={agent}
                onRefresh={refresh}
                onReloadTools={loadTools}
                onReloadKeys={loadKeys}
                onOpenRecharge={openWalletRecharge}
                onOpenMembership={openMembershipCard}
                onLaunchWorkbench={(opts) => {
                  if (opts?.harness) agent.setHarness(opts.harness);
                  void selectTask(null);
                  setView('task');
                  if (opts?.prompt) {
                    setTimeout(() => {
                      void agent.send(opts.prompt!, [], { harness: opts.harness });
                    }, 30);
                  }
                }}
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

      {celebrateMembership && (
        <MemberTierUpgradeModal
          membership={celebrateMembership}
          onClose={() => setCelebrateMembership(null)}
          onViewCard={openMembershipCard}
        />
      )}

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
