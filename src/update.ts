import { useCallback, useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { Channel, invoke } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'latest' }
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number | null; background: boolean }
  | { kind: 'ready'; version: string }
  | { kind: 'installing'; version?: string; percent: number | null }
  | { kind: 'error'; phase: 'check' | 'install'; message: string };

export interface UpdateCheckResult {
  version: string;
  downloaded: boolean;
}

export type UpdateInstallOutcome =
  | { kind: 'installed'; version: string }
  | { kind: 'deferred_busy' }
  | { kind: 'no_update' }
  | { kind: 'version_changed'; version: string; downloaded: boolean };

/**
 * Intentionally device-wide (like `cloudborne.theme` and `cloudborne.lang`),
 * because replacing the installed desktop application binary applies to the
 * whole machine rather than a single `<station>:<userId>` account session.
 */
export const AUTO_UPDATE_KEY = 'cloudborne.update.auto';
export const ACTIVE_INTERACTION_COOLDOWN_MS = 45_000;
const RECHECK_MS = 6 * 60 * 60 * 1000;
const IDLE_POLL_MS = 5_000;

type Progress =
  | { event: 'Started'; data: { content_length: number | null } }
  | { event: 'Progress'; data: { chunk_length: number } }
  | { event: 'Finished' };

// ---- Process-wide Auto-Update Blocker Registry (Inspector drafts, TOTP Step-Up modals, etc.) ----
let activeBlockerCount = 0;
const blockerListeners = new Set<() => void>();

function notifyBlockerListeners(): void {
  for (const listener of blockerListeners) listener();
}

export function acquireAutoUpdateBlocker(): () => void {
  activeBlockerCount += 1;
  notifyBlockerListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeBlockerCount = Math.max(0, activeBlockerCount - 1);
    notifyBlockerListeners();
  };
}

export function getAutoUpdateBlockerCount(): number {
  return activeBlockerCount;
}

function useAutoUpdateBlockerCount(): number {
  const [count, setCount] = useState(activeBlockerCount);
  useEffect(() => {
    const sync = () => setCount(activeBlockerCount);
    blockerListeners.add(sync);
    sync();
    return () => {
      blockerListeners.delete(sync);
    };
  }, []);
  return count;
}

/** Blocks silent automatic update restarts while `active` is true (e.g. unsaved Inspector files, TOTP modal). */
export function useBlockAutoUpdate(active = true): void {
  useEffect(() => {
    if (!active) return;
    return acquireAutoUpdateBlocker();
  }, [active]);
}

function formatUpdateError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err);
}

