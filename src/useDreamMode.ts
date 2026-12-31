import { useCallback, useEffect, useRef, useState } from 'react';
import { agentApi, type MemoryJobStage, type MemorySnapshot } from './agent';
import { getAutoUpdateBlockerCount } from './update';

/** Require 5 minutes of calm idle time before Dream Mode runs silently in the background. */
export const DREAM_IDLE_COOLDOWN_MS = 5 * 60 * 1000;
const DREAM_POLL_MS = 60 * 1000;
const DREAM_FAILURE_BACKOFF_MS = 30 * 60 * 1000;
const DREAM_STATUS_REFRESH_MS = 10 * 60 * 1000;

export interface DreamTriggerContext {
  enabled: boolean;
  due: boolean;
  busy: boolean;
  running: boolean;
  hasScope: boolean;
  msSinceLastActivity: number;
  msSinceLastFailure: number | null;
}

/**
 * Pure decision gate for silent daily Dream Mode consolidation:
 * - Never runs without an active account scope, when Dream Mode is disabled, when not yet due,
 *   while a previous run is in flight, or while the user has active tasks / modals / unsaved edits.
 * - Requires at least 5 minutes of idle quiet since the latest interaction or work completion.
 * - Backs off for 30 minutes after a transient error so network/balance hiccups never spam retries.
 */
export function shouldTriggerDreamNow(ctx: DreamTriggerContext): boolean {
  if (!ctx.hasScope || !ctx.enabled || !ctx.due || ctx.busy || ctx.running) return false;
  if (ctx.msSinceLastActivity < DREAM_IDLE_COOLDOWN_MS) return false;
  if (ctx.msSinceLastFailure !== null && ctx.msSinceLastFailure < DREAM_FAILURE_BACKOFF_MS) return false;
  return true;
}

