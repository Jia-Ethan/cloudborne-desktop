import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  api,
  errorText,
  isAdmin,
  type DdzStatus,
  type LotteryStatus,
  type PublicSettings,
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
import { AgentAccessView } from './components/AgentAccessView';
import { AnnouncementDialog } from './components/AnnouncementDialog';
import { DiscountBar } from './components/DiscountBar';
import { Icon, type IconName } from './components/Icon';
import { KeysView } from './components/KeysView';
import { Login } from './components/Login';
import { Mark } from './components/Mark';
import { MemberDailyWelcomeBanner } from './components/MemberDailyWelcomeBanner';
import { MemberSeal } from './components/MemberSeal';
import { MemberTierUpgradeModal } from './components/MemberTierUpgradeModal';
import { StationSwitcher } from './components/StationSwitcher';
import { StatusView } from './components/StatusView';
import { TaskList } from './components/TaskList';
import { TaskSearch } from './components/TaskSearch';
import { TaskView } from './components/TaskView';
import { ToolCard } from './components/ToolCard';
import { UpdateButton } from './components/UpdateButton';
import { UsageRecordsView } from './components/UsageRecordsView';
import { UsageView } from './components/UsageView';
import type { WalletTab } from './components/WalletView';
import { dollars } from './format';
import { useI18n } from './i18n';
import { LatestSeqGuard, canUseOnlineTopup, runScopedLatestRefresh } from './paymentAccess';
import {
  formatMembershipDiscount,
  getEffectiveMemberIdentity,
  isMembershipActive,
  normalizeTierCode,
  tierRank,
} from './membership';
import { useUpdater } from './update';
import { useAgent } from './useAgent';
import { useAnnouncements } from './useAnnouncements';
import { useDdz } from './useDdz';

// Lazy-loaded heavy secondary views to keep cold startup & main bundle fast.
const WalletView = lazy(() => import('./components/WalletView').then((m) => ({ default: m.WalletView })));
const ModelPlazaView = lazy(() => import('./components/ModelPlazaView').then((m) => ({ default: m.ModelPlazaView })));
const ProfileSettingsView = lazy(() =>
  import('./components/ProfileSettingsView').then((m) => ({ default: m.ProfileSettingsView })),
);
const PartnerView = lazy(() => import('./components/PartnerView').then((m) => ({ default: m.PartnerView })));
const LotteryView = lazy(() => import('./components/LotteryView').then((m) => ({ default: m.LotteryView })));
const DdzView = lazy(() => import('./components/DdzView').then((m) => ({ default: m.DdzView })));
const AdminOverview = lazy(() => import('./components/AdminOverview').then((m) => ({ default: m.AdminOverview })));
const AdminUsers = lazy(() => import('./components/AdminUsers').then((m) => ({ default: m.AdminUsers })));
const AdminLottery = lazy(() => import('./components/AdminLottery').then((m) => ({ default: m.AdminLottery })));
const AdminDdz = lazy(() => import('./components/AdminDdz').then((m) => ({ default: m.AdminDdz })));

const RAIL_KEY = 'cloudborne.sidebar.rail';
const ADMIN_KEY = 'cloudborne.sidebar.admin';
const MOD = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';

// Tools targeting overseas-only upstreams; hidden on CN domestic station.
const OVERSEAS_ONLY_TOOLS = new Set<ToolId>(['codex', 'claude', 'grok']);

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
    /* the choice just is not remembered */
  }
}