export function loadAutoUpdatePref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!target) return true;
    return target.getItem(AUTO_UPDATE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function saveAutoUpdatePref(enabled: boolean, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    target?.setItem(AUTO_UPDATE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore restricted storage */
  }
}

export interface AutoInstallContext {
  autoUpdate: boolean;
  ready: boolean;
  busy: boolean;
  autoFailed?: boolean;
  hadActivitySinceMount: boolean;
  msSinceLastActivity: number;
}

/**
 * Pure decision gate for silent automatic restart:
 * - Never restarts when auto-update is off, no verified package is staged, a previous automatic install of this
 *   version already failed (`autoFailed`), or the user has active work / unsaved edits / modals (`busy`).
 * - Restarts immediately on untouched startup before any user interaction or work (`!hadActivitySinceMount`).
 * - Once any user interaction or busy work has occurred, waits for 45s of quiet idle time after the latest
 *   user interaction OR work completion (`msSinceLastActivity`) so replies/diffs are never interrupted mid-read.
 */
export function shouldAutoInstallNow(ctx: AutoInstallContext): boolean {
  if (!ctx.autoUpdate || !ctx.ready || ctx.busy || ctx.autoFailed) return false;
  if (!ctx.hadActivitySinceMount) return true;
  return ctx.msSinceLastActivity >= ACTIVE_INTERACTION_COOLDOWN_MS;
}

/**
 * In-app updates from the GitHub release feed (`latest.json`, minisign-signed),
 * routed through Rust so `NetworkConfig` proxies apply uniformly.
 * When `autoUpdate` is enabled (default), new releases pre-download silently in
 * the background and install + relaunch automatically once the workbench is idle.
 */
export function useUpdater(opts?: { busy?: boolean }) {
  const externalBlockers = useAutoUpdateBlockerCount();
  const busy = Boolean(opts?.busy) || externalBlockers > 0;

  const [state, setState] = useState<UpdateState>({ kind: 'idle' });
  const [current, setCurrent] = useState('');
  const [autoUpdate, setAutoUpdateState] = useState<boolean>(() => loadAutoUpdatePref());
  const [autoApplying, setAutoApplying] = useState(false);

  const stateRef = useRef<UpdateState>(state);
  const commitState = useCallback((next: UpdateState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const autoUpdateRef = useRef(autoUpdate);
  autoUpdateRef.current = autoUpdate;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const pendingRef = useRef<UpdateCheckResult | null>(null);
  const installedOnDiskVersionRef = useRef<string | null>(null);
  const autoFailedVersionRef = useRef<string | null>(null);
  const autoApplyingRef = useRef(false);
  const opBusyRef = useRef(false);

  const updateAutoApplying = useCallback((next: boolean) => {
    autoApplyingRef.current = next;
    setAutoApplying(next);
  }, []);

  const hadActivityRef = useRef(busy);
  const lastInteractionAtRef = useRef(0);
  const lastBusyAtRef = useRef(busy ? Date.now() : 0);
  const wasBusyRef = useRef(busy);

  // Track busy -> idle transitions unconditionally (even while update is still downloading!) so
  // completing a >45s task always grants a full 45s reading window afterwards (M-03).
  useEffect(() => {
    if (busy) {
      hadActivityRef.current = true;
      lastBusyAtRef.current = Date.now();
    } else if (wasBusyRef.current) {
      hadActivityRef.current = true;
      lastBusyAtRef.current = Date.now();
    }
    wasBusyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    const markInteraction = () => {
      hadActivityRef.current = true;
      lastInteractionAtRef.current = Date.now();
    };
    const guardDuringAutoApply = (e: Event) => {
      if (!autoApplyingRef.current) return;
      hadActivityRef.current = true;
      lastInteractionAtRef.current = Date.now();
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('pointerdown', markInteraction, { capture: true, passive: true });
    window.addEventListener('keydown', markInteraction, { capture: true, passive: true });
    window.addEventListener('wheel', markInteraction, { capture: true, passive: true });
    window.addEventListener('touchstart', markInteraction, { capture: true, passive: true });
    window.addEventListener('beforeinput', guardDuringAutoApply, true);
    window.addEventListener('keydown', guardDuringAutoApply, true);
    window.addEventListener('paste', guardDuringAutoApply, true);
    window.addEventListener('drop', guardDuringAutoApply, true);
    return () => {
      window.removeEventListener('pointerdown', markInteraction, true);
      window.removeEventListener('keydown', markInteraction, true);
      window.removeEventListener('wheel', markInteraction, true);
      window.removeEventListener('touchstart', markInteraction, true);
      window.removeEventListener('beforeinput', guardDuringAutoApply, true);
      window.removeEventListener('keydown', guardDuringAutoApply, true);
      window.removeEventListener('paste', guardDuringAutoApply, true);
      window.removeEventListener('drop', guardDuringAutoApply, true);
    };
  }, []);

  const computeCanAutoInstall = useCallback((version: string): boolean => {
    const now = Date.now();
    const anchor = Math.max(lastInteractionAtRef.current, lastBusyAtRef.current);
    const currentlyBusy = busyRef.current || getAutoUpdateBlockerCount() > 0;
    if (currentlyBusy) {
      hadActivityRef.current = true;
      lastBusyAtRef.current = now;
    }
    return shouldAutoInstallNow({
      autoUpdate: autoUpdateRef.current,
      ready: true,
      busy: currentlyBusy,
      autoFailed: autoFailedVersionRef.current === version,
      hadActivitySinceMount: hadActivityRef.current,
      msSinceLastActivity: anchor > 0 ? Math.max(0, now - anchor) : 0,
    });
  }, []);

  const runBackgroundDownloadRef = useRef<(version: string) => Promise<void>>(async () => {});

  const runInstall = useCallback(
    async (auto: boolean) => {
      if (opBusyRef.current) return;
      const known = pendingRef.current;
      if (auto) {
        if (!known || !known.downloaded || !computeCanAutoInstall(known.version)) return;
      }

      // If a previous install already swapped the bundle on disk and relaunch was deferred/failed, only relaunch.
      if (known && installedOnDiskVersionRef.current === known.version) {
        opBusyRef.current = true;
        if (auto) updateAutoApplying(true);
        commitState({ kind: 'installing', version: known.version, percent: 100 });
        try {
          if (auto) {
            const locked = await invoke<boolean>('update_prepare_relaunch');
            if (!locked) {
              commitState({ kind: 'ready', version: known.version });
              return;
            }
            if (!computeCanAutoInstall(known.version)) {
              await invoke('update_abort_relaunch').catch(() => {});
              commitState({ kind: 'ready', version: known.version });
              return;
            }
          }
          await relaunch();
        } catch (e) {
          await invoke('update_abort_relaunch').catch(() => {});
          autoFailedVersionRef.current = known.version;
          if (auto) {
            commitState({ kind: 'ready', version: known.version });
          } else {
            commitState({ kind: 'error', phase: 'install', message: formatUpdateError(e) });
          }
        } finally {
          if (auto) updateAutoApplying(false);
          opBusyRef.current = false;
        }
        return;
      }

      opBusyRef.current = true;
      if (auto) updateAutoApplying(true);
      let total = 0;
      let done = 0;
      const prevReady = Boolean(known?.downloaded);
      const expectedVersion = known?.version ?? null;
      commitState({ kind: 'installing', version: expectedVersion ?? undefined, percent: prevReady ? 100 : null });

      let nextBackgroundDownload: string | null = null;
      try {
        const onEvent = new Channel<Progress>();
        onEvent.onmessage = (ev) => {
          if (ev.event === 'Started') total = ev.data.content_length ?? 0;
          else if (ev.event === 'Progress') {
            done += ev.data.chunk_length;
            if (total > 0) {
              commitState({
                kind: 'installing',
                version: expectedVersion ?? undefined,
                percent: Math.min(100, Math.round((done / total) * 100)),
              });
            }
          } else {
            commitState({ kind: 'installing', version: expectedVersion ?? undefined, percent: 100 });
          }
        };

        const outcome = await invoke<UpdateInstallOutcome>('update_install', {
          auto,
          expectedVersion,
          onEvent,
        });

        if (outcome.kind === 'deferred_busy') {
          if (expectedVersion) {
            pendingRef.current = { version: expectedVersion, downloaded: true };
            commitState({ kind: 'ready', version: expectedVersion });
          } else {
            commitState({ kind: 'idle' });
          }
          return;
        }

        if (outcome.kind === 'no_update') {
          pendingRef.current = null;
          commitState(auto ? { kind: 'idle' } : { kind: 'latest' });
          return;
        }

        if (outcome.kind === 'version_changed') {
          pendingRef.current = { version: outcome.version, downloaded: outcome.downloaded };
          if (outcome.downloaded) {
            commitState({ kind: 'ready', version: outcome.version });
          } else if (autoUpdateRef.current) {
            commitState({ kind: 'downloading', version: outcome.version, percent: null, background: true });
            nextBackgroundDownload = outcome.version;
          } else {
            commitState({ kind: 'available', version: outcome.version });
          }
          return;
        }

        installedOnDiskVersionRef.current = outcome.version;
        pendingRef.current = { version: outcome.version, downloaded: true };
        // Re-verify idle conditions after async unpack/swap before executing relaunch (H-01).
        if (auto && !computeCanAutoInstall(outcome.version)) {
          await invoke('update_abort_relaunch').catch(() => {});
          commitState({ kind: 'ready', version: outcome.version });
          return;
        }
        try {
          await relaunch();
        } catch (relaunchErr) {
          await invoke('update_abort_relaunch').catch(() => {});
          autoFailedVersionRef.current = outcome.version;
          if (auto) {
            commitState({ kind: 'ready', version: outcome.version });
          } else {
            commitState({ kind: 'error', phase: 'install', message: formatUpdateError(relaunchErr) });
          }
        }
      } catch (e) {
        if (expectedVersion) autoFailedVersionRef.current = expectedVersion;
        if (auto) {
          const cur = pendingRef.current;
          if (!cur) commitState({ kind: 'idle' });
          else if (cur.downloaded) commitState({ kind: 'ready', version: cur.version });
          else commitState({ kind: 'available', version: cur.version });
        } else {
          commitState({ kind: 'error', phase: 'install', message: formatUpdateError(e) });
        }
      } finally {
        if (auto) updateAutoApplying(false);
        opBusyRef.current = false;
      }

      if (nextBackgroundDownload) {
        void runBackgroundDownloadRef.current(nextBackgroundDownload);
      }
    },
    [commitState, computeCanAutoInstall, updateAutoApplying],
  );

  const maybeAutoInstall = useCallback(() => {
    const cur = stateRef.current;
    if (cur.kind !== 'ready' || opBusyRef.current) return;
    if (computeCanAutoInstall(cur.version)) {
      void runInstall(true);
    }
  }, [computeCanAutoInstall, runInstall]);

  const runBackgroundDownload = useCallback(
    async (version: string) => {
      if (opBusyRef.current) return;
      opBusyRef.current = true;
      let total = 0;
      let done = 0;
      commitState({ kind: 'downloading', version, percent: null, background: true });
      let succeeded = false;
      try {
        const onEvent = new Channel<Progress>();
        onEvent.onmessage = (ev) => {
          if (ev.event === 'Started') total = ev.data.content_length ?? 0;
          else if (ev.event === 'Progress') {
            done += ev.data.chunk_length;
            if (total > 0) {
              commitState({
                kind: 'downloading',
                version,
                percent: Math.min(100, Math.round((done / total) * 100)),
                background: true,
              });
            }
          } else {
            commitState({ kind: 'downloading', version, percent: 100, background: true });
          }
        };
        const res = await invoke<UpdateCheckResult>('update_download', { onEvent });
        pendingRef.current = res;
        commitState({ kind: 'ready', version: res.version });
        succeeded = true;
      } catch {
        // Silent background fallback: keep the manual update offer accessible without noisy alerts.
        pendingRef.current = { version, downloaded: false };
        commitState({ kind: 'available', version });
      } finally {
        opBusyRef.current = false;
      }
      if (succeeded) maybeAutoInstall();
    },
    [commitState, maybeAutoInstall],
  );
  runBackgroundDownloadRef.current = runBackgroundDownload;

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (opBusyRef.current) return;
      opBusyRef.current = true;
      if (manual) commitState({ kind: 'checking' });
      let toDownload: string | null = null;
      let checkReadyAutoInstall = false;
      try {
        const res = await invoke<UpdateCheckResult | null>('update_check');
        pendingRef.current = res;
        if (res) {
          if (res.downloaded) {
            commitState({ kind: 'ready', version: res.version });
            checkReadyAutoInstall = autoUpdateRef.current;
          } else if (autoUpdateRef.current) {
            toDownload = res.version;
          } else {
            commitState({ kind: 'available', version: res.version });
          }
        } else {
          installedOnDiskVersionRef.current = null;
          autoFailedVersionRef.current = null;
          if (manual) {
            commitState({ kind: 'latest' });
          } else if (stateRef.current.kind !== 'idle') {
            commitState({ kind: 'idle' });
          }
        }
      } catch (e) {
        if (manual) commitState({ kind: 'error', phase: 'check', message: formatUpdateError(e) });
      } finally {
        opBusyRef.current = false;
      }

      if (toDownload) {
        void runBackgroundDownload(toDownload);
      } else if (checkReadyAutoInstall) {
        maybeAutoInstall();
      }
    },
    [commitState, maybeAutoInstall, runBackgroundDownload],
  );

  const setAutoUpdate = useCallback(
    (next: boolean) => {
      saveAutoUpdatePref(next);
      autoUpdateRef.current = next;
      setAutoUpdateState(next);
      if (next) {
        // Explicit user re-enable clears any prior auto-install pause so it can try once more when idle.
        autoFailedVersionRef.current = null;
        const cur = stateRef.current;
        if (cur.kind === 'available') {
          void runBackgroundDownload(cur.version);
        } else if (cur.kind === 'ready') {
          maybeAutoInstall();
        }
      }
    },
    [maybeAutoInstall, runBackgroundDownload],
  );

  useEffect(() => {
    getVersion().then(setCurrent, () => {});
    const first = setTimeout(() => void runCheck(false), 3000);
    const every = setInterval(() => void runCheck(false), RECHECK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [runCheck]);

  // Poll quietly while a pre-downloaded update is deferred so it auto-applies once work finishes and cools down.
  useEffect(() => {
    if (!autoUpdate || state.kind !== 'ready') return;
    maybeAutoInstall();
    const timer = setInterval(maybeAutoInstall, IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [autoUpdate, busy, state.kind, maybeAutoInstall]);

  // "Already latest" and errors fade back to the authoritative pending state.
  useEffect(() => {
    if (state.kind !== 'latest' && state.kind !== 'error') return;
    const t = setTimeout(() => {
      const pending = pendingRef.current;
      if (!pending) commitState({ kind: 'idle' });
      else if (pending.downloaded) commitState({ kind: 'ready', version: pending.version });
      else commitState({ kind: 'available', version: pending.version });
    }, 4000);
    return () => clearTimeout(t);
  }, [state, commitState]);

  return {
    state,
    current,
    autoUpdate,
    autoApplying,
    setAutoUpdate,
    check: () => runCheck(true),
    install: () => runInstall(false),
  };
}

export type Updater = ReturnType<typeof useUpdater>;