export function useDreamMode(opts: {
  accountScopeKey: string | null;
  workdir: string | null;
  model: string;
  lang: string;
  busy: boolean;
}) {
  const { accountScopeKey, workdir, model, lang, busy } = opts;

  const [dreamEnabled, setDreamEnabledState] = useState(true);
  const [dreamDue, setDreamDue] = useState(false);
  const [dreamRunning, setDreamRunning] = useState(false);
  const [dreamStage, setDreamStage] = useState<MemoryJobStage | null>(null);
  const [lastDreamAt, setLastDreamAt] = useState<number | null>(null);
  const [pendingSessions, setPendingSessions] = useState(0);
  const [version, setVersion] = useState(0);

  const scopeRef = useRef(accountScopeKey);
  scopeRef.current = accountScopeKey;
  const scopeGenRef = useRef(0);
  const workdirRef = useRef(workdir);
  workdirRef.current = workdir;
  const modelRef = useRef(model);
  modelRef.current = model;
  const langRef = useRef(lang);
  langRef.current = lang;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const enabledRef = useRef(dreamEnabled);
  enabledRef.current = dreamEnabled;
  const dueRef = useRef(dreamDue);
  dueRef.current = dreamDue;
  const runningRef = useRef(false);
  const lastFailureAtRef = useRef<number | null>(null);

  const lastInteractionAtRef = useRef(Date.now());
  const lastBusyAtRef = useRef(busy ? Date.now() : 0);
  const wasBusyRef = useRef(busy);

  const syncSnapshot = useCallback((snap: MemorySnapshot) => {
    const enabled = snap.settings?.dream_enabled ?? true;
    enabledRef.current = enabled;
    setDreamEnabledState(enabled);
    const due = Boolean(snap.dream_due);
    dueRef.current = due;
    setDreamDue(due);
    setLastDreamAt(snap.last_dream_at ?? null);
    setPendingSessions(snap.pending_sessions ?? 0);
    setVersion((v) => v + 1);
  }, []);

  const refreshStatus = useCallback(
    async (dirOverride?: string | null) => {
      const scope = scopeRef.current;
      if (!scope) return null;
      const gen = scopeGenRef.current;
      try {
        const snap = await agentApi.memoryGet(dirOverride !== undefined ? dirOverride : workdirRef.current);
        if (gen !== scopeGenRef.current || scope !== scopeRef.current) return null;
        syncSnapshot(snap);
        return snap;
      } catch {
        return null;
      }
    },
    [syncSnapshot],
  );

  // Reset & reload metadata whenever the active `<station>:<userId>` account switches.
  useEffect(() => {
    scopeGenRef.current += 1;
    lastFailureAtRef.current = null;
    runningRef.current = false;
    setDreamRunning(false);
    setDreamStage(null);
    if (!accountScopeKey) {
      setDreamEnabledState(true);
      setDreamDue(false);
      setLastDreamAt(null);
      setPendingSessions(0);
      return;
    }
    void refreshStatus();
  }, [accountScopeKey, refreshStatus]);

  // Track busy -> idle transitions and refresh eligibility after tasks settle.
  useEffect(() => {
    const now = Date.now();
    if (busy) {
      lastBusyAtRef.current = now;
    } else if (wasBusyRef.current) {
      lastBusyAtRef.current = now;
      const timer = setTimeout(() => {
        void refreshStatus();
      }, 2500);
      wasBusyRef.current = busy;
      return () => clearTimeout(timer);
    }
    wasBusyRef.current = busy;
  }, [busy, refreshStatus]);

  // Track lightweight user activity so Dream Mode only runs during genuine idle windows.
  useEffect(() => {
    const markActivity = () => {
      lastInteractionAtRef.current = Date.now();
    };
    window.addEventListener('pointerdown', markActivity, { capture: true, passive: true });
    window.addEventListener('keydown', markActivity, { capture: true, passive: true });
    window.addEventListener('wheel', markActivity, { capture: true, passive: true });
    window.addEventListener('touchstart', markActivity, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', markActivity, true);
      window.removeEventListener('keydown', markActivity, true);
      window.removeEventListener('wheel', markActivity, true);
      window.removeEventListener('touchstart', markActivity, true);
    };
  }, []);

  const maybeRunDream = useCallback(async () => {
    const scope = scopeRef.current;
    const gen = scopeGenRef.current;
    const now = Date.now();
    const currentlyBusy = busyRef.current || getAutoUpdateBlockerCount() > 0;
    if (currentlyBusy) {
      lastBusyAtRef.current = now;
    }
    const anchor = Math.max(lastInteractionAtRef.current, lastBusyAtRef.current);
    const eligible = shouldTriggerDreamNow({
      enabled: enabledRef.current,
      due: dueRef.current,
      busy: currentlyBusy,
      running: runningRef.current,
      hasScope: Boolean(scope),
      msSinceLastActivity: Math.max(0, now - anchor),
      msSinceLastFailure: lastFailureAtRef.current !== null ? Math.max(0, now - lastFailureAtRef.current) : null,
    });
    if (!eligible || !scope) return;

    runningRef.current = true;
    setDreamRunning(true);
    setDreamStage('scanning_sessions');
    try {
      const res = await agentApi.memoryRefresh(
        {
          kind: 'dream',
          scope: 'all',
          workdir: workdirRef.current,
          model: modelRef.current || null,
          lang: langRef.current,
        },
        (ev) => {
          if (gen === scopeGenRef.current && ev.type === 'stage') {
            setDreamStage(ev.stage);
          }
        },
      );
      if (gen === scopeGenRef.current && scope === scopeRef.current) {
        lastFailureAtRef.current = null;
        syncSnapshot(res.snapshot);
      }
    } catch {
      if (gen === scopeGenRef.current) {
        lastFailureAtRef.current = Date.now();
      }
    } finally {
      if (gen === scopeGenRef.current) {
        runningRef.current = false;
        setDreamRunning(false);
        setDreamStage(null);
      }
    }
  }, [syncSnapshot]);

  // Quiet periodic check for idle Dream Mode execution + periodic status refresh.
  useEffect(() => {
    if (!accountScopeKey) return;
    const poll = setInterval(() => {
      void maybeRunDream();
    }, DREAM_POLL_MS);
    const statusPoll = setInterval(() => {
      if (!runningRef.current && !busyRef.current) {
        void refreshStatus();
      }
    }, DREAM_STATUS_REFRESH_MS);
    return () => {
      clearInterval(poll);
      clearInterval(statusPoll);
    };
  }, [accountScopeKey, maybeRunDream, refreshStatus]);

  const setDreamEnabled = useCallback(
    async (enabled: boolean, dirOverride?: string | null) => {
      const scope = scopeRef.current;
      const gen = scopeGenRef.current;
      if (!scope) return null;
      const snap = await agentApi.memorySettingsSet(
        enabled,
        dirOverride !== undefined ? dirOverride : workdirRef.current,
      );
      if (gen === scopeGenRef.current && scope === scopeRef.current) {
        lastFailureAtRef.current = null;
        syncSnapshot(snap);
      }
      return snap;
    },
    [syncSnapshot],
  );

  return {
    dreamEnabled,
    dreamDue,
    dreamRunning,
    dreamStage,
    lastDreamAt,
    pendingSessions,
    version,
    setDreamEnabled,
    syncSnapshot,
    refreshStatus,
  };
}

export type DreamController = ReturnType<typeof useDreamMode>;