function tierSeenKey(stationId: string, userId: number): string {
  return `cloudborne.tier.seen.${stationId}.${userId}`;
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

/** A sidebar entry; in the icon rail its label becomes the tooltip. */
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
  /** Keyboard shortcut, shown in the tooltip. */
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

type View =
  | 'home'
  | 'task'
  | 'usage'
  | 'plaza'
  | 'wallet'
  | 'lottery'
  | 'ddz'
  | 'keys'
  | 'agentAccess'
  | 'partner'
  | 'status'
  | 'profile'
  | 'admin'
  | 'adminUsers'
  | 'adminUsage'
  | 'adminLottery'
  | 'adminDdz';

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
  const [rates, setRates] = useState<Rates | null>(null);
  const [toast, setToast] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [about, setAbout] = useState(false);
  const [view, setView] = useState<View>('home');
  const [walletInitialTab, setWalletInitialTab] = useState<WalletTab | null>(null);
  const [keysInitialGroupId, setKeysInitialGroupId] = useState<number | null>(null);

  // Shown only once the relay says the chest event is on.
  const [lotteryOn, setLotteryOn] = useState(false);
  const [chests, setChests] = useState(0);
  const [reconciledLottery, setReconciledLottery] = useState<{ seq: number; status: LotteryStatus } | null>(null);
  // Shown only once the relay says the tables are open.
  const [ddzOn, setDdzOn] = useState(false);
  const [ddzStatus, setDdzStatus] = useState<DdzStatus | null>(null);
  const [userFocus, setUserFocus] = useState<{ id: number; email: string } | null>(null);
  const [accounts, setAccounts] = useState<SavedAccount[]>([]);
  const [passkeyEnabled, setPasskeyEnabled] = useState(false);
  const [authCapsReachable, setAuthCapsReachable] = useState(true);
  const [regionBlocked, setRegionBlocked] = useState(false);

  // The login page over a signed-in account (adding one, or one that needs its password again).
  const [adding, setAdding] = useState(false);
  const [prefill, setPrefill] = useState('');
  // How the login page opens: straight on the form, on a 2FA code, with a message.
  const [loginOpts, setLoginOpts] = useState<{ form?: boolean; twoFactor?: string; notice?: string }>({});

  const updater = useUpdater();
  const stationKey = station?.id ?? 'global';
  const accountScopeKey = user ? `${stationKey}:${user.id}` : null;
  const agent = useAgent(lang, accountScopeKey);
  const { setViewing, select: selectTask } = agent;

  const newTask = useCallback(() => {
    selectTask(null);
    setView('task');
  }, [selectTask]);

  // Tells the task list which task is being read, so it is not marked unread.
  useEffect(() => setViewing(view === 'task' ? agent.currentId : null), [view, agent.currentId, setViewing]);

  // The sidebar can fold to an icon rail; the admin pages fold into one heading.
  const [rail, setRail] = useState(() => readFlag(RAIL_KEY));
  const [adminOpen, setAdminOpen] = useState(() => readFlag(ADMIN_KEY));
  const [searching, setSearching] = useState(false);
  const toggleRail = useCallback(() => {
    setRail((r) => {
      saveFlag(RAIL_KEY, !r);
      return !r;
    });
  }, []);

  // Shortcuts as in Claude's desktop app: ⌘N new task, ⌘K search, ⌘B sidebar.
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

  const loadTools = useCallback(async () => {
    setTools(await api.toolsStatus());
  }, []);

  const loadRates = useCallback(() => {
    api.rates().then(setRates, () => {});
  }, []);

  const loadAccounts = useCallback(() => {
    api.accounts().then(setAccounts, () => {});
  }, []);

  // Bumped on every account/station change, so a reply for the previous account is dropped.
  const gen = useRef(0);
  // Monotonic sequence for `/auth/me` balance refreshes so slower earlier responses never clobber newer balances.
  const meFetchGuard = useRef(new LatestSeqGuard());
  // Monotonic sequence for sidebar lottery status refreshes so late replies never clobber newer state.
  const lotteryFetchGuard = useRef(new LatestSeqGuard());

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
        if (ps.reachable) {
          setPasskeyEnabled(ps.passkey_enabled === true);
        }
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
    api
      .membershipInfo()
      .then((info) => {
        if (g !== gen.current) return;
        setMembership(info);
        if (forUserId != null && info.enabled && info.eligible && !info.shadow_mode) {
          const code = normalizeTierCode(info.current_tier.code);
          const key = tierSeenKey(forStation ?? 'global', forUserId);
          try {
            const seen = localStorage.getItem(key);
            if (!seen) {
              // Seed current tier on first encounter so existing members aren't spammed on cold upgrade.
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
        if (g === gen.current) setMembership(null);
      });
  }, []);

  const lotteryStatus = useCallback((s: LotteryStatus) => {
    setLotteryOn(s.enabled);
    setChests(s.enabled ? s.chests : 0);
    if (!s.enabled) setView((v) => (v === 'lottery' ? 'home' : v));
  }, []);

  const checkLottery = useCallback(() => {
    const g = gen.current;
    const seq = lotteryFetchGuard.current.next();
    api.lottery().then(
      (s) => g === gen.current && lotteryFetchGuard.current.isLatest(seq) && lotteryStatus(s),
      () => g === gen.current && lotteryFetchGuard.current.isLatest(seq) && setLotteryOn(false),
    );
  }, [lotteryStatus]);

  const checkDdz = useCallback(() => {
    const g = gen.current;
    api.ddzStatus().then(
      (s) => {
        if (g !== gen.current) return;
        setDdzStatus(s);
        setDdzOn(s.enabled);
      },
      () => {
        if (g !== gen.current) return;
        setDdzStatus(null);
        setDdzOn(false);
      },
    );
  }, []);

  /** Shows `u` (or the login page) with nothing left over from the previous account. */
  const enter = useCallback(
    (u: User | null, overrideStation?: string) => {
      gen.current++;
      meFetchGuard.current.invalidate();
      setUser(u);
      setView('home');
      setUserFocus(null);
      setLotteryOn(false);
      setChests(0);
      setDdzOn(false);
      setDdzStatus(null);
      setRates(null);
      setMembership(null);
      setCelebrateMembership(null);
      setAdding(false);
      setPrefill('');
      setLoginOpts({});
      if (u) {
        loadTools().catch(() => {});
        loadRates();
        loadMembership(u.id, overrideStation ?? stationKey);
        checkLottery();
        checkDdz();
      } else {
        loadAuthCapabilities();
      }
      loadAccounts();
    },
    [loadTools, loadRates, loadMembership, loadAccounts, loadAuthCapabilities, checkLottery, checkDdz, stationKey],
  );

  const handleSwitchStation = useCallback(
    async (target: 'global' | 'cn') => {
      if (switchingStation) return;
      // Immediately bump generation & freeze/unmount active business views so no
      // form from the previous station can submit while Rust swaps stations.
      gen.current++;
      setSwitchingStation(true);
      try {
        const res = await api.stationSwitch(target);
        const ps = await api.publicSettings().catch(() => null);
        // Commit station, settings, accounts, and active user together atomically.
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

  /** Rejects on network and relay errors; the caller shows them where the user is looking. */
  const switchTo = useCallback(
    async (a: SavedAccount) => {
      if (!a.signed_in && !a.has_password) {
        setPrefill(a.email);
        setLoginOpts({});
        setAdding(true);
        return;
      }
      // A signed-out account with a remembered password signs in with it on the Rust side.
      const r = await api.switchAccount(a.user_id);
      if (r.kind === 'done') enter(r.user);
      else if (r.kind === 'two_factor') {
        setPrefill(a.email);
        setLoginOpts({ twoFactor: r.email_masked });
        setAdding(true);
      } else {
        // Its session ended (or its remembered password was changed); sign in again with the email filled in.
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
        // Removing someone else leaves the current account as it is.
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
      const [u] = await Promise.all([api.me(), loadTools(), loadStationAndSettings()]);
      if (g !== gen.current || !meFetchGuard.current.isLatest(seq)) return;
      if (u?.id !== user?.id) {
        // The session ended (or changed) underneath us.
        enter(u);
        return;
      }
      setUser(u);
      if (u) {
        loadRates();
        loadMembership(u.id, stationKey);
        checkLottery();
      }
    } catch (e) {
      if (g === gen.current) setToast(errorText(e, t('common.genericError')));
    } finally {
      setRefreshing(false);
    }
  }, [loadTools, loadStationAndSettings, loadRates, loadMembership, checkLottery, enter, user?.id, stationKey, t]);

  useEffect(() => {
    // Once on launch; switching language must not refetch. Right after an
    // update restarts the app the network can be briefly down; a failed check
    // is retried rather than shown as signed out.
    let stop = false;
    (async () => {
      let currentStationId = 'global';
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
          // After me(): a v0.8 session is named by then. Read before the login
          // page mounts, so it opens on the account picker.
          const list = await api.accounts().catch(() => [] as SavedAccount[]);
          if (stop) return;
          setAccounts(list);
          // An active account that was signed out (and has no remembered
          // password) gets its email filled in on the login page.
          const lapsed = !u && list.find((a) => a.active && !a.signed_in && !a.has_password);
          if (lapsed) setPrefill(lapsed.email);
          setUser(u);
          if (u) {
            loadRates();
            loadMembership(u.id, currentStationId);
            checkLottery();
            checkDdz();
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

  // Opening chests, redeeming, or completing online top-ups updates balance & membership.
  // Freezes the session generation & scope at render time so a late callback from a prior
  // account or sign-in cannot bump `meFetchGuard` and invalidate the active account's refresh.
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

  const ddz = useDdz(switchingStation ? null : accountScopeKey, view === 'ddz', setToast, refetchMeAndMembership);
  const ann = useAnnouncements(switchingStation ? null : accountScopeKey);
  const [annOpen, setAnnOpen] = useState(false);
  const { load: loadAnnouncements } = ann;
  // Moving between pages re-reads them, at most every 20 minutes.
  useEffect(() => {
    loadAnnouncements();
  }, [view, loadAnnouncements]);

  // The sign-in popup waits while a 斗地主 seat is taken: it would cover the table and its turn clock.
  const annPopup = ann.popup.length > 0 && !ddz.table;
  const closeAnnouncements = useCallback(() => {
    if (annPopup) ann.dismissPopup();
    setAnnOpen(false);
  }, [annPopup, ann.dismissPopup]);

  const openUser = useCallback((u: { id: number; email: string }) => {
    setUserFocus(u);
    setView('adminUsers');
  }, []);

  const openWalletRecharge = useCallback(() => {
    setWalletInitialTab('recharge');
    setView('wallet');
  }, []);

  const openCreateKeyForGroup = useCallback((groupId: number) => {
    setKeysInitialGroupId(groupId);
    setView('keys');
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(id);
  }, [toast]);

  // Retry auth capability discovery with backoff while on the login screen if
  // an initial probe failed due to transient network/startup conditions.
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
        // While adding, the current account is not offered; it is what 返回 goes back to.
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

  const memberTierCode = isMembershipActive(membership) ? normalizeTierCode(membership.current_tier.code) : null;
  const memberDiscount = isMembershipActive(membership)
    ? formatMembershipDiscount(membership.current_tier.discount_percent, isZh)
    : '';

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

        {/* Scrolls on its own when a short window cannot fit every entry, so the account stays in view. */}
        <div className="sidebar-scroll">
          <nav className="grid gap-0.5" aria-label={t('nav.main')}>
            <NavButton icon="newTask" label={t('nav.newTask')} hint={`${MOD}N`} rail={rail} selected={view === 'task' && !agent.currentId} onClick={newTask} />
            <NavButton icon="search" label={t('nav.search')} hint={`${MOD}K`} rail={rail} selected={searching} onClick={() => setSearching(true)} />
            <NavButton icon="home" label={t('nav.home')} rail={rail} selected={view === 'home'} onClick={() => setView('home')} />
            <NavButton icon="chart" label={t('nav.usage')} rail={rail} selected={view === 'usage'} onClick={() => setView('usage')} />
            {publicSettings?.model_plaza_enabled !== false && (
              <NavButton icon="layers" label={t('nav.plaza')} rail={rail} selected={view === 'plaza'} onClick={() => setView('plaza')} />
            )}
            <NavButton icon="wallet" label={t('nav.wallet')} rail={rail} selected={view === 'wallet'} onClick={() => setView('wallet')} />
            <NavButton icon="key" label={t('nav.keys')} rail={rail} selected={view === 'keys'} onClick={() => setView('keys')} />
            <NavButton icon="plug" label={t('nav.agentAccess')} rail={rail} selected={view === 'agentAccess'} onClick={() => setView('agentAccess')} />
            {user.is_partner && (
              <NavButton icon="shield" label={t('nav.partner')} rail={rail} selected={view === 'partner'} onClick={() => setView('partner')} />
            )}
            {lotteryOn && (
              <NavButton icon="pack" label={t('nav.lottery')} rail={rail} selected={view === 'lottery'} onClick={() => setView('lottery')}>
                {chests > 0 && (
                  <span className="nav-badge" aria-label={t('lottery.myChests', { n: chests })}>
                    {chests > 99 ? '99+' : chests}
                  </span>
                )}
              </NavButton>
            )}
            {(ddzOn || ddz.table) && (
              <NavButton icon="spade" label={t('nav.ddz')} rail={rail} selected={view === 'ddz'} onClick={() => setView('ddz')}>
                {ddz.table && view !== 'ddz' && <span className="nav-badge nav-badge-dot" aria-label={t('ddz.inGame')} />}
              </NavButton>
            )}
            <NavButton icon="pulse" label={t('nav.status')} rail={rail} selected={view === 'status'} onClick={() => setView('status')} />
            <NavButton icon="user" label={t('nav.profile')} rail={rail} selected={view === 'profile'} onClick={() => setView('profile')} />
          </nav>

          {isAdmin(user) && (
            <nav className="nav-group" aria-label={t('nav.admin')}>
              <button
                className={`nav-group-head ${!adminOpen && view.startsWith('admin') ? 'current' : ''}`}
                aria-expanded={adminOpen}
                title={rail ? t('nav.admin') : undefined}
                onClick={() => {
                  saveFlag(ADMIN_KEY, !adminOpen);
                  setAdminOpen(!adminOpen);
                }}
              >
                <span>{t('nav.admin')}</span>
                <Icon name="chevronDown" className="nav-group-chevron size-3" />
              </button>
              {adminOpen && (
                <>
                  <NavButton icon="gauge" label={t('nav.adminOverview')} rail={rail} selected={view === 'admin'} onClick={() => setView('admin')} />
                  <NavButton
                    icon="users"
                    label={t('nav.adminUsers')}
                    rail={rail}
                    selected={view === 'adminUsers'}
                    onClick={() => {
                      setUserFocus(null);
                      setView('adminUsers');
                    }}
                  />
                  <NavButton icon="chart" label={t('nav.adminUsage')} rail={rail} selected={view === 'adminUsage'} onClick={() => setView('adminUsage')} />
                  <NavButton icon="dice" label={t('nav.adminLottery')} rail={rail} selected={view === 'adminLottery'} onClick={() => setView('adminLottery')} />
                  <NavButton icon="spade" label={t('nav.adminDdz')} rail={rail} selected={view === 'adminDdz'} onClick={() => setView('adminDdz')} />
                </>
              )}
            </nav>
          )}
        </div>

        {!rail && (
          <TaskList
            agent={agent}
            active={view === 'task' ? agent.currentId : null}
            onOpen={(id) => {
              agent.select(id);
              setView('task');
            }}
            onToast={setToast}
          />
        )}

        <div className="sidebar-footer">
          {!rail && membership?.enabled && !membership.shadow_mode && (
            <button
              type="button"
              className="sidebar-tier-plaque"
              data-tier={memberTierCode ?? 'L0'}
              onClick={() => setView('profile')}
            >
              <span className="sidebar-tier-plaque__main">
                {memberTierCode ? (
                  <>
                    <MemberSeal
                      tier={memberTierCode}
                      label={getEffectiveMemberIdentity(membership, isZh).sealChar}
                      size="xs"
                      variant={memberTierCode === 'L3' ? 'card' : 'paper'}
                    />
                    <span className="sidebar-tier-plaque__label">
                      {getEffectiveMemberIdentity(membership, isZh).displayName}
                    </span>
                  </>
                ) : membership.ineligible_reason === 'high_concurrency_vip' || membership.ineligible_reason === 'locked' ? (
                  <span className="sidebar-tier-plaque__label">{t('member.vipBadge')}</span>
                ) : membership.ineligible_reason === 'partner' ? (
                  <span className="sidebar-tier-plaque__label">{t('member.partnerBadge')}</span>
                ) : (
                  <span className="sidebar-tier-plaque__label">{t('nav.profile')}</span>
                )}
              </span>
              {memberDiscount && <span className="sidebar-tier-plaque__sub">{memberDiscount}</span>}
            </button>
          )}

          <AccountMenu
            user={user}
            accounts={accounts}
            updater={updater}
            membership={membership}
            passkeyEnabled={passkeyEnabled}
            onOpenProfile={() => setView('profile')}
            onToast={setToast}
            onAbout={() => setAbout(true)}
            onSwitch={(a) => switchTo(a).catch((e) => setToast(errorText(e, t('common.genericError'))))}
            onRemove={removeAccount}
            onAdd={addAccount}
            onLogout={async () => {
              // The account stays saved. The next signed-in account takes over; none left means the login page.
              const next = await api.logout().catch(() => null);
              setAccounts(await api.accounts().catch(() => accounts));
              enter(next);
            }}
          />
        </div>
      </aside>

      {/* Keyed by station + account so every page's state and caches start fresh after a switch. */}
      <main
        key={`${stationKey}:${user.id}`}
        className={`main-pane ${view === 'ddz' && ddz.table ? 'in-ddz-table' : ''} ${view === 'task' && agent.current?.turns.length ? 'in-session' : ''}`}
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
            <TaskView
              key={agent.currentId ?? 'new'}
              agent={agent}
              onSignIn={() => {
                // Sign this account in again; it stays in the list.
                setPrefill(user.email);
                setLoginOpts({});
                setAdding(true);
              }}
            />
          ) : view === 'usage' ? (
            <UsageView
              membership={membership}
              publicSettings={publicSettings}
              onOpenMembership={() => setView('profile')}
              onToast={setToast}
            />
          ) : view === 'plaza' ? (
            <ModelPlazaView publicSettings={publicSettings} onCreateKeyForGroup={openCreateKeyForGroup} />
          ) : view === 'keys' ? (
            <KeysView
              membership={membership}
              publicSettings={publicSettings}
              initialGroupId={keysInitialGroupId}
              onInitialGroupConsumed={() => setKeysInitialGroupId(null)}
              onUpgrade={() => setView('profile')}
              onToast={setToast}
            />
          ) : view === 'agentAccess' ? (
            <AgentAccessView membership={membership} onToast={setToast} />
          ) : view === 'partner' && user.is_partner ? (
            <PartnerView onToast={setToast} />
          ) : view === 'status' ? (
            <StatusView publicSettings={publicSettings} />
          ) : view === 'wallet' ? (
            <WalletView
              scopeKey={accountScopeKey ?? `${stationKey}:${user.id}`}
              user={user}
              membership={membership}
              publicSettings={publicSettings}
              initialTab={walletInitialTab}
              onInitialTabConsumed={() => setWalletInitialTab(null)}
              onBalanceChanged={refetchMeAndMembership}
              onSwitchToGlobal={station?.can_switch ? () => void handleSwitchStation('global') : undefined}
              onOpenMembership={() => setView('profile')}
              onToast={setToast}
            />
          ) : view === 'profile' ? (
            <ProfileSettingsView
              user={user}
              membership={membership}
              station={station}
              publicSettings={publicSettings}
              switchingStation={switchingStation}
              onSwitchStation={(target) => void handleSwitchStation(target)}
              onRefreshUser={refetchMeAndMembership}
              onRefreshMembership={() => loadMembership(user.id, stationKey)}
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
          ) : view === 'ddz' ? (
            <DdzView
              userId={user.id}
              balance={user.balance}
              table={ddz.table}
              conn={ddz.conn}
              send={ddz.send}
              previewStatus={ddzStatus}
              onManage={isAdmin(user) ? () => setView('adminDdz') : undefined}
            />
          ) : view === 'admin' && isAdmin(user) ? (
            <AdminOverview onOpenUser={openUser} onOpenLottery={() => setView('adminLottery')} />
          ) : view === 'adminUsers' && isAdmin(user) ? (
            <AdminUsers key={userFocus?.id ?? 'all'} focus={userFocus} onToast={setToast} />
          ) : view === 'adminUsage' && isAdmin(user) ? (
            <UsageRecordsView admin />
          ) : view === 'adminLottery' && isAdmin(user) ? (
            <AdminLottery onOpenUser={openUser} onToast={setToast} />
          ) : view === 'adminDdz' && isAdmin(user) ? (
            <AdminDdz onOpenUser={openUser} onToast={setToast} />
          ) : (
            <div className="main-scroll">
              <div className="main-column">
                {accountScopeKey && (
                  <MemberDailyWelcomeBanner
                    key={accountScopeKey}
                    membership={membership}
                    scopeKey={accountScopeKey}
                    suppress={Boolean(ddz.table)}
                    onOpenMembership={() => setView('profile')}
                  />
                )}

                <div className="balance-row rise" style={{ '--i': 0 } as CSSProperties}>
                  <div className="wallet">
                    <span className="wallet-label">{t('home.balance')}</span>
                    <span className="wallet-amount">{dollars(user.balance)}</span>
                    <button
                      className="wallet-refresh"
                      title={t('home.refresh')}
                      aria-label={t('home.refresh')}
                      disabled={refreshing}
                      onClick={refresh}
                    >
                      <Icon name="refresh" className={`size-[15px] ${refreshing ? 'animate-spin' : ''}`} />
                    </button>
                    {canQuickRecharge && (
                      <button className="btn btn-quiet ml-2 h-8 px-3 text-xs" onClick={openWalletRecharge}>
                        <Icon name="wallet" className="size-3.5" />
                        {t('wallet.quickRecharge')}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <UpdateButton updater={updater} />
                    <DiscountBar rates={rates} />
                  </div>
                </div>

                <div className="rise mb-2.5 mt-7 flex items-baseline justify-between px-1" style={{ '--i': 1 } as CSSProperties}>
                  <h2 className="text-[15px] font-semibold">{t('home.connect')}</h2>
                  <button className="text-[13px] text-ink-3 transition-colors hover:text-ink" onClick={loadTools}>
                    {t('home.recheck')}
                  </button>
                </div>
                <div className="grid gap-2.5">
                  {visibleTools.map((tool, i) => (
                    <ToolCard
                      key={tool.id}
                      index={i + 2}
                      tool={tool}
                      membership={membership}
                      onUpgrade={() => setView('profile')}
                      onChanged={(msg) => {
                        setToast(msg);
                        loadTools();
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>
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
          recent={[...agent.summaries.filter((x) => !x.archived && x.pinned), ...agent.summaries.filter((x) => !x.archived && !x.pinned)].slice(0, 8)}
          onOpen={(id) => {
            agent.select(id);
            setView('task');
          }}
          onClose={() => setSearching(false)}
        />
      )}

      {about && <About version={updater.current} station={station} publicSettings={publicSettings} onClose={() => setAbout(false)} />}

      {celebrateMembership && (
        <MemberTierUpgradeModal
          membership={celebrateMembership}
          onClose={() => setCelebrateMembership(null)}
          onViewCard={() => setView('profile')}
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
