import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentApi,
  applyEvent,
  isTurnAwaitingInput,
  type AgentModels,
  type Attachment,
  type Effort,
  type HarnessInfo,
  type QueuedSteerItem,
  type Session,
  type SessionPatch,
  type SessionSummary,
  type Turn,
} from './agent';
import { errorCode, errorText } from './api';
import { SteerQueueController, type SteerQueueEntry } from './steerQueue';

const MODEL_KEY = 'cloudborne.agent.model';
const SPLIT_MODEL_KEY = 'cloudborne.agent.splitModel';
const HARNESS_KEY = 'cloudborne.agent.harness';
const SPLIT_HARNESS_KEY = 'cloudborne.agent.splitHarness';
const WORKDIR_KEY = 'cloudborne.agent.workdir';
const RECENT_WORKDIRS_KEY = 'cloudborne.agent.recentDirs';
const CLARIFY_KEY = 'cloudborne.agent.clarify';
const EFFORT_KEY = 'cloudborne.agent.effort';
const NEW_TASK = '';
const EMPTY_DRAFT: Draft = { text: '', images: [] };
const EMPTY_QUEUE: readonly QueuedSteerItem[] = [];

export function loadScopedWorkdir(accountKey: string | number | null): string | null {
  if (!accountKey) return null;
  try {
    return localStorage.getItem(`${WORKDIR_KEY}.${accountKey}`) || null;
  } catch {
    return null;
  }
}

export function saveScopedWorkdir(accountKey: string | number | null, dir: string | null): void {
  if (!accountKey) return;
  try {
    if (dir) localStorage.setItem(`${WORKDIR_KEY}.${accountKey}`, dir);
    else localStorage.removeItem(`${WORKDIR_KEY}.${accountKey}`);
  } catch {
    /* ignore storage errors */
  }
}

function loadClarifyPref(accountKey: string | number | null): boolean {
  if (!accountKey) return true;
  try {
    return localStorage.getItem(`${CLARIFY_KEY}.${accountKey}`) !== '0';
  } catch {
    return true;
  }
}

