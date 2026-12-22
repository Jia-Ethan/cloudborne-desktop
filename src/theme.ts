import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useState } from 'react';
import { tierRank, type TierCode } from './membership';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type TierThemePref = 'auto' | TierCode;

const THEME_KEY = 'cloudborne.theme';
const TIER_THEME_PREFIX = 'cloudborne.tierTheme.';
const listeners = new Set<() => void>();
const tierListeners = new Set<() => void>();
let currentMode: ThemeMode = loadThemeMode();
let currentMemberTier: TierCode = 'L0';

function loadThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    /* ignore storage errors */
  }
  return 'system';
}

export function loadTierThemePref(scopeKey: string | null): TierThemePref {
  if (!scopeKey) return 'auto';
  try {
    const saved = localStorage.getItem(`${TIER_THEME_PREFIX}${scopeKey}`);
    if (saved === 'auto' || saved === 'L0' || saved === 'L1' || saved === 'L2' || saved === 'L3') {
      return saved;
    }
  } catch {
    /* ignore storage errors */
  }
  return 'auto';
}

export function saveTierThemePref(scopeKey: string | null, pref: TierThemePref): void {
  if (!scopeKey) return;
  try {
    if (pref === 'auto') localStorage.removeItem(`${TIER_THEME_PREFIX}${scopeKey}`);
    else localStorage.setItem(`${TIER_THEME_PREFIX}${scopeKey}`, pref);
  } catch {
    /* ignore storage errors */
  }
  tierListeners.forEach((fn) => fn());
}

export function resolveActiveTierTheme(
  pref: TierThemePref,
  effectiveTier: TierCode,
  unlockAll = false,
): TierCode {
  if (pref === 'auto') return effectiveTier;
  if (unlockAll || tierRank(pref) <= tierRank(effectiveTier)) return pref;
  return effectiveTier;
}

export function applyMemberTierTheme(tier: TierCode): TierCode {
  currentMemberTier = tier;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.memberTier = tier;
  }
  return tier;
}

function systemIsDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

export function resolveTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemIsDark() ? 'dark' : 'light';
}

function syncNativeWindowTheme(mode: ThemeMode, resolved: ResolvedTheme) {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  try {
    void getCurrentWindow()
      .setTheme(mode === 'system' ? null : resolved)
      .catch(() => {});
  } catch {
    /* ignore outside Tauri window context */
  }
}

export function applyTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== 'undefined') {
    const el = document.documentElement;
    el.dataset.theme = resolved;
    if (!el.dataset.memberTier) el.dataset.memberTier = currentMemberTier;
    el.classList.toggle('dark', resolved === 'dark');
  }
  syncNativeWindowTheme(mode, resolved);
  return resolved;
}

export function initTheme() {
  currentMode = loadThemeMode();
  applyTheme(currentMode);
  if (typeof window !== 'undefined' && window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (currentMode === 'system') {
        applyTheme('system');
        listeners.forEach((fn) => fn());
      }
    };
    mq.addEventListener?.('change', onSystemChange);
  }
}

export function setThemeMode(next: ThemeMode, origin?: { x: number; y: number }) {
  const prevResolved = resolveTheme(currentMode);
  const nextResolved = resolveTheme(next);
  currentMode = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* ignore */
  }

  const commit = () => {
    applyTheme(next);
    listeners.forEach((fn) => fn());
  };

  const reduced =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  const startVT =
    typeof document !== 'undefined' &&
    'startViewTransition' in document &&
    typeof (document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void> } })
      .startViewTransition === 'function';

  if (!reduced && startVT && prevResolved !== nextResolved) {
    const x = origin?.x ?? window.innerWidth / 2;
    const y = origin?.y ?? window.innerHeight / 2;
    const maxRadius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    try {
      const vt = (
        document as Document & { startViewTransition: (cb: () => void) => { ready: Promise<void> } }
      ).startViewTransition(commit);
      vt.ready
        .then(() => {
          document.documentElement.animate(
            {
              clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${maxRadius}px at ${x}px ${y}px)`],
            },
            {
              duration: 420,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            },
          );
        })
        .catch(() => {});
      return;
    } catch {
      /* fall through to immediate commit */
    }
  }
  commit();
}

export function useTheme() {
  const [state, setState] = useState<{ mode: ThemeMode; resolved: ResolvedTheme }>(() => ({
    mode: currentMode,
    resolved: resolveTheme(currentMode),
  }));

  useEffect(() => {
    const sync = () => setState({ mode: currentMode, resolved: resolveTheme(currentMode) });
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  return {
    mode: state.mode,
    resolved: state.resolved,
    isDark: state.resolved === 'dark',
    setMode: setThemeMode,
  };
}

export function useTierTheme(scopeKey: string | null, effectiveTier: TierCode, unlockAll = false) {
  const [pref, setPrefState] = useState<TierThemePref>(() => loadTierThemePref(scopeKey));

  useEffect(() => {
    const sync = () => setPrefState(loadTierThemePref(scopeKey));
    sync();
    tierListeners.add(sync);
    return () => {
      tierListeners.delete(sync);
    };
  }, [scopeKey]);

  const activeTier: TierCode = scopeKey ? resolveActiveTierTheme(pref, effectiveTier, unlockAll) : 'L0';

  useEffect(() => {
    applyMemberTierTheme(activeTier);
  }, [activeTier]);

  const setPref = (next: TierThemePref) => {
    saveTierThemePref(scopeKey, next);
    setPrefState(next);
  };

  return { pref, activeTier, setPref };
}
