import { useCallback, useEffect, useRef, useState } from 'react';
import { agentApi, applyEvent, type AgentModels, type Attachment, type Effort, type Session, type SessionPatch, type SessionSummary, type Turn } from './agent';
import { errorText } from './api';

const MODEL_KEY = 'cloudborne.agent.model';
const NEW_TASK = '';
const EMPTY_DRAFT: Draft = { text: '', images: [] };

/** What the composer holds before it is sent. */
export interface Draft {
  text: string;
  images: Attachment[];
}
const EFFORT_KEY = 'cloudborne.agent.effort';

/** First line of the first prompt, as the sidebar shows it. */
export function titleOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0] ?? '';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

/**
 * Task sessions and the turn in flight. Lives above the views so a running
 * task keeps streaming while the user is on another page. Task history is kept
 * per install; the model list depends on the account's groups, so it reloads
 * when `account` (the signed-in user id) changes. A running turn keeps the key
 * it started with. Unsent drafts are kept per task (and one for the new-task
 * page) so leaving the page doesn't lose them. A task that ends while the
 * user is not looking at it is marked unread until they open it (in memory
 * only, like Claude's sidebar dot).
 */
export function useAgent(lang: string, accountKey: string | number | null) {
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [open, setOpen] = useState<Record<string, Session>>({});
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [models, setModels] = useState<AgentModels | null>(null);
  const [modelsError, setModelsError] = useState('');
  const [model, setModelState] = useState(() => localStorage.getItem(MODEL_KEY) ?? '');
  const [effort, setEffortState] = useState<Effort>(() => (localStorage.getItem(EFFORT_KEY) as Effort) || 'medium');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const running = useRef(new Set<string>());
  const [, bump] = useState(0);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const viewing = useRef<string | null>(null);
  const summariesRef = useRef(summaries);
  summariesRef.current = summaries;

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

  useEffect(() => {
    const gen = ++genRef.current;
    setSummaries([]);
    setOpen({});
    setCurrentId(null);
    setUnread(new Set());
    setModels(null);
    setModelsError('');
    setDrafts({});
    if (accountKey === null) return;
    agentApi
      .sessions()
      .then((list) => {
        if (gen === genRef.current) setSummaries(list);
      })
      .catch(() => {});
    agentApi
      .models()
      .then((m) => {
        if (gen !== genRef.current) return;
        setModels(m);
        setModelState((cur) => (m.models.includes(cur) ? cur : (m.default ?? '')));
      })
      .catch((e) => {
        if (gen === genRef.current) setModelsError(errorText(e, ''));
      });
  }, [accountKey]);

  const setModel = useCallback((m: string) => {
    localStorage.setItem(MODEL_KEY, m);
    setModelState(m);
  }, []);
  const setEffort = useCallback((e: Effort) => {
    localStorage.setItem(EFFORT_KEY, e);
    setEffortState(e);
  }, []);

  const select = useCallback(
    async (id: string | null) => {
      setCurrentId(id);
      if (id && !open[id]) {
        const s = await agentApi.session(id).catch(() => null);
        if (s) setOpen((o) => ({ ...o, [id]: o[id] ?? s }));
      }
    },
    [open],
  );

  const draftKey = currentId ?? NEW_TASK;
  const setDraft = useCallback(
    (f: (d: Draft) => Draft) => setDrafts((m) => ({ ...m, [draftKey]: f(m[draftKey] ?? EMPTY_DRAFT) })),
    [draftKey],
  );

  const patchLast = (id: string, f: (t: Turn) => Turn) =>
    setOpen((o) => {
      const s = o[id];
      if (!s) return o;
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

  const send = useCallback(
    async (prompt: string, images: Attachment[]) => {
      const id = currentId ?? crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const turn: Turn = { prompt, images: images.map((a) => a.data), items: [], status: 'running' };
      setOpen((o) => {
        const s = o[id] ?? { id, title: titleOf(prompt), updated_at: now, turns: [] };
        return { ...o, [id]: { ...s, updated_at: now, turns: [...s.turns, turn] } };
      });
      setSummaries((list) => {
        const prev = list.find((x) => x.id === id);
        return [{ ...prev, id, title: prev?.title ?? titleOf(prompt), updated_at: now }, ...list.filter((x) => x.id !== id)];
      });
      setCurrentId(id);
      running.current.add(id);
      bump((n) => n + 1);
      const finish = () => {
        running.current.delete(id);
        if (viewing.current !== id) setUnread((u) => new Set(u).add(id));
        bump((n) => n + 1);
      };
      // Writing to an archived task brings it back to the list.
      if (summariesRef.current.find((x) => x.id === id)?.archived) await update(id, { archived: false }).catch(() => {});
      try {
        await agentApi.send({ session: id, prompt, images, model, effort, lang }, (e) => {
          patchLast(id, (t) => applyEvent(t, e));
          if (e.type === 'done' || e.type === 'stopped' || e.type === 'failed') finish();
        });
      } catch (e) {
        patchLast(id, (t) => applyEvent(t, { type: 'failed', kind: 'other', message: errorText(e, '') }));
        finish();
      }
    },
    [currentId, model, effort, lang, update],
  );

  const stop = useCallback(() => {
    if (currentId) agentApi.stop(currentId).catch(() => {});
  }, [currentId]);

  /** Answers a question the agent asked in the open task's running turn. */
  const answer = useCallback(
    (request: string, answers: Record<string, string[]>) =>
      currentId ? agentApi.answer(currentId, request, answers) : Promise.resolve(),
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
    },
    [currentId],
  );

  return {
    summaries,
    current: currentId ? (open[currentId] ?? null) : null,
    currentId,
    isRunning: (id: string | null) => !!id && running.current.has(id),
    isUnread: (id: string) => unread.has(id),
    setViewing,
    update,
    draft: drafts[draftKey] ?? EMPTY_DRAFT,
    setDraft,
    models,
    modelsError,
    model,
    effort,
    setModel,
    setEffort,
    select,
    send,
    stop,
    answer,
    remove,
  };
}

export type Agent = ReturnType<typeof useAgent>;