function loadRecentWorkdirs(accountKey: string | number | null): string[] {
  if (!accountKey) return [];
  try {
    const raw = localStorage.getItem(`${RECENT_WORKDIRS_KEY}.${accountKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 6) : [];
  } catch {
    return [];
  }
}

const FALLBACK_HARNESSES: HarnessInfo[] = [
  { id: 'builtin', name: 'Cloudborne Code', installed: true, builtin: true },
  { id: 'dsh', name: 'DSH', installed: false },
  { id: 'claude', name: 'Claude Code', installed: false },
  { id: 'codex', name: 'Codex', installed: false },
  { id: 'antigravity', name: 'Antigravity', installed: false },
  { id: 'pi', name: 'Pi', installed: false },
];

/** What the composer holds before it is sent. */
export interface Draft {
  text: string;
  images: Attachment[];
}

/** First line of the first prompt, as the sidebar shows it. */
export function titleOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0] ?? '';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

function stationOf(accountKey: string | number | null): string {
  if (typeof accountKey === 'string' && accountKey.includes(':')) {
    return accountKey.split(':')[0] || 'cn';
  }
  return 'cn';
}

/** Checks whether an explicit session model is still served (including legacy non-curated models in `all_models`). */
export function isSessionModelAvailable(m: AgentModels, candidate: string | null | undefined): candidate is string {
  if (!candidate) return false;
  const pool = m.all_models && m.all_models.length > 0 ? m.all_models : m.models;
  return pool.includes(candidate);
}

export function pickPreferredDefaultModel(m: AgentModels, preferred?: string | null): string {
  if (isSessionModelAvailable(m, preferred)) return preferred;
  if (m.default && m.models.includes(m.default)) return m.default;
  const ds = m.models.find((id) => id.toLowerCase().startsWith('deepseek') && !id.includes('lite'));
  if (ds) return ds;
  const anyDs = m.models.find((id) => id.toLowerCase().startsWith('deepseek'));
  if (anyDs) return anyDs;
  return m.models[0] ?? '';
}

/** Resolves effective harness & workdir for continuing vs creating a session (preserves legacy null workdir). */
export function resolveTurnRouting(opts: {
  existingSession: Pick<Session, 'harness' | 'workdir'> | null;
  defaultHarness: string;
  defaultWorkdir: string | null;
  overrides?: { harness?: string; workdir?: string | null };
}): { effectiveHarness: string; effectiveWorkdir: string | null } {
  const { existingSession, defaultHarness, defaultWorkdir, overrides } = opts;
  const effectiveHarness = overrides?.harness ?? existingSession?.harness ?? defaultHarness;
  const effectiveWorkdir =
    overrides?.workdir !== undefined
      ? overrides.workdir
      : existingSession
        ? (existingSession.workdir ?? null)
        : defaultWorkdir;
  return { effectiveHarness, effectiveWorkdir };
}

/**
 * Merges refreshed disk session without wiping local failed pre-turns OR newly
 * started auto-follow-up running turns that began while the disk read was in flight.
 */
export function mergeRefreshedSession(local: Session | undefined, fresh: Session): Session {
  if (!local) return fresh;
  if (fresh.turns.length < local.turns.length) {
    return {
      ...fresh,
      turns: [...fresh.turns, ...local.turns.slice(fresh.turns.length)],
    };
  }
  const lastLocal = local.turns[local.turns.length - 1];
  const lastFresh = fresh.turns[fresh.turns.length - 1];
  if (lastLocal?.status === 'running' && lastFresh && lastFresh.status !== 'running') {
    const turns = fresh.turns.slice();
    turns[turns.length - 1] = lastLocal;
    return { ...fresh, turns };
  }
  return fresh;
}

export interface PendingAgentStepUp {
  sessionId: string;
  prompt: string;
  images: Attachment[];
  model: string;
  effort: Effort;
  harness: string;
  workdir: string | null;
  useWorktree: boolean;
  clarify: boolean;
  accountKey: string | number | null;
  slot: 'primary' | 'split';
  background?: boolean;
}

export function useAgent(lang: string, accountKey: string | number | null) {
  const st = stationOf(accountKey);
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [open, setOpen] = useState<Record<string, Session>>({});
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [splitId, setSplitId] = useState<string | null>(null);
  const [splitOpen, setSplitOpen] = useState(false);

  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(FALLBACK_HARNESSES);
  const [harness, setHarnessState] = useState<string>(() => localStorage.getItem(`${HARNESS_KEY}.${st}`) || 'builtin');
  const [splitHarness, setSplitHarnessState] = useState<string>(
    () => localStorage.getItem(`${SPLIT_HARNESS_KEY}.${st}`) || localStorage.getItem(`${HARNESS_KEY}.${st}`) || 'builtin',
  );
  const [workdir, setWorkdirState] = useState<string | null>(() => loadScopedWorkdir(accountKey));
  const [recentWorkdirs, setRecentWorkdirs] = useState<string[]>(() => loadRecentWorkdirs(accountKey));
  const [clarify, setClarifyState] = useState<boolean>(() => loadClarifyPref(accountKey));
  const [useWorktree, setUseWorktree] = useState(false);
  const [pendingWorktrees, setPendingWorktrees] = useState<ReadonlySet<string>>(new Set());

  const [models, setModels] = useState<AgentModels | null>(null);
  const [modelsError, setModelsError] = useState('');
  const [model, setModelState] = useState(() => localStorage.getItem(`${MODEL_KEY}.${st}`) ?? localStorage.getItem(MODEL_KEY) ?? '');

  const [splitModels, setSplitModels] = useState<AgentModels | null>(null);
  const [splitModelsError, setSplitModelsError] = useState('');
  const [splitModel, setSplitModelState] = useState(
    () => localStorage.getItem(`${SPLIT_MODEL_KEY}.${st}`) ?? localStorage.getItem(`${MODEL_KEY}.${st}`) ?? '',
  );

  const [effort, setEffortState] = useState<Effort>(() => (localStorage.getItem(EFFORT_KEY) as Effort) || 'medium');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [queuedSteers, setQueuedSteers] = useState<Record<string, QueuedSteerItem[]>>({});
  const [pendingStepUp, setPendingStepUp] = useState<PendingAgentStepUp | null>(null);
  const [, bump] = useState(0);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());

  const queueCtl = useRef<SteerQueueController | null>(null);
  if (queueCtl.current === null) {
    queueCtl.current = new SteerQueueController();
    queueCtl.current.resetScope(accountKey);
  }

  const viewing = useRef<string | null>(null);
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const splitIdRef = useRef(splitId);
  splitIdRef.current = splitId;
  const summariesRef = useRef(summaries);
  summariesRef.current = summaries;
  const openRef = useRef(open);
  openRef.current = open;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const splitModelsRef = useRef(splitModels);
  splitModelsRef.current = splitModels;
  const harnessRef = useRef(harness);
  harnessRef.current = harness;
  const splitHarnessRef = useRef(splitHarness);
  splitHarnessRef.current = splitHarness;
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;

  const syncQueueState = useCallback(() => {
    setQueuedSteers(queueCtl.current!.snapshotAllVisible());
    bump((n) => n + 1);
  }, []);

  const markRead = (id: string) =>
    setUnread((u) => {
      if (!u.has(id)) return u;
      const next = new Set(u);
      next.delete(id);
      return next;
    });

  const setWorktreePendingFlag = useCallback((id: string, pending: boolean) => {
    setPendingWorktrees((prev) => {
      if (pending === prev.has(id)) return prev;
      const next = new Set(prev);
      if (pending) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  /** The task on screen right now (null when the task page is not showing). */
  const setViewing = useCallback((id: string | null) => {
    viewing.current = id;
    if (id) markRead(id);
  }, []);

  const genRef = useRef(0);
  const modelReqRef = useRef(0);
  const splitModelReqRef = useRef(0);

  const reloadModels = useCallback(
    (forHarness: string, stationKey: string, preferredModel?: string | null) => {
      const reqId = ++modelReqRef.current;
      setModelsError('');
      agentApi
        .models(forHarness)
        .then((m) => {
          if (reqId !== modelReqRef.current) return;
          setModels(m);
          const saved = localStorage.getItem(`${MODEL_KEY}.${stationKey}.${forHarness}`) ?? localStorage.getItem(`${MODEL_KEY}.${stationKey}`) ?? '';
          setModelState((cur) => {
            if (isSessionModelAvailable(m, preferredModel)) return preferredModel;
            if (saved && m.models.includes(saved)) return saved;
            if (cur && m.models.includes(cur)) return cur;
            return pickPreferredDefaultModel(m);
          });
        })
        .catch((e) => {
          if (reqId === modelReqRef.current) setModelsError(errorText(e, ''));
        });
    },
    [],
  );

  const reloadSplitModels = useCallback(
    (forHarness: string, stationKey: string, preferredModel?: string | null) => {
      const reqId = ++splitModelReqRef.current;
      setSplitModelsError('');
      agentApi
        .models(forHarness)
        .then((m) => {
          if (reqId !== splitModelReqRef.current) return;
          setSplitModels(m);
          const saved =
            localStorage.getItem(`${SPLIT_MODEL_KEY}.${stationKey}.${forHarness}`) ??
            localStorage.getItem(`${MODEL_KEY}.${stationKey}.${forHarness}`) ??
            '';
          setSplitModelState((cur) => {
            if (isSessionModelAvailable(m, preferredModel)) return preferredModel;
            if (saved && m.models.includes(saved)) return saved;
            if (cur && m.models.includes(cur)) return cur;
            return pickPreferredDefaultModel(m);
          });
        })
        .catch((e) => {
          if (reqId === splitModelReqRef.current) setSplitModelsError(errorText(e, ''));
        });
    },
    [],
  );

  useEffect(() => {
    const gen = ++genRef.current;
    const nextStation = stationOf(accountKey);
    const savedHarness = localStorage.getItem(`${HARNESS_KEY}.${nextStation}`) || 'builtin';
    const savedSplitHarness = localStorage.getItem(`${SPLIT_HARNESS_KEY}.${nextStation}`) || savedHarness;
    const savedWorkdir = loadScopedWorkdir(accountKey);

    queueCtl.current!.resetScope(accountKey);
    setSummaries([]);
    setOpen({});
    setCurrentId(null);
    setSplitId(null);
    setSplitOpen(false);
    setUnread(new Set());
    setPendingWorktrees(new Set());
    setModels(null);
    setModelsError('');
    setSplitModels(null);
    setSplitModelsError('');
    setDrafts({});
    setQueuedSteers({});
    setPendingStepUp(null);
    setHarnessState(savedHarness);
    setSplitHarnessState(savedSplitHarness);
    setWorkdirState(savedWorkdir);
    setRecentWorkdirs(loadRecentWorkdirs(accountKey));
    setClarifyState(loadClarifyPref(accountKey));
    setUseWorktree(false);
    bump((n) => n + 1);

    if (accountKey === null) return;

    agentApi
      .harnesses()
      .then((list) => {
        if (gen !== genRef.current || !list.length) return;
        setHarnesses(list);
        const valid = list.find((h) => h.id === savedHarness && (h.installed || h.builtin));
        if (!valid) {
          setHarnessState('builtin');
          reloadModels('builtin', nextStation);
        }
        const validSplit = list.find((h) => h.id === savedSplitHarness && (h.installed || h.builtin));
        if (!validSplit) {
          setSplitHarnessState('builtin');
          reloadSplitModels('builtin', nextStation);
        }
      })
      .catch(() => {});

    agentApi
      .sessions()
      .then((list) => {
        if (gen === genRef.current) setSummaries(list);
      })
      .catch(() => {});

    reloadModels(savedHarness, nextStation);
    reloadSplitModels(savedSplitHarness, nextStation);
  }, [accountKey, reloadModels, reloadSplitModels]);

  const setModel = useCallback(
    (m: string) => {
      const sKey = stationOf(accountKeyRef.current);
      const hKey = harnessRef.current;
      localStorage.setItem(`${MODEL_KEY}.${sKey}.${hKey}`, m);
      localStorage.setItem(`${MODEL_KEY}.${sKey}`, m);
      localStorage.setItem(MODEL_KEY, m);
      setModelState(m);
    },
    [],
  );

  const setSplitModel = useCallback((m: string) => {
    const sKey = stationOf(accountKeyRef.current);
    const hKey = splitHarnessRef.current;
    localStorage.setItem(`${SPLIT_MODEL_KEY}.${sKey}.${hKey}`, m);
    localStorage.setItem(`${SPLIT_MODEL_KEY}.${sKey}`, m);
    setSplitModelState(m);
  }, []);

  const setEffort = useCallback((e: Effort) => {
    localStorage.setItem(EFFORT_KEY, e);
    setEffortState(e);
  }, []);

  const setHarness = useCallback(
    (next: string) => {
      const sKey = stationOf(accountKeyRef.current);
      localStorage.setItem(`${HARNESS_KEY}.${sKey}`, next);
      setHarnessState(next);
      reloadModels(next, sKey);
    },
    [reloadModels],
  );

  const setSplitHarness = useCallback(
    (next: string) => {
      const sKey = stationOf(accountKeyRef.current);
      localStorage.setItem(`${SPLIT_HARNESS_KEY}.${sKey}`, next);
      setSplitHarnessState(next);
      reloadSplitModels(next, sKey);
    },
    [reloadSplitModels],
  );

  const setSessionHarness = useCallback(
    (sessionId: string | null, slot: 'primary' | 'split', next: string) => {
      if (slot === 'split') setSplitHarness(next);
      else setHarness(next);
      if (sessionId) {
        setOpen((o) => (o[sessionId] ? { ...o, [sessionId]: { ...o[sessionId], harness: next } } : o));
        setSummaries((list) => list.map((x) => (x.id === sessionId ? { ...x, harness: next } : x)));
      }
    },
    [setHarness, setSplitHarness],
  );

  const setClarify = useCallback((next: boolean) => {
    const scope = accountKeyRef.current;
    if (scope) {
      try {
        localStorage.setItem(`${CLARIFY_KEY}.${scope}`, next ? '1' : '0');
      } catch {
        /* ignore storage errors */
      }
    }
    setClarifyState(next);
  }, []);

  const setWorkdir = useCallback((dir: string | null) => {
    const scope = accountKeyRef.current;
    saveScopedWorkdir(scope, dir);
    if (dir && scope) {
      setRecentWorkdirs((prev) => {
        const next = [dir, ...prev.filter((p) => p !== dir)].slice(0, 6);
        try {
          localStorage.setItem(`${RECENT_WORKDIRS_KEY}.${scope}`, JSON.stringify(next));
        } catch {
          /* ignore storage errors */
        }
        return next;
      });
    }
    setWorkdirState(dir);
  }, []);

  const setSessionWorkdir = useCallback((sessionId: string, dir: string | null) => {
    setOpen((o) => (o[sessionId] ? { ...o, [sessionId]: { ...o[sessionId], workdir: dir } } : o));
    setSummaries((list) => list.map((x) => (x.id === sessionId ? { ...x, workdir: dir } : x)));
  }, []);

  const loadSessionIfNeeded = useCallback(async (id: string) => {
    const cached = openRef.current[id];
    if (cached) return cached;
    const s = await agentApi.session(id).catch(() => null);
    if (s) setOpen((o) => ({ ...o, [id]: o[id] ?? s }));
    return s;
  }, []);

  const select = useCallback(
    async (id: string | null) => {
      setCurrentId(id);
      currentIdRef.current = id;
      const sKey = stationOf(accountKeyRef.current);
      if (id) {
        const s = await loadSessionIfNeeded(id);
        const sum = summariesRef.current.find((x) => x.id === id);
        const nextHarness = s?.harness ?? sum?.harness ?? null;
        const sessionModel = s?.model ?? sum?.model ?? null;
        if (sessionModel) setModelState(sessionModel);
        if (nextHarness) {
          setHarnessState(nextHarness);
          reloadModels(nextHarness, sKey, sessionModel);
        } else if (modelsRef.current && !isSessionModelAvailable(modelsRef.current, sessionModel)) {
          setModelState(pickPreferredDefaultModel(modelsRef.current));
        }
      } else {
        const savedHarness = localStorage.getItem(`${HARNESS_KEY}.${sKey}`) || 'builtin';
        if (savedHarness !== harnessRef.current) {
          setHarnessState(savedHarness);
          reloadModels(savedHarness, sKey);
        } else if (modelsRef.current) {
          const curModels = modelsRef.current;
          setModelState((cur) => {
            if (cur && curModels.models.includes(cur)) return cur;
            const saved =
              localStorage.getItem(`${MODEL_KEY}.${sKey}.${savedHarness}`) ??
              localStorage.getItem(`${MODEL_KEY}.${sKey}`) ??
              '';
            if (saved && curModels.models.includes(saved)) return saved;
            return pickPreferredDefaultModel(curModels);
          });
        }
      }
    },
    [loadSessionIfNeeded, reloadModels],
  );

  const selectSplit = useCallback(
    async (id: string | null) => {
      setSplitId(id);
      splitIdRef.current = id;
      setSplitOpen(true);
      const sKey = stationOf(accountKeyRef.current);
      if (id) {
        const s = await loadSessionIfNeeded(id);
        const sum = summariesRef.current.find((x) => x.id === id);
        const nextHarness = s?.harness ?? sum?.harness ?? null;
        const sessionModel = s?.model ?? sum?.model ?? null;
        if (sessionModel) setSplitModelState(sessionModel);
        if (nextHarness) {
          setSplitHarnessState(nextHarness);
          reloadSplitModels(nextHarness, sKey, sessionModel);
        } else if (splitModelsRef.current && !isSessionModelAvailable(splitModelsRef.current, sessionModel)) {
          setSplitModelState(pickPreferredDefaultModel(splitModelsRef.current));
        }
      } else if (splitModelsRef.current) {
        const curModels = splitModelsRef.current;
        const curHarness = splitHarnessRef.current;
        setSplitModelState((cur) => {
          if (cur && curModels.models.includes(cur)) return cur;
          const saved =
            localStorage.getItem(`${SPLIT_MODEL_KEY}.${sKey}.${curHarness}`) ??
            localStorage.getItem(`${MODEL_KEY}.${sKey}.${curHarness}`) ??
            '';
          if (saved && curModels.models.includes(saved)) return saved;
          return pickPreferredDefaultModel(curModels);
        });
      }
    },
    [loadSessionIfNeeded, reloadSplitModels],
  );

  const draftKey = currentId ?? NEW_TASK;
  const setDraft = useCallback(
    (f: (d: Draft) => Draft) => setDrafts((m) => ({ ...m, [draftKey]: f(m[draftKey] ?? EMPTY_DRAFT) })),
    [draftKey],
  );

  const getDraftFor = useCallback((id: string | null) => drafts[id ?? '__split_new__'] ?? EMPTY_DRAFT, [drafts]);
  const setDraftFor = useCallback(
    (id: string | null, f: (d: Draft) => Draft) => {
      const k = id ?? '__split_new__';
      setDrafts((m) => ({ ...m, [k]: f(m[k] ?? EMPTY_DRAFT) }));
    },
    [],
  );

  const patchLast = (id: string, f: (t: Turn) => Turn) =>
    setOpen((o) => {
      const s = o[id];
      if (!s || s.turns.length === 0) return o;
      const turns = s.turns.slice();
      turns[turns.length - 1] = f(turns[turns.length - 1]);
      return { ...o, [id]: { ...s, turns } };
    });

  /** Rename, pin or archive; shown at once, rolled back if the save fails. */
  const update = useCallback(async (id: string, patch: SessionPatch) => {
    const before = summariesRef.current;
    setSummaries((l) => l.map((x) => (x.id === id ? { ...x, ...patch } : x)));
    if (patch.title !== undefined) setOpen((o) => (o[id] ? { ...o, [id]: { ...o[id], title: patch.title! } } : o));
    try {
      const saved = await agentApi.updateSession(id, patch);
      setSummaries((l) => l.map((x) => (x.id === id ? saved : x)));
    } catch (e) {
      setSummaries(before);
      throw e;
    }
  }, []);

  const dispatchSendRef = useRef<
    ((
      id: string,
      prompt: string,
      images: Attachment[],
      useModel: string,
      useEffort: Effort,
      useHarness: string,
      targetWorkdir: string | null,
      wantWorktree: boolean,
      useClarify: boolean,
      existingTurn: boolean,
      targetSlot?: 'primary' | 'split',
      background?: boolean,
    ) => Promise<boolean>) | null
  >(null);

  const dispatchAutoFollowUp = useCallback((sessionId: string, scope: string | number | null, entry: SteerQueueEntry) => {
    const fn = dispatchSendRef.current;
    if (!fn || accountKeyRef.current !== scope) return;
    const stillVisibleInSlot =
      (entry.routing.slot === 'split' && splitIdRef.current === sessionId) ||
      (entry.routing.slot === 'primary' && currentIdRef.current === sessionId);
    void fn(
      sessionId,
      entry.prompt,
      entry.images,
      entry.routing.model,
      entry.routing.effort,
      entry.routing.harness,
      entry.routing.workdir,
      false,
      entry.routing.clarify,
      false,
      entry.routing.slot,
      !stillVisibleInSlot,
    ).then((started) => {
      if (!started && accountKeyRef.current === scope) {
        queueCtl.current!.requeueFront(scope, sessionId, entry);
        syncQueueState();
      }
    });
  }, [syncQueueState]);

  const dispatchSend = useCallback(
    async (
      id: string,
      prompt: string,
      images: Attachment[],
      useModel: string,
      useEffort: Effort,
      useHarness: string,
      targetWorkdir: string | null,
      wantWorktree: boolean,
      useClarify: boolean,
      existingTurn: boolean,
      targetSlot: 'primary' | 'split' = 'primary',
      background = false,
    ): Promise<boolean> => {
      const scope = accountKeyRef.current;
      const runToken = queueCtl.current!.startRun(scope, id);
      if (runToken === null) return false;

      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      if (wantWorktree) {
        setWorktreePendingFlag(id, true);
      }
      if (!existingTurn) {
        const turn: Turn = {
          prompt,
          images: images.map((a) => a.data),
          items: [],
          status: 'running',
          started_at: nowMs,
        };
        setOpen((o) => {
          const s = o[id] ?? {
            id,
            title: titleOf(prompt),
            updated_at: now,
            turns: [],
            workdir: targetWorkdir,
            harness: useHarness,
            model: useModel,
          };
          return {
            ...o,
            [id]: {
              ...s,
              updated_at: now,
              workdir: s.workdir !== undefined ? s.workdir : targetWorkdir,
              harness: useHarness,
              model: useModel,
              turns: [...s.turns, turn],
            },
          };
        });
        setSummaries((list) => {
          const prev = list.find((x) => x.id === id);
          return [
            {
              ...prev,
              id,
              title: prev?.title ?? titleOf(prompt),
              updated_at: now,
              workdir: prev ? prev.workdir : targetWorkdir,
              harness: useHarness,
              model: useModel,
            },
            ...list.filter((x) => x.id !== id),
          ];
        });
        if (!background) {
          if (targetSlot === 'split') {
            setSplitId(id);
            splitIdRef.current = id;
          } else {
            setCurrentId(id);
            currentIdRef.current = id;
          }
        }
      }
      bump((n) => n + 1);

      let settledOnce = false;
      const finish = (endKind: 'done' | 'stopped' | 'failed') => {
        if (settledOnce) return;
        settledOnce = true;
        setWorktreePendingFlag(id, false);
        if (accountKeyRef.current !== scope) {
          queueCtl.current!.abortRun(scope, id, runToken);
          return;
        }
        if (viewing.current !== id) setUnread((u) => new Set(u).add(id));

        const existingDraftImages = (draftsRef.current[id]?.images ?? []).length;
        const settled = queueCtl.current!.settleTurn(scope, id, runToken, endKind, existingDraftImages);

        if (settled.kind === 'restore_draft') {
          setDrafts((m) => {
            const cur = m[id] ?? EMPTY_DRAFT;
            const mergedText =
              settled.text && cur.text.trim()
                ? `${settled.text}\n${cur.text}`
                : settled.text || cur.text;
            const mergedImages = [...settled.images, ...cur.images].slice(0, 4);
            return { ...m, [id]: { text: mergedText, images: mergedImages } };
          });
        }

        syncQueueState();

        // Zero-gap handoff: start queued auto-follow-up synchronously before async disk refresh so manual sends cannot collide!
        if (settled.kind === 'auto_send') {
          dispatchAutoFollowUp(id, scope, settled.next);
        }

        agentApi
          .session(id)
          .then((fresh) => {
            if (accountKeyRef.current !== scope || !fresh) return;
            setOpen((o) => ({ ...o, [id]: mergeRefreshedSession(o[id], fresh) }));
            setSummaries((list) =>
              list.map((x) =>
                x.id === id
                  ? {
                      ...x,
                      workdir: fresh.workdir,
                      base_workdir: fresh.base_workdir,
                      worktree_branch: fresh.worktree_branch,
                      harness: fresh.harness,
                      model: fresh.model,
                    }
                  : x,
              ),
            );
          })
          .catch(() => {});
      };

      if (summariesRef.current.find((x) => x.id === id)?.archived) {
        await update(id, { archived: false }).catch(() => {});
      }
      try {
        await agentApi.send(
          {
            session: id,
            prompt,
            images,
            model: useModel,
            effort: useEffort,
            lang,
            harness: useHarness,
            workdir: targetWorkdir,
            use_worktree: wantWorktree,
            clarify: useClarify,
          },
          (e) => {
            if (accountKeyRef.current !== scope) return;
            if (e.type === 'session') {
              setWorktreePendingFlag(id, false);
              setOpen((o) => {
                const s = o[id];
                if (!s) return o;
                return {
                  ...o,
                  [id]: {
                    ...s,
                    workdir: e.workdir !== undefined ? e.workdir : s.workdir,
                    base_workdir: e.base_workdir !== undefined ? e.base_workdir : s.base_workdir,
                    worktree_branch: e.worktree_branch !== undefined ? e.worktree_branch : s.worktree_branch,
                    harness: e.harness ?? s.harness,
                    model: e.model ?? s.model,
                  },
                };
              });
              setSummaries((list) =>
                list.map((x) =>
                  x.id === id
                    ? {
                        ...x,
                        workdir: e.workdir !== undefined ? e.workdir : x.workdir,
                        base_workdir: e.base_workdir !== undefined ? e.base_workdir : x.base_workdir,
                        worktree_branch: e.worktree_branch !== undefined ? e.worktree_branch : x.worktree_branch,
                        harness: e.harness ?? x.harness,
                        model: e.model ?? x.model,
                      }
                    : x,
                ),
              );
              return;
            }
            if (e.type === 'steer_consumed') {
              if (queueCtl.current!.markConsumed(scope, id, e.ids)) {
                syncQueueState();
              }
              return;
            }
            if (e.type === 'item' && e.item.type === 'steer_message') {
              if (queueCtl.current!.markConsumed(scope, id, [e.item.id])) {
                syncQueueState();
              }
            }
            patchLast(id, (t) => applyEvent(t, e));
            if (e.type === 'done' || e.type === 'stopped' || e.type === 'failed') {
              finish(e.type);
            }
          },
        );
        return true;
      } catch (e) {
        if (accountKeyRef.current !== scope) {
          queueCtl.current!.abortRun(scope, id, runToken);
          setWorktreePendingFlag(id, false);
          return true;
        }
        const code = errorCode(e);
        if (code === 'STEP_UP_REQUIRED') {
          queueCtl.current!.abortRun(scope, id, runToken);
          setWorktreePendingFlag(id, false);
          bump((n) => n + 1);
          setPendingStepUp({
            sessionId: id,
            prompt,
            images,
            model: useModel,
            effort: useEffort,
            harness: useHarness,
            workdir: targetWorkdir,
            useWorktree: wantWorktree,
            clarify: useClarify,
            accountKey: scope,
            slot: targetSlot,
            background,
          });
          return true;
        }
        const kind = code === 'STEP_UP_TOTP_NOT_ENABLED' ? 'auth' : 'other';
        patchLast(id, (t) => applyEvent(t, { type: 'failed', kind, message: errorText(e, '') }));
        finish('failed');
        return true;
      }
    },
    [lang, update, setWorktreePendingFlag, syncQueueState, dispatchAutoFollowUp],
  );
  dispatchSendRef.current = dispatchSend;

  const send = useCallback(
    async (
      prompt: string,
      images: Attachment[],
      overrides?: {
        harness?: string;
        model?: string;
        workdir?: string | null;
        useWorktree?: boolean;
        slot?: 'primary' | 'split';
        sessionId?: string | null;
        background?: boolean;
      },
    ): Promise<boolean> => {
      const slot = overrides?.slot ?? 'primary';
      const baseId = overrides?.sessionId !== undefined ? overrides.sessionId : slot === 'split' ? splitId : currentId;
      if (baseId && queueCtl.current!.isRunning(baseId)) return false;

      if (baseId && !openRef.current[baseId]) {
        await loadSessionIfNeeded(baseId);
      }

      const id = baseId ?? crypto.randomUUID();
      const existingSession = baseId
        ? (openRef.current[baseId] ?? summariesRef.current.find((x) => x.id === baseId) ?? null)
        : null;
      const slotHarness = slot === 'split' ? splitHarness : harness;
      const slotModel = slot === 'split' ? splitModel : model;
      const { effectiveHarness, effectiveWorkdir } = resolveTurnRouting({
        existingSession,
        defaultHarness: slotHarness,
        defaultWorkdir: workdir,
        overrides,
      });
      const effectiveModel = overrides?.model ?? slotModel;
      const effectiveWorktree = !baseId && Boolean(effectiveWorkdir) && (overrides?.useWorktree ?? useWorktree);
      const accepted = await dispatchSend(
        id,
        prompt,
        images,
        effectiveModel,
        effort,
        effectiveHarness,
        effectiveWorkdir,
        effectiveWorktree,
        clarify,
        false,
        slot,
        Boolean(overrides?.background),
      );
      if (accepted && effectiveWorktree) setUseWorktree(false);
      return accepted;
    },
    [currentId, splitId, loadSessionIfNeeded, dispatchSend, model, splitModel, effort, harness, splitHarness, workdir, useWorktree, clarify],
  );

  /** Queues a follow-up note or immediately interrupts & steers an active turn. */
  const steer = useCallback(
    async (
      prompt: string,
      images: Attachment[],
      opts?: {
        sessionId?: string | null;
        slot?: 'primary' | 'split';
        interrupt?: boolean;
      },
    ): Promise<boolean> => {
      const scope = accountKeyRef.current;
      const slot = opts?.slot ?? 'primary';
      const target = opts?.sessionId !== undefined ? opts.sessionId : slot === 'split' ? splitIdRef.current : currentIdRef.current;
      if (!target) {
        return send(prompt, images, { slot, sessionId: null });
      }
      if (!queueCtl.current!.isRunning(target, scope)) {
        return send(prompt, images, { slot, sessionId: target });
      }

      const existing = openRef.current[target] ?? summariesRef.current.find((x) => x.id === target) ?? null;
      const slotHarness = slot === 'split' ? splitHarnessRef.current : harnessRef.current;
      const slotModel = slot === 'split' ? splitModel : model;
      const frozenRouting = {
        harness: existing?.harness ?? slotHarness,
        model: existing?.model ?? slotModel,
        effort,
        workdir: existing ? (existing.workdir ?? null) : workdir,
        clarify,
        slot,
      };

      const steerId = crypto.randomUUID();
      const interrupt = Boolean(opts?.interrupt);

      // Enqueue synchronously BEFORE IPC so fast `steer_consumed` channel events cannot race ahead of insert (M2).
      const inserted = queueCtl.current!.enqueuePending(scope, target, {
        id: steerId,
        prompt,
        images,
        createdAt: Date.now(),
        interrupt,
        routing: frozenRouting,
      });
      if (!inserted) return false;
      syncQueueState();

      let accepted = false;
      try {
        const res = await agentApi.steer({
          session: target,
          id: steerId,
          prompt,
          images,
          interrupt,
        });
        accepted = Boolean(res.accepted);
      } catch {
        accepted = false;
      }

      const resolved = queueCtl.current!.resolveSteerIpc(scope, target, steerId, accepted);
      syncQueueState();

      if (resolved.kind === 'backend_queued' && resolved.needsBackendCancel) {
        const removed = await agentApi.cancelSteer(target, steerId).catch(() => false);
        queueCtl.current!.completeBackendCancel(scope, target, steerId, removed);
        syncQueueState();
      } else if (resolved.kind === 'stop_for_interrupt') {
        agentApi.stop(target).catch(() => {});
      } else if (resolved.kind === 'dispatch_now') {
        dispatchAutoFollowUp(target, scope, resolved.entry);
      }

      return true;
    },
    [send, splitModel, model, effort, workdir, clarify, syncQueueState, dispatchAutoFollowUp],
  );

  const cancelSteer = useCallback(
    async (sessionId: string | null, steerId: string): Promise<QueuedSteerItem | null> => {
      if (!sessionId) return null;
      const scope = accountKeyRef.current;
      const outcome = queueCtl.current!.beginCancel(scope, sessionId, steerId);
      syncQueueState();
      if (outcome.kind === 'none') return null;
      if (outcome.kind === 'removed_local') return outcome.entry;

      const removed = await agentApi.cancelSteer(sessionId, outcome.entry.id).catch(() => false);
      const finalized = queueCtl.current!.completeBackendCancel(scope, sessionId, outcome.entry.id, removed);
      syncQueueState();
      return finalized;
    },
    [syncQueueState],
  );

  const recallLastSteer = useCallback(
    async (sessionId: string | null): Promise<QueuedSteerItem | null> => {
      if (!sessionId) return null;
      const scope = accountKeyRef.current;
      const outcome = queueCtl.current!.beginCancel(scope, sessionId);
      syncQueueState();
      if (outcome.kind === 'none') return null;
      if (outcome.kind === 'removed_local') return outcome.entry;

      const removed = await agentApi.cancelSteer(sessionId, outcome.entry.id).catch(() => false);
      const finalized = queueCtl.current!.completeBackendCancel(scope, sessionId, outcome.entry.id, removed);
      syncQueueState();
      return finalized;
    },
    [syncQueueState],
  );

  const promoteSteerToInterrupt = useCallback(
    async (sessionId: string | null, steerId: string, slot: 'primary' | 'split' = 'primary'): Promise<void> => {
      if (!sessionId) return;
      const cancelled = await cancelSteer(sessionId, steerId);
      if (!cancelled) return;
      await steer(cancelled.prompt, cancelled.images, {
        sessionId,
        slot,
        interrupt: true,
      });
    },
    [cancelSteer, steer],
  );

  const getQueuedSteers = useCallback(
    (sessionId: string | null): readonly QueuedSteerItem[] => {
      if (!sessionId) return EMPTY_QUEUE;
      return queuedSteers[sessionId] ?? EMPTY_QUEUE;
    },
    [queuedSteers],
  );

  const retryStepUp = useCallback(async () => {
    const req = pendingStepUp;
    setPendingStepUp(null);
    if (!req || req.accountKey !== accountKeyRef.current) return;
    await dispatchSend(
      req.sessionId,
      req.prompt,
      req.images,
      req.model,
      req.effort,
      req.harness,
      req.workdir,
      req.useWorktree,
      req.clarify,
      true,
      req.slot,
      Boolean(req.background),
    );
  }, [pendingStepUp, dispatchSend]);

  const cancelStepUp = useCallback(() => {
    const req = pendingStepUp;
    setPendingStepUp(null);
    if (!req || req.accountKey !== accountKeyRef.current) return;
    setDrafts((m) => ({ ...m, [req.sessionId]: { text: req.prompt, images: req.images } }));
    setOpen((o) => {
      const s = o[req.sessionId];
      if (!s || s.turns.length === 0) return o;
      const turns = s.turns.slice(0, -1);
      if (turns.length === 0) {
        const next = { ...o };
        delete next[req.sessionId];
        return next;
      }
      return { ...o, [req.sessionId]: { ...s, turns } };
    });
  }, [pendingStepUp]);

  const stop = useCallback(
    (id?: string | null) => {
      const target = id ?? currentIdRef.current;
      if (target) agentApi.stop(target).catch(() => {});
    },
    [],
  );

  /** Answers a question the agent asked in the open task's running turn. */
  const answer = useCallback(
    (request: string, answers: Record<string, string[]>, sessionId?: string | null) => {
      const target = sessionId ?? currentIdRef.current;
      return target ? agentApi.answer(target, request, answers) : Promise.resolve();
    },
    [],
  );

  const remove = useCallback(
    async (id: string) => {
      const scope = accountKeyRef.current;
      queueCtl.current!.deleteSession(scope, id);
      syncQueueState();
      await agentApi.deleteSession(id).catch(() => {});
      setSummaries((l) => l.filter((x) => x.id !== id));
      setOpen(({ [id]: _, ...rest }) => rest);
      setDrafts(({ [id]: _, ...rest }) => rest);
      setWorktreePendingFlag(id, false);
      markRead(id);
      if (currentIdRef.current === id) {
        setCurrentId(null);
        currentIdRef.current = null;
      }
      if (splitIdRef.current === id) {
        setSplitId(null);
        splitIdRef.current = null;
      }
    },
    [setWorktreePendingFlag, syncQueueState],
  );

  const reloadModelsNow = useCallback(() => {
    reloadModels(harnessRef.current, stationOf(accountKeyRef.current));
  }, [reloadModels]);

  const isAwaitingInput = useCallback(
    (id: string | null): boolean => {
      if (!id || !queueCtl.current!.isRunning(id)) return false;
      const s = open[id];
      if (!s || s.turns.length === 0) return false;
      return isTurnAwaitingInput(s.turns[s.turns.length - 1]);
    },
    [open],
  );

  return {
    summaries,
    current: currentId ? (open[currentId] ?? null) : null,
    currentId,
    splitSession: splitId ? (open[splitId] ?? null) : null,
    splitId,
    splitOpen,
    setSplitOpen,
    selectSplit,
    isRunning: (id: string | null) => queueCtl.current!.isRunning(id),
    isAwaitingInput,
    isWorktreePending: (id: string | null) => !!id && pendingWorktrees.has(id),
    isUnread: (id: string) => unread.has(id),
    setViewing,
    update,
    draft: drafts[draftKey] ?? EMPTY_DRAFT,
    setDraft,
    getDraftFor,
    setDraftFor,
    getQueuedSteers,
    steer,
    cancelSteer,
    recallLastSteer,
    promoteSteerToInterrupt,
    harnesses,
    harness,
    setHarness,
    splitHarness,
    setSplitHarness,
    setSessionHarness,
    workdir,
    recentWorkdirs,
    setWorkdir,
    setSessionWorkdir,
    clarify,
    setClarify,
    useWorktree,
    setUseWorktree,
    models,
    modelsError,
    reloadModels: reloadModelsNow,
    model,
    setModel,
    splitModels,
    splitModelsError,
    splitModel,
    setSplitModel,
    effort,
    setEffort,
    select,
    send,
    stop,
    answer,
    remove,
    pendingStepUp,
    retryStepUp,
    cancelStepUp,
  };
}

export type Agent = ReturnType<typeof useAgent>;
