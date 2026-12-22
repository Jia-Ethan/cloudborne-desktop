import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentApi,
  applyEvent,
  type AgentModels,
  type Attachment,
  type Effort,
  type HarnessInfo,
  type Session,
  type SessionPatch,
  type SessionSummary,
  type Turn,
} from './agent';
import { errorCode, errorText } from './api';

const MODEL_KEY = 'cloudborne.agent.model';
const HARNESS_KEY = 'cloudborne.agent.harness';
const WORKDIR_KEY = 'cloudborne.agent.workdir';
const EFFORT_KEY = 'cloudborne.agent.effort';
const NEW_TASK = '';
const EMPTY_DRAFT: Draft = { text: '', images: [] };

const FALLBACK_HARNESSES: HarnessInfo[] = [
  { id: 'builtin', name: 'Cloudborne Built-in', installed: true, builtin: true },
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

function pickPreferredDefaultModel(m: AgentModels): string {
  if (m.default && m.models.includes(m.default)) return m.default;
  const ds = m.models.find((id) => id.toLowerCase().startsWith('deepseek') && !id.includes('lite'));
  if (ds) return ds;
  const anyDs = m.models.find((id) => id.toLowerCase().startsWith('deepseek'));
  if (anyDs) return anyDs;
  return m.models[0] ?? '';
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
  accountKey: string | number | null;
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
  const [workdir, setWorkdirState] = useState<string | null>(() => localStorage.getItem(`${WORKDIR_KEY}.${st}`) || null);
  const [useWorktree, setUseWorktree] = useState(false);

  const [models, setModels] = useState<AgentModels | null>(null);
  const [modelsError, setModelsError] = useState('');
  const [model, setModelState] = useState(() => localStorage.getItem(`${MODEL_KEY}.${st}`) ?? localStorage.getItem(MODEL_KEY) ?? '');
  const [effort, setEffortState] = useState<Effort>(() => (localStorage.getItem(EFFORT_KEY) as Effort) || 'medium');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pendingStepUp, setPendingStepUp] = useState<PendingAgentStepUp | null>(null);
  const running = useRef(new Set<string>());
  const [, bump] = useState(0);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const viewing = useRef<string | null>(null);
  const summariesRef = useRef(summaries);
  summariesRef.current = summaries;
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;

  const markRead = (id: string) =>
    setUnread((u) => {
      if (!u.has(id)) return u;
      const next = new Set(u);
      next.delete(id);
      return next;
    });

  /** The task on screen right now (null when the task page is not showing). */
  const setViewing = useCallback((id: string | null) => {
    viewing.current = id;
    if (id) markRead(id);
  }, []);

  const genRef = useRef(0);
  const modelReqRef = useRef(0);

  const reloadModels = useCallback(
    (forHarness: string, stationKey: string) => {
      const reqId = ++modelReqRef.current;
      setModelsError('');
      agentApi
        .models(forHarness)
        .then((m) => {
          if (reqId !== modelReqRef.current) return;
          setModels(m);
          const saved = localStorage.getItem(`${MODEL_KEY}.${stationKey}`) ?? '';
          setModelState((cur) => {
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

  useEffect(() => {
    const gen = ++genRef.current;
    const nextStation = stationOf(accountKey);
    const savedHarness = localStorage.getItem(`${HARNESS_KEY}.${nextStation}`) || 'builtin';
    const savedWorkdir = localStorage.getItem(`${WORKDIR_KEY}.${nextStation}`) || null;

    setSummaries([]);
    setOpen({});
    setCurrentId(null);
    setSplitId(null);
    setSplitOpen(false);
    setUnread(new Set());
    setModels(null);
    setModelsError('');
    setDrafts({});
    setPendingStepUp(null);
    setHarnessState(savedHarness);
    setWorkdirState(savedWorkdir);
    setUseWorktree(false);

    if (accountKey === null) return;

    agentApi
      .harnesses()
      .then((list) => {
        if (gen !== genRef.current || !list.length) return;
        setHarnesses(list);
        const valid = list.find((h) => h.id === savedHarness && (h.installed || h.builtin));
        if (!valid) {
          setHarnessState('builtin');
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
  }, [accountKey, reloadModels]);

  const setModel = useCallback(
    (m: string) => {
      const sKey = stationOf(accountKeyRef.current);
      localStorage.setItem(`${MODEL_KEY}.${sKey}`, m);
      localStorage.setItem(MODEL_KEY, m);
      setModelState(m);
    },
    [],
  );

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

  const setWorkdir = useCallback((dir: string | null) => {
    const sKey = stationOf(accountKeyRef.current);
    if (dir) localStorage.setItem(`${WORKDIR_KEY}.${sKey}`, dir);
    else localStorage.removeItem(`${WORKDIR_KEY}.${sKey}`);
    setWorkdirState(dir);
  }, []);

  const loadSessionIfNeeded = useCallback(
    async (id: string) => {
      if (!open[id]) {
        const s = await agentApi.session(id).catch(() => null);
        if (s) setOpen((o) => ({ ...o, [id]: o[id] ?? s }));
        return s;
      }
      return open[id];
    },
    [open],
  );

  const select = useCallback(
    async (id: string | null) => {
      setCurrentId(id);
      if (id) {
        const s = await loadSessionIfNeeded(id);
        if (s?.workdir) setWorkdirState(s.workdir);
        if (s?.harness) setHarnessState(s.harness);
      }
    },
    [loadSessionIfNeeded],
  );

  const selectSplit = useCallback(
    async (id: string | null) => {
      setSplitId(id);
      setSplitOpen(true);
      if (id) await loadSessionIfNeeded(id);
    },
    [loadSessionIfNeeded],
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
      existingTurn: boolean,
      targetSlot: 'primary' | 'split' = 'primary',
    ) => {
      const scope = accountKeyRef.current;
      const now = Math.floor(Date.now() / 1000);
      if (!existingTurn) {
        const turn: Turn = { prompt, images: images.map((a) => a.data), items: [], status: 'running' };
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
              workdir: s.workdir ?? targetWorkdir,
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
              workdir: prev?.workdir ?? targetWorkdir,
              harness: useHarness,
              model: useModel,
            },
            ...list.filter((x) => x.id !== id),
          ];
        });
        if (targetSlot === 'split') setSplitId(id);
        else setCurrentId(id);
      }
      running.current.add(id);
      bump((n) => n + 1);
      const finish = () => {
        running.current.delete(id);
        if (viewing.current !== id) setUnread((u) => new Set(u).add(id));
        bump((n) => n + 1);
        // Refresh session metadata (e.g. newly created worktree_branch & workdir)
        agentApi
          .session(id)
          .then((fresh) => {
            if (accountKeyRef.current !== scope || !fresh) return;
            setOpen((o) => ({ ...o, [id]: fresh }));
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
      if (summariesRef.current.find((x) => x.id === id)?.archived) await update(id, { archived: false }).catch(() => {});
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
          },
          (e) => {
            if (accountKeyRef.current !== scope) return;
            patchLast(id, (t) => applyEvent(t, e));
            if (e.type === 'done' || e.type === 'stopped' || e.type === 'failed') finish();
          },
        );
      } catch (e) {
        if (accountKeyRef.current !== scope) {
          running.current.delete(id);
          return;
        }
        const code = errorCode(e);
        if (code === 'STEP_UP_REQUIRED') {
          running.current.delete(id);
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
            accountKey: scope,
          });
          return;
        }
        const kind = code === 'STEP_UP_TOTP_NOT_ENABLED' ? 'auth' : 'other';
        patchLast(id, (t) => applyEvent(t, { type: 'failed', kind, message: errorText(e, '') }));
        finish();
      }
    },
    [lang, update],
  );

  const send = useCallback(
    async (
      prompt: string,
      images: Attachment[],
      overrides?: { harness?: string; model?: string; workdir?: string | null; useWorktree?: boolean; slot?: 'primary' | 'split'; sessionId?: string | null },
    ) => {
      const slot = overrides?.slot ?? 'primary';
      const baseId = overrides?.sessionId !== undefined ? overrides.sessionId : slot === 'split' ? splitId : currentId;
      const id = baseId ?? crypto.randomUUID();
      const existingSession = baseId ? open[baseId] : null;
      const effectiveWorkdir = overrides?.workdir !== undefined ? overrides.workdir : (existingSession?.workdir ?? workdir);
      const effectiveHarness = overrides?.harness ?? existingSession?.harness ?? harness;
      const effectiveModel = overrides?.model ?? model;
      const effectiveWorktree = !baseId && (overrides?.useWorktree ?? useWorktree);
      await dispatchSend(
        id,
        prompt,
        images,
        effectiveModel,
        effort,
        effectiveHarness,
        effectiveWorkdir,
        effectiveWorktree,
        false,
        slot,
      );
      if (effectiveWorktree) setUseWorktree(false);
    },
    [currentId, splitId, open, dispatchSend, model, effort, harness, workdir, useWorktree],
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
      true,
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
      const target = id ?? currentId;
      if (target) agentApi.stop(target).catch(() => {});
    },
    [currentId],
  );

  /** Answers a question the agent asked in the open task's running turn. */
  const answer = useCallback(
    (request: string, answers: Record<string, string[]>, sessionId?: string | null) => {
      const target = sessionId ?? currentId;
      return target ? agentApi.answer(target, request, answers) : Promise.resolve();
    },
    [currentId],
  );

  const remove = useCallback(
    async (id: string) => {
      await agentApi.deleteSession(id).catch(() => {});
      setSummaries((l) => l.filter((x) => x.id !== id));
      setOpen(({ [id]: _, ...rest }) => rest);
      setDrafts(({ [id]: _, ...rest }) => rest);
      markRead(id);
      if (currentId === id) setCurrentId(null);
      if (splitId === id) setSplitId(null);
    },
    [currentId, splitId],
  );

  const reloadModelsNow = useCallback(() => {
    reloadModels(harness, stationOf(accountKeyRef.current));
  }, [harness, reloadModels]);

  return {
    summaries,
    current: currentId ? (open[currentId] ?? null) : null,
    currentId,
    splitSession: splitId ? (open[splitId] ?? null) : null,
    splitId,
    splitOpen,
    setSplitOpen,
    selectSplit,
    isRunning: (id: string | null) => !!id && running.current.has(id),
    isUnread: (id: string) => unread.has(id),
    setViewing,
    update,
    draft: drafts[draftKey] ?? EMPTY_DRAFT,
    setDraft,
    getDraftFor,
    setDraftFor,
    harnesses,
    harness,
    setHarness,
    workdir,
    setWorkdir,
    useWorktree,
    setUseWorktree,
    models,
    modelsError,
    reloadModels: reloadModelsNow,
    model,
    effort,
    setModel,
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
