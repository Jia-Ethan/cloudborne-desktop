import { useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const THEME_KEY = 'cloudborne.theme';
const listeners = new Set<() => void>();
let currentMode: ThemeMode = loadThemeMode();

function loadThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    /* ignore storage errors */
  }
  return 'system';
}

function systemIsDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

export function resolveTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemIsDark() ? 'dark' : 'light';
}

export function applyTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== 'undefined') {
    const el = document.documentElement;
    el.dataset.theme = resolved;
    el.classList.toggle('dark', resolved === 'dark');
  }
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
