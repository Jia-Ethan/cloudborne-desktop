import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentApi,
  applyEvent,
  applyEvents,
  confirmsTurnPersistence,
  credentialCacheKey,
  DEFAULT_CREDENTIAL,
  isScratchPath,
  isTurnAwaitingInput,
  normalizeCredentialSelection,
  normalizeEffort,
  type AgentEvent,
  type AgentModels,
  type Attachment,
  type CompactSessionResult,
  type CredentialKind,
  type CredentialSelection,
  type CustomApiKeyProfile,
  type Effort,
  type HarnessInfo,
  type PermissionMode,
  type QueuedSteerItem,
  type SaveCustomApiKeyInput,
  type Session,
  type SessionPatch,
  type SessionSummary,
  type SkillInfo,
  type TextAttachment,
  type Turn,
} from './agent';
import { errorCode, errorText } from './api';
import {
  MAX_ATTACHMENTS_PER_TURN,
  MAX_TEXT_ATTACHMENTS_PER_TURN,
  SteerQueueController,
  type SteerQueueEntry,
} from './steerQueue';

const MODEL_KEY = 'cloudborne.agent.model';
const SPLIT_MODEL_KEY = 'cloudborne.agent.splitModel';
const HARNESS_KEY = 'cloudborne.agent.harness';
const SPLIT_HARNESS_KEY = 'cloudborne.agent.splitHarness';
const CREDENTIAL_KEY = 'cloudborne.agent.cred';
const WORKDIR_KEY = 'cloudborne.agent.workdir';
const RECENT_WORKDIRS_KEY = 'cloudborne.agent.recentDirs';
const CLARIFY_KEY = 'cloudborne.agent.clarify';
const PERMISSION_KEY = 'cloudborne.agent.permission';
const EFFORT_KEY = 'cloudborne.agent.effort';
const NEW_TASK = '';
const EMPTY_DRAFT: Draft = { text: '', images: [] };
const EMPTY_QUEUE: readonly QueuedSteerItem[] = [];

interface StoredWorkdirEntry {
  path: string;
  trusted?: boolean;
}

function parseStoredWorkdir(raw: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredWorkdirEntry>;
      if (typeof parsed.path === 'string' && parsed.path.trim() !== '') {
        return parsed.trusted || !isScratchPath(parsed.path) ? parsed.path : null;
      }
      return null;
    } catch {
      return null;
    }
  }
  return !isScratchPath(raw) ? raw : null;
}

export function loadScopedWorkdir(accountKey: string | number | null): string | null {
  if (!accountKey) return null;
  try {
    return parseStoredWorkdir(localStorage.getItem(`${WORKDIR_KEY}.${accountKey}`));
  } catch {
    return null;
  }
}

export function saveScopedWorkdir(
  accountKey: string | number | null,
  dir: string | null,
  opts?: { trustNonScratch?: boolean },
): void {
  if (!accountKey) return;
  try {
    if (dir && (opts?.trustNonScratch || !isScratchPath(dir))) {
      const payload =
        opts?.trustNonScratch && isScratchPath(dir)
          ? JSON.stringify({ path: dir, trusted: true })
          : dir;
      localStorage.setItem(`${WORKDIR_KEY}.${accountKey}`, payload);
    } else {
      localStorage.removeItem(`${WORKDIR_KEY}.${accountKey}`);
    }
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

export function normalizePermissionMode(raw: string | null | undefined): PermissionMode {
  if (raw === 'ask' || raw === 'workspace' || raw === 'full') return raw;
  return 'workspace';
}

export function loadPermissionPref(accountKey: string | number | null): PermissionMode {
  if (!accountKey) return 'workspace';
  try {
    return normalizePermissionMode(
      localStorage.getItem(`${PERMISSION_KEY}.${accountKey}`) ?? localStorage.getItem(PERMISSION_KEY),
    );
  } catch {
    return 'workspace';
  }
}

export function loadRecentWorkdirs(accountKey: string | number | null): string[] {
  if (!accountKey) return [];
  try {
    const raw = localStorage.getItem(`${RECENT_WORKDIRS_KEY}.${accountKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() !== '' && !isScratchPath(item)) {
        out.push(item);
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as Partial<StoredWorkdirEntry>).path === 'string' &&
        (item as Partial<StoredWorkdirEntry>).path!.trim() !== '' &&
        ((item as Partial<StoredWorkdirEntry>).trusted || !isScratchPath((item as Partial<StoredWorkdirEntry>).path))
      ) {
        out.push((item as StoredWorkdirEntry).path);
      }
      if (out.length >= 6) break;
    }
    return out;
  } catch {
    return [];
  }
}

const FALLBACK_HARNESSES: HarnessInfo[] = [
  { id: 'builtin', name: 'Cloudborne Code', installed: true, builtin: true, supports_local_account: false },
  { id: 'claude', name: 'Claude Code', installed: false, supports_local_account: true },
  { id: 'codex', name: 'Codex', installed: false, supports_local_account: true },
  { id: 'antigravity', name: 'Antigravity', installed: false, supports_local_account: true },
  { id: 'dsh', name: 'DSH', installed: false, supports_local_account: true },
  { id: 'grok', name: 'Grok Build', installed: false, supports_local_account: true },
  { id: 'kimi', name: 'Kimi Code', installed: false, supports_local_account: true },
  { id: 'pi', name: 'Pi', installed: false, supports_local_account: true },
  { id: 'qwen', name: 'Qwen Code', installed: false, supports_local_account: true },
  { id: 'zcode', name: 'ZCode', installed: false, supports_local_account: true },
  { id: 'opencode', name: 'OpenCode', installed: false, supports_local_account: true },
];

export function loadScopedCredentialForHarness(
  accountKey: string | number | null,
  station: string,
  harness: string,
  validKeyIds?: ReadonlySet<string>,
): CredentialSelection {
  if (harness === 'builtin') {
    const rawBuiltin = readRawCredential(accountKey, station, harness);
    return normalizeCredentialSelection(rawBuiltin, { supportsLocal: false, validKeyIds });
  }
  const raw = readRawCredential(accountKey, station, harness);
  return normalizeCredentialSelection(raw, { supportsLocal: true, validKeyIds });
}

function readRawCredential(
  accountKey: string | number | null,
  station: string,
  harness: string,
): Partial<CredentialSelection> | null {
  try {
    const raw =
      (accountKey ? localStorage.getItem(`${CREDENTIAL_KEY}.${accountKey}.${harness}`) : null) ??
      localStorage.getItem(`${CREDENTIAL_KEY}.${station}.${harness}`);
    if (!raw) return null;
    return JSON.parse(raw) as Partial<CredentialSelection>;
  } catch {
    return null;
  }
}

export function saveScopedCredentialForHarness(
  accountKey: string | number | null,
  station: string,
  harness: string,
  cred: CredentialSelection,
): void {
  try {
    const serialized = JSON.stringify(cred);
    if (accountKey) localStorage.setItem(`${CREDENTIAL_KEY}.${accountKey}.${harness}`, serialized);
    localStorage.setItem(`${CREDENTIAL_KEY}.${station}.${harness}`, serialized);
  } catch {
    /* ignore storage errors */
  }
}

export function credentialFromSession(
  s: Pick<Session, 'harness' | 'credential_kind' | 'credential_key_id'> | null | undefined,
  fallbackHarness: string,
  validKeyIds?: ReadonlySet<string>,
): CredentialSelection | null {
  if (!s || !s.credential_kind) return null;
  const effectiveHarness = s.harness ?? fallbackHarness;
  return normalizeCredentialSelection(
    {
      kind: s.credential_kind as CredentialKind,
      key_id: s.credential_key_id ?? null,
    },
    { supportsLocal: effectiveHarness !== 'builtin', validKeyIds },
  );
}

/** What the composer holds before it is sent. */
export interface Draft {
  text: string;
  images: Attachment[];
  /** Attached text/code documents sent alongside the prompt. */
  files?: TextAttachment[];
  /** Pinned workdir snapshot for a new-task draft once `@file` mentions are chosen (H01). */
  workdir?: string | null;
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

/** Checks whether an explicit session model is still served (including legacy non-curated models in `all_models` or custom BYOK/local IDs). */
export function isSessionModelAvailable(
  m: AgentModels,
  candidate: string | null | undefined,
  allowArbitrary = false,
): candidate is string {
  if (!candidate || !candidate.trim()) return false;
  if (allowArbitrary) return true;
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

/**
 * Resolves the active model for a new task or loaded session:
 * - Opening a historical session honors its saved session model when still served.
 * - Otherwise (startup / new task / harness switch), always restores the user's
 *   last explicitly remembered model before falling back to the catalog default.
 */
export function resolveCatalogModel(opts: {
  catalog: AgentModels;
  sessionPreferred?: string | null;
  sessionMatches?: boolean;
  saved?: string | null;
  current?: string | null;
  isNewTask?: boolean;
  allowArbitrary?: boolean;
}): string {
  const {
    catalog,
    sessionPreferred,
    sessionMatches = true,
    saved,
    current,
    isNewTask = false,
    allowArbitrary = false,
  } = opts;
  if (!isNewTask && sessionMatches && isSessionModelAvailable(catalog, sessionPreferred, allowArbitrary)) {
    return sessionPreferred;
  }
  if (saved && isSessionModelAvailable(catalog, saved, allowArbitrary)) {
    return saved;
  }
  if (!isNewTask && current && (allowArbitrary ? Boolean(current.trim()) : catalog.models.includes(current))) {
    return current;
  }
  return pickPreferredDefaultModel(catalog);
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
 * Merges a refreshed disk session without wiping live in-memory running turns,
 * local-only pre-persistence failed turns, or newer workdir bindings/switches (H-05, H02).
 */
export function mergeRefreshedSession(
  local: Session | undefined,
  fresh: Session,
  opts?: { preserveLiveTurns?: boolean; preserveWorkdir?: boolean },
): Session {
  if (!local) return fresh;
  const workdirFields = opts?.preserveWorkdir
    ? {
        workdir: local.workdir,
        base_workdir: local.base_workdir,
        worktree_branch: local.worktree_branch,
        workdir_is_scratch: local.workdir_is_scratch,
      }
    : {
        workdir: fresh.workdir !== undefined ? fresh.workdir : local.workdir,
        base_workdir: fresh.base_workdir !== undefined ? fresh.base_workdir : local.base_workdir,
        worktree_branch: fresh.worktree_branch !== undefined ? fresh.worktree_branch : local.worktree_branch,
        workdir_is_scratch:
          fresh.workdir_is_scratch !== undefined ? fresh.workdir_is_scratch : local.workdir_is_scratch,
      };
  if (opts?.preserveLiveTurns) {
    return {
      ...local,
      ...workdirFields,
      harness: fresh.harness ?? local.harness,
      model: fresh.model ?? local.model,
    };
  }
  const lastLocal = local.turns[local.turns.length - 1];
  // Preserve a trailing pre-persistence failed turn ONLY when no newer persisted turn superseded it.
  const persistedLocalCount = local.turns.filter((t) => !t.local_only).length;
  if (
    lastLocal &&
    lastLocal.status === 'failed' &&
    (lastLocal.local_only || fresh.turns.length < local.turns.length) &&
    fresh.turns.length <= persistedLocalCount
  ) {
    return {
      ...fresh,
      ...workdirFields,
      turns: [...fresh.turns, lastLocal],
    };
  }
  return {
    ...fresh,
    ...workdirFields,
  };
}

export interface PendingAgentStepUp {
  sessionId: string;
  prompt: string;
  images: Attachment[];
  attachments?: TextAttachment[];
  model: string;
  effort: Effort;
  harness: string;
  credential: CredentialSelection;
  workdir: string | null;
  useWorktree: boolean;
  clarify: boolean;
  permissionMode: PermissionMode;
  accountKey: string | number | null;
  slot: 'primary' | 'split';
  background?: boolean;
  fromQueueEntry?: SteerQueueEntry;
}

/** A slot may change harness/credential and open New Task before React renders either change. */
function useModelCatalog(
  slot: 'primary' | 'split',
  station: string,
  accountKeyRef: { current: string | number | null },
  sessionIdRef: { current: string | null },
  validKeyIdsRef: { current: ReadonlySet<string> | undefined },
) {
  const split = slot === 'split';
  const [harness, setHarness] = useState(() =>
    (split && localStorage.getItem(`${SPLIT_HARNESS_KEY}.${station}`)) ||
    localStorage.getItem(`${HARNESS_KEY}.${station}`) || 'builtin',
  );
  const harnessRef = useRef(harness);
  const [credential, setCredential] = useState<CredentialSelection>(() =>
    loadScopedCredentialForHarness(accountKeyRef.current, station, harness, validKeyIdsRef.current),
  );
  const credentialRef = useRef<CredentialSelection>(credential);
  const [model, setModel] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [loaded, setLoaded] = useState<{ harness: string; credKey: string; catalog: AgentModels } | null>(null);
  const loadedRef = useRef(loaded);
  const request = useRef(0);
  const loading = useRef(false);

  const savedModel = useCallback((key: string, target: string, cred: CredentialSelection) => {
    const scope = accountKeyRef.current;
    const cKey = credentialCacheKey(cred);
    const isCloudborne = cred.kind === 'cloudborne';
    const scopedByCred = scope ? localStorage.getItem(`${MODEL_KEY}.${scope}.${target}.${cKey}`) : null;
    const stationByCred = localStorage.getItem(`${MODEL_KEY}.${key}.${target}.${cKey}`);
    if (!isCloudborne) {
      if (split) {
        const scopedSplitCred = scope ? localStorage.getItem(`${SPLIT_MODEL_KEY}.${scope}.${target}.${cKey}`) : null;
        return scopedSplitCred ?? localStorage.getItem(`${SPLIT_MODEL_KEY}.${key}.${target}.${cKey}`) ?? scopedByCred ?? stationByCred;
      }
      return scopedByCred ?? stationByCred;
    }
    const scopedPrimary = scopedByCred ?? (scope ? localStorage.getItem(`${MODEL_KEY}.${scope}.${target}`) : null);
    const primary = scopedPrimary ?? stationByCred ?? localStorage.getItem(`${MODEL_KEY}.${key}.${target}`);
    if (split) {
      const scopedSplit =
        (scope ? localStorage.getItem(`${SPLIT_MODEL_KEY}.${scope}.${target}.${cKey}`) : null) ??
        (scope ? localStorage.getItem(`${SPLIT_MODEL_KEY}.${scope}.${target}`) : null);
      return (
        scopedSplit ??
        localStorage.getItem(`${SPLIT_MODEL_KEY}.${key}.${target}.${cKey}`) ??
        localStorage.getItem(`${SPLIT_MODEL_KEY}.${key}.${target}`) ??
        primary ??
        localStorage.getItem(`${SPLIT_MODEL_KEY}.${key}`) ??
        localStorage.getItem(`${MODEL_KEY}.${key}`)
      );
    }
    return primary ?? localStorage.getItem(`${MODEL_KEY}.${key}`) ?? localStorage.getItem(MODEL_KEY);
  }, [split, accountKeyRef]);

  const reset = useCallback((target: string, nextCred?: CredentialSelection) => {
    request.current++;
    loading.current = false;
    setIsLoading(false);
    harnessRef.current = target;
    setHarness(target);
    const resolvedCred =
      nextCred ??
      loadScopedCredentialForHarness(
        accountKeyRef.current,
        stationOf(accountKeyRef.current),
        target,
        validKeyIdsRef.current,
      );
    credentialRef.current = resolvedCred;
    setCredential(resolvedCred);
    loadedRef.current = null;
    setLoaded(null);
    setModel('');
    setError('');
  }, [accountKeyRef, validKeyIdsRef]);

  const catalogFor = useCallback((target: string, cred: CredentialSelection) => {
    const current = loadedRef.current;
    return current?.harness === target && current.credKey === credentialCacheKey(cred)
      ? current.catalog
      : null;
  }, []);

  const reload = useCallback(
    (
      target: string,
      key: string,
      preferred?: string | null,
      expectedSession?: string | null,
      credOverride?: CredentialSelection | null,
      forceRefresh?: boolean,
    ) => {
      const effectiveCred = normalizeCredentialSelection(
        credOverride ??
          (target === harnessRef.current
            ? credentialRef.current
            : loadScopedCredentialForHarness(accountKeyRef.current, key, target, validKeyIdsRef.current)),
        { supportsLocal: target !== 'builtin', validKeyIds: validKeyIdsRef.current },
      );
      const nextCredKey = credentialCacheKey(effectiveCred);
      if (target !== harnessRef.current || nextCredKey !== credentialCacheKey(credentialRef.current)) {
        reset(target, effectiveCred);
      }
      if (preferred) setModel(preferred);
      const id = ++request.current;
      loading.current = true;
      setIsLoading(true);
      setError('');
      const callPromise =
        effectiveCred.kind === 'cloudborne' && !forceRefresh
          ? agentApi.models(target)
          : agentApi.models(target, effectiveCred, forceRefresh);
      callPromise.then((catalog) => {
        if (id !== request.current) return;
        loading.current = false;
        setIsLoading(false);
        loadedRef.current = { harness: target, credKey: nextCredKey, catalog };
        setLoaded(loadedRef.current);
        const matches = expectedSession === undefined || sessionIdRef.current === expectedSession;
        const saved = savedModel(key, target, effectiveCred);
        const isNewTask = expectedSession === null && !preferred;
        const allowArbitrary = effectiveCred.kind === 'api_key' || effectiveCred.kind === 'local';
        setModel((cur) =>
          resolveCatalogModel({
            catalog,
            sessionPreferred: preferred,
            sessionMatches: matches,
            saved,
            current: cur,
            isNewTask,
            allowArbitrary,
          }),
        );
      }).catch((e) => {
        if (id !== request.current) return;
        loading.current = false;
        setIsLoading(false);
        setError(errorText(e, ''));
      });
    },
    [reset, savedModel, sessionIdRef, accountKeyRef, validKeyIdsRef],
  );

  const newTask = useCallback((target: string, key: string) => {
    const targetCred = loadScopedCredentialForHarness(accountKeyRef.current, key, target, validKeyIdsRef.current);
    const catalog = catalogFor(target, targetCred);
    if (!catalog) {
      setModel('');
      reload(target, key, null, null, targetCred);
      return;
    }
    // A late legacy-session response must not overwrite the new task's selection.
    request.current++;
    loading.current = false;
    setIsLoading(false);
    credentialRef.current = targetCred;
    setCredential(targetCred);
    const saved = savedModel(key, target, targetCred);
    const allowArbitrary = targetCred.kind === 'api_key' || targetCred.kind === 'local';
    setModel((cur) =>
      resolveCatalogModel({
        catalog,
        saved,
        current: cur,
        isNewTask: true,
        allowArbitrary,
      }),
    );
  }, [catalogFor, reload, savedModel, accountKeyRef, validKeyIdsRef]);

  const catalogForSteer = useCallback((target: string, key: string, cred?: CredentialSelection) => {
    const targetCred = cred ?? credentialRef.current;
    // An off-screen session uses its frozen route. Never change the visible slot for it.
    if (target !== harnessRef.current || credentialCacheKey(targetCred) !== credentialCacheKey(credentialRef.current)) {
      return null;
    }
    const catalog = catalogFor(target, targetCred);
    if (!catalog && !loading.current) reload(target, key, undefined, undefined, targetCred);
    return catalog;
  }, [catalogFor, reload]);

  return {
    harness,
    harnessRef,
    credential,
    credentialRef,
    model,
    setModel,
    error,
    isLoading,
    reset,
    reload,
    newTask,
    catalogForSteer,
    models:
      loaded?.harness === harness && loaded.credKey === credentialCacheKey(credential)
        ? loaded.catalog
        : null,
  };
}

export function useAgent(lang: string, accountKey: string | number | null) {
  const st = stationOf(accountKey);
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [open, setOpen] = useState<Record<string, Session>>({});
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [splitId, setSplitId] = useState<string | null>(null);
  const [splitOpen, setSplitOpen] = useState(false);

  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(FALLBACK_HARNESSES);
  const [customKeys, setCustomKeys] = useState<CustomApiKeyProfile[]>([]);
  const validKeyIdsRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const [, setCredRev] = useState(0);
  const [workdir, setWorkdirState] = useState<string | null>(() => loadScopedWorkdir(accountKey));
  const [recentWorkdirs, setRecentWorkdirs] = useState<string[]>(() => loadRecentWorkdirs(accountKey));
  const [clarify, setClarifyState] = useState<boolean>(() => loadClarifyPref(accountKey));
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(() => loadPermissionPref(accountKey));
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [useWorktree, setUseWorktree] = useState(false);
  const [pendingWorktrees, setPendingWorktrees] = useState<ReadonlySet<string>>(new Set());

  const [effort, setEffortState] = useState<Effort>(() => normalizeEffort(localStorage.getItem(EFFORT_KEY)));
  const [drafts, setDraftsState] = useState<Record<string, Draft>>({});
  // An IPC can finish after an edit but before React renders it. Apply every write to
  // the same synchronous snapshot so capacity checks and commits see the latest draft.
  const draftsRef = useRef(drafts);
  const setDrafts = useCallback((update: (prev: Record<string, Draft>) => Record<string, Draft>) => {
    draftsRef.current = update(draftsRef.current);
    setDraftsState(draftsRef.current);
  }, []);
  const [queuedSteers, setQueuedSteers] = useState<Record<string, QueuedSteerItem[]>>({});
  const [pendingStepUp, setPendingStepUp] = useState<PendingAgentStepUp | null>(null);
  const [, bump] = useState(0);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());

  const queueCtl = useRef<SteerQueueController | null>(null);
  if (queueCtl.current === null) {
    queueCtl.current = new SteerQueueController();
    queueCtl.current.setActiveScope(accountKey);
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
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;
  const {
    harness,
    harnessRef,
    credential,
    credentialRef,
    models,
    model,
    error: modelsError,
    isLoading: modelsLoading,
    setModel: setModelState,
    reload: reloadModels,
    reset: resetModels,
    newTask: newTaskModels,
    catalogForSteer: primaryCatalogForSteer,
  } = useModelCatalog('primary', st, accountKeyRef, currentIdRef, validKeyIdsRef);
  const {
    harness: splitHarness,
    harnessRef: splitHarnessRef,
    credential: splitCredential,
    credentialRef: splitCredentialRef,
    models: splitModels,
    model: splitModel,
    error: splitModelsError,
    isLoading: splitModelsLoading,
    setModel: setSplitModelState,
    reload: reloadSplitModels,
    reset: resetSplitModels,
    newTask: newSplitTaskModels,
    catalogForSteer: splitCatalogForSteer,
  } = useModelCatalog('split', st, accountKeyRef, splitIdRef, validKeyIdsRef);

  const genRef = useRef(0);
  const primarySelectSeqRef = useRef(0);
  const splitSelectSeqRef = useRef(0);
  const sessionTurnEpochRef = useRef<Record<string, number>>({});

  type DeltaEvent = Extract<AgentEvent, { type: 'delta' }>;
  const deltaQueueRef = useRef<{
    rafId: number | null;
    batches: Map<string, { scope: string | number | null; events: DeltaEvent[] }>;
  }>({ rafId: null, batches: new Map() });

  const clearDeltaQueue = useCallback(() => {
    const q = deltaQueueRef.current;
    if (q.rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(q.rafId);
    }
    q.rafId = null;
    q.batches.clear();
  }, []);

  const flushAllDeltas = useCallback(() => {
    const q = deltaQueueRef.current;
    q.rafId = null;
    if (q.batches.size === 0) return;
    const activeScope = accountKeyRef.current;
    const entries = [...q.batches.entries()];
    q.batches.clear();
    const activeEntries = entries.filter(([, batch]) => batch.scope === activeScope && batch.events.length > 0);
    if (activeEntries.length === 0) return;
    setOpen((o) => {
      let changed = false;
      const next = { ...o };
      for (const [sessionId, batch] of activeEntries) {
        const s = next[sessionId];
        if (!s || s.turns.length === 0) continue;
        const turns = s.turns.slice();
        turns[turns.length - 1] = applyEvents(turns[turns.length - 1], batch.events);
        next[sessionId] = { ...s, turns };
        changed = true;
      }
      return changed ? next : o;
    });
  }, []);

  const flushDeltasFor = useCallback((sessionId: string, scope: string | number | null) => {
    const q = deltaQueueRef.current;
    const batch = q.batches.get(sessionId);
    if (!batch) return;
    q.batches.delete(sessionId);
    if (q.batches.size === 0 && q.rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(q.rafId);
      q.rafId = null;
    }
    if (batch.scope !== scope || accountKeyRef.current !== scope || batch.events.length === 0) return;
    setOpen((o) => {
      const s = o[sessionId];
      if (!s || s.turns.length === 0) return o;
      const turns = s.turns.slice();
      turns[turns.length - 1] = applyEvents(turns[turns.length - 1], batch.events);
      return { ...o, [sessionId]: { ...s, turns } };
    });
  }, []);

  const enqueueDelta = useCallback(
    (sessionId: string, scope: string | number | null, event: DeltaEvent) => {
      if (accountKeyRef.current !== scope) return;
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        setOpen((o) => {
          const s = o[sessionId];
          if (!s || s.turns.length === 0) return o;
          const turns = s.turns.slice();
          turns[turns.length - 1] = applyEvent(turns[turns.length - 1], event);
          return { ...o, [sessionId]: { ...s, turns } };
        });
        return;
      }
      const q = deltaQueueRef.current;
      let batch = q.batches.get(sessionId);
      if (!batch || batch.scope !== scope) {
        batch = { scope, events: [] };
        q.batches.set(sessionId, batch);
      }
      const last = batch.events[batch.events.length - 1];
      if (last && last.id === event.id && last.item_type === event.item_type && last.field === event.field) {
        batch.events[batch.events.length - 1] = { ...last, text: last.text + event.text };
      } else {
        batch.events.push(event);
      }
      if (q.rafId === null) {
        q.rafId = window.requestAnimationFrame(flushAllDeltas);
      }
    },
    [flushAllDeltas],
  );

  useEffect(() => clearDeltaQueue, [clearDeltaQueue]);

  const syncQueueState = useCallback(() => {
    setQueuedSteers(queueCtl.current!.snapshotAllVisible(accountKeyRef.current));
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

  useEffect(() => {
    clearDeltaQueue();
    const gen = ++genRef.current;
    primarySelectSeqRef.current++;
    splitSelectSeqRef.current++;
    const nextStation = stationOf(accountKey);
    const savedHarness = localStorage.getItem(`${HARNESS_KEY}.${nextStation}`) || 'builtin';
    const savedSplitHarness = localStorage.getItem(`${SPLIT_HARNESS_KEY}.${nextStation}`) || savedHarness;
    const savedWorkdir = loadScopedWorkdir(accountKey);

    queueCtl.current!.setActiveScope(accountKey);
    setSummaries([]);
    setOpen({});
    setCurrentId(null);
    currentIdRef.current = null;
    setSplitId(null);
    splitIdRef.current = null;
    setSplitOpen(false);
    setUnread(new Set());
    setPendingWorktrees(new Set());
    resetModels(savedHarness);
    resetSplitModels(savedSplitHarness);
    setDrafts(() => ({}));
    setQueuedSteers(queueCtl.current!.snapshotAllVisible(accountKey));
    setPendingStepUp(null);
    setWorkdirState(savedWorkdir);
    setRecentWorkdirs(loadRecentWorkdirs(accountKey));
    setClarifyState(loadClarifyPref(accountKey));
    setPermissionModeState(loadPermissionPref(accountKey));
    setSkills([]);
    setUseWorktree(false);
    bump((n) => n + 1);

    if (accountKey === null) return;

    Promise.resolve()
      .then(() => agentApi.listCustomKeys())
      .then((keys) => {
        if (gen !== genRef.current || !Array.isArray(keys)) return;
        validKeyIdsRef.current = new Set(keys.map((k) => k.id));
        setCustomKeys(keys);
      })
      .catch(() => {});

    agentApi
      .harnesses()
      .then((list) => {
        if (gen !== genRef.current || !list.length) return;
        setHarnesses(list);
        const valid = list.find((h) => h.id === savedHarness && (h.installed || h.builtin));
        if (!valid && harnessRef.current === savedHarness) {
          reloadModels('builtin', nextStation);
        }
        const validSplit = list.find((h) => h.id === savedSplitHarness && (h.installed || h.builtin));
        if (!validSplit && splitHarnessRef.current === savedSplitHarness) {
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

    reloadModels(savedHarness, nextStation, null, null);
    reloadSplitModels(savedSplitHarness, nextStation, null, null);
  }, [accountKey, reloadModels, reloadSplitModels, resetModels, resetSplitModels, setDrafts, harnessRef, splitHarnessRef]);

  const refreshHarnesses = useCallback(async (): Promise<HarnessInfo[]> => {
    try {
      const list = await agentApi.harnesses();
      if (Array.isArray(list) && list.length > 0) {
        setHarnesses(list);
        return list;
      }
    } catch {
      /* ignore */
    }
    return harnesses;
  }, [harnesses]);

  const getCredentialFor = useCallback(
    (targetHarness: string): CredentialSelection => {
      const scope = accountKeyRef.current;
      return loadScopedCredentialForHarness(scope, stationOf(scope), targetHarness, validKeyIdsRef.current);
    },
    [],
  );

  const setModel = useCallback(
    (m: string) => {
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      const hKey = harnessRef.current;
      const cKey = credentialCacheKey(credentialRef.current);
      if (scope) localStorage.setItem(`${MODEL_KEY}.${scope}.${hKey}.${cKey}`, m);
      localStorage.setItem(`${MODEL_KEY}.${sKey}.${hKey}.${cKey}`, m);
      if (credentialRef.current.kind === 'cloudborne') {
        if (scope) localStorage.setItem(`${MODEL_KEY}.${scope}.${hKey}`, m);
        localStorage.setItem(`${MODEL_KEY}.${sKey}.${hKey}`, m);
        localStorage.setItem(`${MODEL_KEY}.${sKey}`, m);
        localStorage.setItem(MODEL_KEY, m);
      }
      setModelState(m);
    },
    [harnessRef, credentialRef, setModelState],
  );

  const setSplitModel = useCallback((m: string) => {
    const scope = accountKeyRef.current;
    const sKey = stationOf(scope);
    const hKey = splitHarnessRef.current;
    const cKey = credentialCacheKey(splitCredentialRef.current);
    if (scope) localStorage.setItem(`${SPLIT_MODEL_KEY}.${scope}.${hKey}.${cKey}`, m);
    localStorage.setItem(`${SPLIT_MODEL_KEY}.${sKey}.${hKey}.${cKey}`, m);
    if (splitCredentialRef.current.kind === 'cloudborne') {
      if (scope) localStorage.setItem(`${SPLIT_MODEL_KEY}.${scope}.${hKey}`, m);
      localStorage.setItem(`${SPLIT_MODEL_KEY}.${sKey}.${hKey}`, m);
      localStorage.setItem(`${SPLIT_MODEL_KEY}.${sKey}`, m);
    }
    setSplitModelState(m);
  }, [splitHarnessRef, splitCredentialRef, setSplitModelState]);

  const setEffort = useCallback((e: Effort) => {
    const next = normalizeEffort(e);
    localStorage.setItem(EFFORT_KEY, next);
    setEffortState(next);
  }, []);

  const setHarness = useCallback(
    (next: string) => {
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      localStorage.setItem(`${HARNESS_KEY}.${sKey}`, next);
      const nextCred = loadScopedCredentialForHarness(scope, sKey, next, validKeyIdsRef.current);
      reloadModels(next, sKey, undefined, undefined, nextCred);
    },
    [reloadModels],
  );

  const setSplitHarness = useCallback(
    (next: string) => {
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      localStorage.setItem(`${SPLIT_HARNESS_KEY}.${sKey}`, next);
      const nextCred = loadScopedCredentialForHarness(scope, sKey, next, validKeyIdsRef.current);
      reloadSplitModels(next, sKey, undefined, undefined, nextCred);
    },
    [reloadSplitModels],
  );

  const setSessionHarness = useCallback(
    (sessionId: string | null, slot: 'primary' | 'split', next: string) => {
      // Never mutate an actively running session's harness mid-flight (M-02).
      if (sessionId && queueCtl.current!.isRunning(sessionId)) return;
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      const nextCred = loadScopedCredentialForHarness(scope, sKey, next, validKeyIdsRef.current);
      if (slot === 'split') setSplitHarness(next);
      else setHarness(next);
      if (sessionId) {
        setOpen((o) =>
          o[sessionId]
            ? {
                ...o,
                [sessionId]: {
                  ...o[sessionId],
                  harness: next,
                  credential_kind: nextCred.kind,
                  credential_key_id: nextCred.key_id ?? null,
                },
              }
            : o,
        );
        setSummaries((list) =>
          list.map((x) =>
            x.id === sessionId
              ? {
                  ...x,
                  harness: next,
                  credential_kind: nextCred.kind,
                  credential_key_id: nextCred.key_id ?? null,
                }
              : x,
          ),
        );
      }
    },
    [setHarness, setSplitHarness],
  );

  const setSessionCredential = useCallback(
    (
      sessionId: string | null,
      slot: 'primary' | 'split',
      targetHarness: string,
      cred: CredentialSelection,
    ) => {
      if (sessionId && queueCtl.current!.isRunning(sessionId)) return;
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      const normalized = normalizeCredentialSelection(cred, {
        supportsLocal: targetHarness !== 'builtin',
        validKeyIds: validKeyIdsRef.current,
      });
      saveScopedCredentialForHarness(scope, sKey, targetHarness, normalized);
      setCredRev((n) => n + 1);
      if (slot === 'split') {
        if (splitHarnessRef.current === targetHarness) {
          reloadSplitModels(targetHarness, sKey, undefined, sessionId, normalized);
        }
      } else if (harnessRef.current === targetHarness) {
        reloadModels(targetHarness, sKey, undefined, sessionId, normalized);
      }
      if (sessionId) {
        setOpen((o) =>
          o[sessionId]
            ? {
                ...o,
                [sessionId]: {
                  ...o[sessionId],
                  credential_kind: normalized.kind,
                  credential_key_id: normalized.key_id ?? null,
                },
              }
            : o,
        );
        setSummaries((list) =>
          list.map((x) =>
            x.id === sessionId
              ? {
                  ...x,
                  credential_kind: normalized.kind,
                  credential_key_id: normalized.key_id ?? null,
                }
              : x,
          ),
        );
      }
    },
    [harnessRef, splitHarnessRef, reloadModels, reloadSplitModels],
  );

  const saveCustomKey = useCallback(
    async (input: SaveCustomApiKeyInput): Promise<CustomApiKeyProfile> => {
      const saved = await agentApi.saveCustomKey(input);
      setCustomKeys((prev) => {
        const idx = prev.findIndex((x) => x.id === saved.id);
        const next = idx >= 0 ? prev.map((x) => (x.id === saved.id ? saved : x)) : [...prev, saved];
        validKeyIdsRef.current = new Set(next.map((k) => k.id));
        return next;
      });
      return saved;
    },
    [],
  );

  const deleteCustomKey = useCallback(
    async (keyId: string): Promise<void> => {
      await agentApi.deleteCustomKey(keyId);
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      setCustomKeys((prev) => {
        const next = prev.filter((x) => x.id !== keyId);
        validKeyIdsRef.current = new Set(next.map((k) => k.id));
        return next;
      });
      if (credentialRef.current.kind === 'api_key' && credentialRef.current.key_id === keyId) {
        saveScopedCredentialForHarness(scope, sKey, harnessRef.current, DEFAULT_CREDENTIAL);
        reloadModels(harnessRef.current, sKey, undefined, currentIdRef.current, DEFAULT_CREDENTIAL);
      }
      if (splitCredentialRef.current.kind === 'api_key' && splitCredentialRef.current.key_id === keyId) {
        saveScopedCredentialForHarness(scope, sKey, splitHarnessRef.current, DEFAULT_CREDENTIAL);
        reloadSplitModels(splitHarnessRef.current, sKey, undefined, splitIdRef.current, DEFAULT_CREDENTIAL);
      }
      setCredRev((n) => n + 1);
    },
    [credentialRef, splitCredentialRef, harnessRef, splitHarnessRef, reloadModels, reloadSplitModels],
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

  const setPermissionMode = useCallback((next: PermissionMode) => {
    const scope = accountKeyRef.current;
    try {
      if (scope) localStorage.setItem(`${PERMISSION_KEY}.${scope}`, next);
      localStorage.setItem(PERMISSION_KEY, next);
    } catch {
      /* ignore storage errors */
    }
    setPermissionModeState(next);
  }, []);

  const skillsReqRef = useRef(0);
  const activeSkillsWorkdir =
    (currentId && open[currentId]?.workdir && !isScratchPath(open[currentId]?.workdir)
      ? open[currentId]?.workdir
      : null) ?? workdir;

  const reloadSkills = useCallback(
    (dir?: string | null) => {
      if (accountKeyRef.current === null) return;
      const reqId = ++skillsReqRef.current;
      agentApi
        .listSkills(dir !== undefined ? dir : activeSkillsWorkdir)
        .then((list) => {
          if (reqId === skillsReqRef.current) setSkills(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (reqId === skillsReqRef.current) setSkills([]);
        });
    },
    [activeSkillsWorkdir],
  );

  useEffect(() => {
    if (accountKey === null) return;
    reloadSkills(activeSkillsWorkdir);
  }, [accountKey, activeSkillsWorkdir, reloadSkills]);

  const sessionWorkdirVersionRef = useRef<Record<string, number>>({});
  const bumpWorkdirVersion = useCallback((sessionId: string) => {
    sessionWorkdirVersionRef.current[sessionId] = (sessionWorkdirVersionRef.current[sessionId] ?? 0) + 1;
  }, []);

  const recordRecentWorkdir = useCallback((dir: string | null, opts?: { trustNonScratch?: boolean }) => {
    const clean = dir && (opts?.trustNonScratch || !isScratchPath(dir)) ? dir : null;
    const scope = accountKeyRef.current;
    if (!clean || !scope) return;
    setRecentWorkdirs((prev) => {
      const next = [clean, ...prev.filter((p) => p !== clean)].slice(0, 6);
      try {
        const serialized = next.map((p) => (isScratchPath(p) ? { path: p, trusted: true } : p));
        localStorage.setItem(`${RECENT_WORKDIRS_KEY}.${scope}`, JSON.stringify(serialized));
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);

  const clearPinnedPrimaryNewDraft = useCallback(
    (nextDir: string | null) => {
      setDrafts((m) => {
        const cur = m[NEW_TASK];
        if (!cur || cur.workdir === undefined || cur.workdir === nextDir) return m;
        return { ...m, [NEW_TASK]: EMPTY_DRAFT };
      });
    },
    [setDrafts],
  );

  const setWorkdir = useCallback(
    (dir: string | null, opts?: { trustNonScratch?: boolean }) => {
      const clean = dir && (opts?.trustNonScratch || !isScratchPath(dir)) ? dir : null;
      const scope = accountKeyRef.current;
      saveScopedWorkdir(scope, clean, opts);
      if (clean) recordRecentWorkdir(clean, opts);
      setWorkdirState(clean);
    },
    [recordRecentWorkdir],
  );

  const setSessionWorkdir = useCallback(
    (sessionId: string, dir: string | null) => {
      const scratch = isScratchPath(dir);
      bumpWorkdirVersion(sessionId);
      setOpen((o) =>
        o[sessionId]
          ? { ...o, [sessionId]: { ...o[sessionId], workdir: dir, workdir_is_scratch: scratch } }
          : o,
      );
      setSummaries((list) =>
        list.map((x) => (x.id === sessionId ? { ...x, workdir: dir, workdir_is_scratch: scratch } : x)),
      );
    },
    [bumpWorkdirVersion],
  );

  const bindingWorkdirRef = useRef<Set<string>>(new Set());

  const isBindingWorkdir = useCallback((id: string | null | undefined): boolean => {
    return Boolean(id && bindingWorkdirRef.current.has(id));
  }, []);

  /** Persists a new project workspace onto an existing idle session in place (e.g. binding a scratch session). */
  const bindSessionWorkdir = useCallback(
    async (sessionId: string, dir: string): Promise<SessionSummary | null> => {
      if (queueCtl.current!.isRunning(sessionId) || bindingWorkdirRef.current.has(sessionId)) return null;
      const scope = accountKeyRef.current;
      bindingWorkdirRef.current.add(sessionId);
      bump((n) => n + 1);
      try {
        const saved = await agentApi.setWorkdir(sessionId, dir);
        queueCtl.current!.updateSessionWorkdir(scope, sessionId, saved.workdir ?? null);
        if (accountKeyRef.current !== scope) return null;
        bumpWorkdirVersion(sessionId);
        setOpen((o) =>
          o[sessionId]
            ? {
                ...o,
                [sessionId]: {
                  ...o[sessionId],
                  workdir: saved.workdir,
                  base_workdir: saved.base_workdir,
                  worktree_branch: saved.worktree_branch,
                  workdir_is_scratch: saved.workdir_is_scratch,
                },
              }
            : o,
        );
        setSummaries((list) => list.map((x) => (x.id === sessionId ? saved : x)));
        if (saved.workdir && !saved.workdir_is_scratch) {
          setWorkdir(saved.workdir, { trustNonScratch: saved.workdir_is_scratch === false });
        }
        return saved;
      } finally {
        bindingWorkdirRef.current.delete(sessionId);
        bump((n) => n + 1);
      }
    },
    [setWorkdir, bumpWorkdirVersion],
  );

  const loadSessionIfNeeded = useCallback(async (id: string) => {
    const cached = openRef.current[id];
    if (cached) return cached;
    const scope = accountKeyRef.current;
    const s = await agentApi.session(id).catch(() => null);
    if (s && accountKeyRef.current === scope) {
      setOpen((o) => ({ ...o, [id]: o[id] ?? s }));
    }
    return s;
  }, []);

  const select = useCallback(
    async (id: string | null) => {
      const selSeq = ++primarySelectSeqRef.current;
      setCurrentId(id);
      currentIdRef.current = id;
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      if (id) {
        const s = await loadSessionIfNeeded(id);
        if (selSeq !== primarySelectSeqRef.current || currentIdRef.current !== id) return;
        const sum = summariesRef.current.find((x) => x.id === id);
        const nextHarness = s?.harness ?? sum?.harness ?? harnessRef.current;
        const sessCred =
          credentialFromSession(s ?? sum, nextHarness, validKeyIdsRef.current) ??
          loadScopedCredentialForHarness(scope, sKey, nextHarness, validKeyIdsRef.current);
        reloadModels(nextHarness, sKey, s?.model ?? sum?.model, id, sessCred);
      } else {
        const savedHarness = localStorage.getItem(`${HARNESS_KEY}.${sKey}`) || 'builtin';
        newTaskModels(savedHarness, sKey);
      }
    },
    [loadSessionIfNeeded, reloadModels, newTaskModels, harnessRef],
  );

  const selectSplit = useCallback(
    async (id: string | null) => {
      const selSeq = ++splitSelectSeqRef.current;
      setSplitId(id);
      splitIdRef.current = id;
      setSplitOpen(true);
      const scope = accountKeyRef.current;
      const sKey = stationOf(scope);
      if (id) {
        const s = await loadSessionIfNeeded(id);
        if (selSeq !== splitSelectSeqRef.current || splitIdRef.current !== id) return;
        const sum = summariesRef.current.find((x) => x.id === id);
        const nextHarness = s?.harness ?? sum?.harness ?? splitHarnessRef.current;
        const sessCred =
          credentialFromSession(s ?? sum, nextHarness, validKeyIdsRef.current) ??
          loadScopedCredentialForHarness(scope, sKey, nextHarness, validKeyIdsRef.current);
        reloadSplitModels(nextHarness, sKey, s?.model ?? sum?.model, id, sessCred);
      } else {
        newSplitTaskModels(splitHarnessRef.current, sKey);
      }
    },
    [loadSessionIfNeeded, reloadSplitModels, newSplitTaskModels, splitHarnessRef],
  );

  const draftKey = currentId ?? NEW_TASK;
  const setDraft = useCallback(
    (f: (d: Draft) => Draft) => setDrafts((m) => ({ ...m, [draftKey]: f(m[draftKey] ?? EMPTY_DRAFT) })),
    [draftKey, setDrafts],
  );

  const getDraftFor = useCallback((id: string | null) => drafts[id ?? '__split_new__'] ?? EMPTY_DRAFT, [drafts]);
  const setDraftFor = useCallback(
    (id: string | null, f: (d: Draft) => Draft) => {
      const k = id ?? '__split_new__';
      setDrafts((m) => ({ ...m, [k]: f(m[k] ?? EMPTY_DRAFT) }));
    },
    [setDrafts],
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
      attachments: TextAttachment[],
      useModel: string,
      useEffort: Effort,
      useHarness: string,
      useCredential: CredentialSelection,
      targetWorkdir: string | null,
      wantWorktree: boolean,
      useClarify: boolean,
      usePermissionMode: PermissionMode,
      existingTurn: boolean,
      targetSlot?: 'primary' | 'split',
      background?: boolean,
      fromQueueEntry?: SteerQueueEntry,
    ) => Promise<boolean>) | null
  >(null);

  const dispatchAutoFollowUp = useCallback(
    (sessionId: string, scope: string | number | null, entry: SteerQueueEntry) => {
      const fn = dispatchSendRef.current;
      if (!fn || accountKeyRef.current !== scope) {
        queueCtl.current!.requeueFront(scope, sessionId, entry);
        syncQueueState();
        return;
      }
      const stillVisibleInSlot =
        (entry.routing.slot === 'split' && splitIdRef.current === sessionId) ||
        (entry.routing.slot === 'primary' && currentIdRef.current === sessionId);
      void fn(
        sessionId,
        entry.prompt,
        entry.images,
        entry.attachments ?? [],
        entry.routing.model,
        entry.routing.effort,
        entry.routing.harness,
        entry.routing.credential ?? DEFAULT_CREDENTIAL,
        entry.routing.workdir,
        false,
        entry.routing.clarify,
        entry.routing.permissionMode ?? 'workspace',
        false,
        entry.routing.slot,
        !stillVisibleInSlot,
        entry,
      ).then((started) => {
        if (!started) {
          queueCtl.current!.requeueFront(scope, sessionId, entry);
          syncQueueState();
        }
      });
    },
    [syncQueueState],
  );

  const dispatchSend = useCallback(
    async (
      id: string,
      prompt: string,
      images: Attachment[],
      attachments: TextAttachment[],
      useModel: string,
      useEffort: Effort,
      useHarness: string,
      useCredential: CredentialSelection,
      targetWorkdir: string | null,
      wantWorktree: boolean,
      useClarify: boolean,
      usePermissionMode: PermissionMode,
      existingTurn: boolean,
      targetSlot: 'primary' | 'split' = 'primary',
      background = false,
      fromQueueEntry?: SteerQueueEntry,
    ): Promise<boolean> => {
      const scope = accountKeyRef.current;
      const routeSnapshot = {
        harness: useHarness,
        model: useModel,
        effort: useEffort,
        workdir: targetWorkdir,
        clarify: useClarify,
        permissionMode: usePermissionMode,
        credential: useCredential,
        slot: targetSlot,
      };
      const runToken = queueCtl.current!.startRun(scope, id, routeSnapshot);
      if (runToken === null) return false;

      const turnEpoch = (sessionTurnEpochRef.current[id] ?? 0) + 1;
      sessionTurnEpochRef.current[id] = turnEpoch;
      bumpWorkdirVersion(id);

      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      if (wantWorktree) {
        setWorktreePendingFlag(id, true);
      }
      if (!existingTurn) {
        const turn: Turn = {
          prompt,
          images: images.map((a) => a.data),
          ...(attachments.length ? { attachments } : {}),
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
            credential_kind: useCredential.kind,
            credential_key_id: useCredential.key_id ?? null,
          };
          // Drop any transient pre-persistence local_only failed turns when starting a real new turn (H-05).
          const cleanPrevTurns = s.turns.filter((t) => !t.local_only);
          return {
            ...o,
            [id]: {
              ...s,
              updated_at: now,
              workdir: s.workdir !== undefined ? s.workdir : targetWorkdir,
              harness: useHarness,
              model: useModel,
              credential_kind: useCredential.kind,
              credential_key_id: useCredential.key_id ?? null,
              turns: [...cleanPrevTurns, turn],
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
              credential_kind: useCredential.kind,
              credential_key_id: useCredential.key_id ?? null,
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

      let turnPersisted = false;
      let settledOnce = false;
      const finish = (endKind: 'done' | 'stopped' | 'failed', localOnlyFailure = false) => {
        if (settledOnce) return;
        settledOnce = true;

        const isForegroundScope = accountKeyRef.current === scope;
        const existingDraftImages = isForegroundScope ? (draftsRef.current[id]?.images ?? []).length : 0;
        const settled = queueCtl.current!.settleTurn(scope, id, runToken, endKind, existingDraftImages, {
          keepQueued: !isForegroundScope,
        });

        setWorktreePendingFlag(id, false);
        if (!isForegroundScope) {
          bump((n) => n + 1);
          return;
        }
        if (viewing.current !== id) setUnread((u) => new Set(u).add(id));

        if (settled.kind === 'restore_draft') {
          setDrafts((m) => {
            const cur = m[id] ?? EMPTY_DRAFT;
            const mergedText =
              settled.text && cur.text.trim()
                ? `${settled.text}\n${cur.text}`
                : settled.text || cur.text;
            const mergedImages = [...settled.images, ...cur.images];
            const mergedFiles = [...(settled.attachments ?? []), ...(cur.files ?? [])].slice(
              0,
              MAX_TEXT_ATTACHMENTS_PER_TURN,
            );
            return {
              ...m,
              [id]: {
                text: mergedText,
                images: mergedImages,
                ...(mergedFiles.length ? { files: mergedFiles } : {}),
              },
            };
          });
        }

        syncQueueState();

        // Zero-gap handoff: start queued auto-follow-up synchronously before async disk refresh!
        if (settled.kind === 'auto_send') {
          dispatchAutoFollowUp(id, scope, settled.next);
        }

        if (localOnlyFailure) return;

        const refreshWorkdirVer = sessionWorkdirVersionRef.current[id] ?? 0;
        agentApi
          .session(id)
          .then((fresh) => {
            if (accountKeyRef.current !== scope || !fresh) return;
            // If a new turn started on `id` since `turnEpoch`, never clobber its live in-memory turns/questions (H-05)!
            const newerTurnActive =
              sessionTurnEpochRef.current[id] !== turnEpoch ||
              queueCtl.current!.isRunning(id, scope);
            // If workdir metadata advanced since refresh started (bindSessionWorkdir or newer Event::session), preserve it (H02)!
            const preserveWorkdir = (sessionWorkdirVersionRef.current[id] ?? 0) !== refreshWorkdirVer;
            setOpen((o) => ({
              ...o,
              [id]: mergeRefreshedSession(o[id], fresh, {
                preserveLiveTurns: newerTurnActive,
                preserveWorkdir,
              }),
            }));
            setSummaries((list) =>
              list.map((x) =>
                x.id === id
                  ? {
                      ...x,
                      ...(preserveWorkdir
                        ? {}
                        : {
                            workdir: fresh.workdir,
                            base_workdir: fresh.base_workdir,
                            worktree_branch: fresh.worktree_branch,
                            workdir_is_scratch: fresh.workdir_is_scratch,
                          }),
                      harness: fresh.harness,
                      model: fresh.model,
                    }
                  : x,
              ),
            );
          })
          .catch(() => {});
      };

      const fail = (event: Extract<AgentEvent, { type: 'failed' }>) => {
        const localOnly = !turnPersisted;
        if (accountKeyRef.current === scope) {
          patchLast(id, (turn) => {
            const failed = applyEvent(turn, event);
            return localOnly ? { ...failed, local_only: true } : failed;
          });
        }
        finish('failed', localOnly);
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
            ...(attachments.length ? { attachments } : {}),
            model: useModel,
            effort: useEffort,
            lang,
            harness: useHarness,
            workdir: targetWorkdir,
            use_worktree: wantWorktree,
            clarify: useClarify,
            permission_mode: usePermissionMode,
            ...(useCredential.kind !== 'cloudborne' ? { credential: useCredential } : {}),
          },
          (e) => {
            if (settledOnce) return;
            if (confirmsTurnPersistence(e)) turnPersisted = true;
            if (e.type === 'delta') {
              enqueueDelta(id, scope, e);
              return;
            }
            flushDeltasFor(id, scope);
            if (e.type === 'failed') return fail(e);
            if (e.type === 'done' || e.type === 'stopped') {
              if (accountKeyRef.current === scope) {
                patchLast(id, (t) => applyEvent(t, e));
              }
              // Always settle controller even if user temporarily switched accounts (`A -> B -> A`, H5 / M-01).
              finish(e.type, false);
              return;
            }
            if (e.type === 'steer_consumed') {
              const changed = queueCtl.current!.markConsumed(scope, id, e.ids);
              if (changed && accountKeyRef.current === scope) syncQueueState();
              return;
            }
            if (e.type === 'item' && e.item.type === 'steer_message') {
              const changed = queueCtl.current!.markConsumed(scope, id, [e.item.id]);
              if (changed && accountKeyRef.current === scope) syncQueueState();
            }
            if (e.type === 'session' && e.workdir !== undefined) {
              queueCtl.current!.updateSessionWorkdir(scope, id, e.workdir ?? null);
            }
            if (accountKeyRef.current !== scope) return;
            if (e.type === 'session') {
              if (
                e.workdir !== undefined ||
                e.base_workdir !== undefined ||
                e.worktree_branch !== undefined ||
                e.workdir_is_scratch !== undefined
              ) {
                bumpWorkdirVersion(id);
              }
              setWorktreePendingFlag(id, false);
              const prevSession = openRef.current[id] ?? summariesRef.current.find((x) => x.id === id);
              const prevWorkdir = prevSession?.workdir;
              const nextScratch =
                e.workdir_is_scratch !== undefined ? e.workdir_is_scratch : isScratchPath(e.workdir);
              const nextWorktreeBranch =
                e.worktree_branch !== undefined ? e.worktree_branch : prevSession?.worktree_branch;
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
                    workdir_is_scratch: e.workdir !== undefined ? nextScratch : s.workdir_is_scratch,
                    harness: e.harness ?? s.harness,
                    model: e.model ?? s.model,
                    credential_kind: e.credential_kind ?? s.credential_kind,
                    credential_key_id:
                      e.credential_key_id !== undefined ? e.credential_key_id : s.credential_key_id,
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
                        workdir_is_scratch: e.workdir !== undefined ? nextScratch : x.workdir_is_scratch,
                        harness: e.harness ?? x.harness,
                        model: e.model ?? x.model,
                        credential_kind: e.credential_kind ?? x.credential_kind,
                        credential_key_id:
                          e.credential_key_id !== undefined ? e.credential_key_id : x.credential_key_id,
                      }
                    : x,
                ),
              );
              // Never pollute global default/recent dirs with managed worktree checkouts (H03) or
              // silently hijack global workdir when a historical session emits its unchanged workdir (H01).
              if (nextWorktreeBranch) {
                if (e.base_workdir && !isScratchPath(e.base_workdir)) {
                  recordRecentWorkdir(e.base_workdir);
                }
              } else if (e.workdir && !nextScratch) {
                const trustNonScratch = e.workdir_is_scratch === false;
                if (id === currentIdRef.current && prevWorkdir !== undefined && prevWorkdir !== e.workdir) {
                  setWorkdir(e.workdir, { trustNonScratch });
                } else {
                  recordRecentWorkdir(e.workdir, { trustNonScratch });
                }
              }
              return;
            }
            patchLast(id, (t) => applyEvent(t, e));
          },
        );
        return true;
      } catch (e) {
        if (settledOnce) return true;
        if (accountKeyRef.current !== scope) {
          queueCtl.current!.abortRun(scope, id, runToken);
          setWorktreePendingFlag(id, false);
          bump((n) => n + 1);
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
            attachments,
            model: useModel,
            effort: useEffort,
            harness: useHarness,
            credential: useCredential,
            workdir: targetWorkdir,
            useWorktree: wantWorktree,
            clarify: useClarify,
            permissionMode: usePermissionMode,
            accountKey: scope,
            slot: targetSlot,
            background,
            fromQueueEntry,
          });
          return true;
        }
        const kind = code === 'STEP_UP_TOTP_NOT_ENABLED' ? 'auth' : 'other';
        fail({ type: 'failed', kind, message: errorText(e, '') });
        return true;
      }
    },
    [lang, update, setWorktreePendingFlag, syncQueueState, dispatchAutoFollowUp, setDrafts, setWorkdir, recordRecentWorkdir, bumpWorkdirVersion],
  );
  dispatchSendRef.current = dispatchSend;

  const send = useCallback(
    async (
      prompt: string,
      images: Attachment[],
      overrides?: {
        harness?: string;
        model?: string;
        credential?: CredentialSelection;
        workdir?: string | null;
        useWorktree?: boolean;
        slot?: 'primary' | 'split';
        sessionId?: string | null;
        background?: boolean;
        attachments?: TextAttachment[];
        permissionMode?: PermissionMode;
      },
    ): Promise<boolean> => {
      const slot = overrides?.slot ?? 'primary';
      const baseId = overrides?.sessionId !== undefined ? overrides.sessionId : slot === 'split' ? splitId : currentId;
      if (baseId && (queueCtl.current!.isRunning(baseId) || bindingWorkdirRef.current.has(baseId))) return false;

      if (baseId && !openRef.current[baseId]) {
        await loadSessionIfNeeded(baseId);
      }

      const id = baseId ?? crypto.randomUUID();
      const existingSession = baseId
        ? (openRef.current[baseId] ?? summariesRef.current.find((x) => x.id === baseId) ?? null)
        : null;
      const slotHarness = slot === 'split' ? splitHarness : harness;
      const slotModel = slot === 'split' ? splitModel : model;
      const slotCred = slot === 'split' ? splitCredential : credential;
      const { effectiveHarness, effectiveWorkdir } = resolveTurnRouting({
        existingSession,
        defaultHarness: slotHarness,
        defaultWorkdir: workdir,
        overrides,
      });
      const effectiveModel = overrides?.model ?? slotModel;
      const effectiveCredential = normalizeCredentialSelection(
        overrides?.credential ??
          (effectiveHarness === slotHarness
            ? slotCred
            : credentialFromSession(existingSession, effectiveHarness, validKeyIdsRef.current) ??
              loadScopedCredentialForHarness(
                accountKeyRef.current,
                stationOf(accountKeyRef.current),
                effectiveHarness,
                validKeyIdsRef.current,
              )),
        { supportsLocal: effectiveHarness !== 'builtin', validKeyIds: validKeyIdsRef.current },
      );
      const effectiveWorktree = !baseId && Boolean(effectiveWorkdir) && (overrides?.useWorktree ?? useWorktree);
      const effectivePermission = overrides?.permissionMode ?? permissionMode;
      const accepted = await dispatchSend(
        id,
        prompt,
        images,
        overrides?.attachments ?? [],
        effectiveModel,
        effort,
        effectiveHarness,
        effectiveCredential,
        effectiveWorkdir,
        effectiveWorktree,
        clarify,
        effectivePermission,
        false,
        slot,
        Boolean(overrides?.background),
      );
      if (accepted && effectiveWorktree) setUseWorktree(false);
      return accepted;
    },
    [
      currentId, splitId, loadSessionIfNeeded, dispatchSend, model, splitModel,
      credential, splitCredential, effort, harness, splitHarness, workdir, useWorktree, clarify, permissionMode,
    ],
  );

  const requestBackendCancel = useCallback(
    async (scope: string | number | null, sessionId: string, steerId: string) => {
      const removed = accountKeyRef.current === scope
        ? await agentApi.cancelSteer(sessionId, steerId).catch(() => false)
        : false;
      queueCtl.current!.completeBackendCancel(scope, sessionId, steerId, removed);
    },
    [],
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
        attachments?: TextAttachment[];
      },
    ): Promise<boolean> => {
      const scope = accountKeyRef.current;
      const slot = opts?.slot ?? 'primary';
      const target = opts?.sessionId !== undefined ? opts.sessionId : slot === 'split' ? splitIdRef.current : currentIdRef.current;
      if (!target) {
        return send(prompt, images, { slot, sessionId: null, attachments: opts?.attachments });
      }
      if (bindingWorkdirRef.current.has(target)) return false;
      if (!queueCtl.current!.isRunning(target, scope)) {
        return send(prompt, images, { slot, sessionId: target, attachments: opts?.attachments });
      }

      // Freeze coherent `{ harness, model }` from the active run's confirmed route (M-02),
      // allowing same-harness model switches only when validated against the loaded catalog.
      const activeRoute = queueCtl.current!.getActiveRoute(scope, target);
      const existing = openRef.current[target] ?? summariesRef.current.find((x) => x.id === target) ?? null;
      const slotHarness = slot === 'split' ? splitHarnessRef.current : harnessRef.current;
      const slotModel = slot === 'split' ? splitModel : model;
      const confirmedHarness = activeRoute?.harness ?? existing?.harness ?? slotHarness;
      const confirmedCred =
        activeRoute?.credential ??
        credentialFromSession(existing, confirmedHarness, validKeyIdsRef.current) ??
        (slot === 'split' ? splitCredentialRef.current : credentialRef.current);
      const catalogForSteer = slot === 'split' ? splitCatalogForSteer : primaryCatalogForSteer;
      const catalog = catalogForSteer(confirmedHarness, stationOf(scope), confirmedCred);
      const allowArbitrary = confirmedCred.kind === 'api_key' || confirmedCred.kind === 'local';
      const confirmedModel = catalog && isSessionModelAvailable(catalog, slotModel, allowArbitrary)
        ? slotModel
        : (activeRoute?.model ?? existing?.model ?? '');

      const frozenRouting = {
        harness: confirmedHarness,
        model: confirmedModel,
        effort,
        workdir: activeRoute ? activeRoute.workdir : existing ? (existing.workdir ?? null) : workdir,
        clarify,
        permissionMode: activeRoute?.permissionMode ?? permissionMode,
        credential: confirmedCred,
        slot,
      };

      const steerId = crypto.randomUUID();
      const interrupt = Boolean(opts?.interrupt);
      const attachments = opts?.attachments ?? [];

      const inserted = queueCtl.current!.enqueuePending(scope, target, {
        id: steerId,
        prompt,
        images,
        ...(attachments.length ? { attachments } : {}),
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
          ...(attachments.length ? { attachments } : {}),
          interrupt,
        });
        accepted = Boolean(res.accepted);
      } catch {
        accepted = false;
      }

      const resolved = queueCtl.current!.resolveSteerIpc(scope, target, steerId, accepted, accountKeyRef.current !== scope);
      syncQueueState();

      if (resolved.kind === 'backend_queued' && resolved.needsBackendCancel) {
        void requestBackendCancel(scope, target, steerId);
      } else if (resolved.kind === 'stop_for_interrupt') {
        agentApi.stop(target).catch(() => {});
      } else if (resolved.kind === 'dispatch_now') {
        dispatchAutoFollowUp(target, scope, resolved.entry);
      }

      return true;
    },
    [
      send, splitModel, model, effort, workdir, clarify, permissionMode, syncQueueState, dispatchAutoFollowUp,
      requestBackendCancel, primaryCatalogForSteer, splitCatalogForSteer, harnessRef, splitHarnessRef,
      credentialRef, splitCredentialRef,
    ],
  );

  const cancelSteer = useCallback(
    async (
      sessionId: string | null,
      steerId?: string,
      opts?: { maxImages?: number },
    ): Promise<SteerQueueEntry | 'capacity_exceeded' | null> => {
      if (!sessionId) return null;
      const scope = accountKeyRef.current;
      const outcome = queueCtl.current!.beginCancel(scope, sessionId, steerId, opts);
      syncQueueState();
      if (outcome.kind === 'none') return null;
      if (outcome.kind === 'capacity_exceeded') return 'capacity_exceeded';
      if (outcome.kind === 'removed_local') return outcome.entry;
      if (outcome.kind === 'await_backend') {
        void requestBackendCancel(scope, sessionId, outcome.entry.id);
      }
      return outcome.promise;
    },
    [syncQueueState, requestBackendCancel],
  );

  const recallIntoDraft = useCallback(
    async (sessionId: string, steerId?: string): Promise<boolean> => {
      const scope = accountKeyRef.current;
      const before = draftsRef.current[sessionId] ?? EMPTY_DRAFT;
      const entry = await cancelSteer(sessionId, steerId, {
        maxImages: MAX_ATTACHMENTS_PER_TURN - before.images.length,
      });
      if (!entry || entry === 'capacity_exceeded') return false;

      const cur = draftsRef.current[sessionId] ?? EMPTY_DRAFT;
      if (accountKeyRef.current !== scope || cur.images.length + entry.images.length > MAX_ATTACHMENTS_PER_TURN) {
        queueCtl.current!.restoreEntry(scope, sessionId, entry);
        syncQueueState();
        return false;
      }
      setDraftFor(sessionId, (draft) => {
        const mergedFiles = [...(entry.attachments ?? []), ...(draft.files ?? [])].slice(
          0,
          MAX_TEXT_ATTACHMENTS_PER_TURN,
        );
        return {
          text: draft.text.trim() ? `${entry.prompt}\n${draft.text}` : entry.prompt,
          images: [...entry.images, ...draft.images],
          ...(mergedFiles.length ? { files: mergedFiles } : {}),
        };
      });
      return true;
    },
    [cancelSteer, setDraftFor, syncQueueState],
  );

  const promoteSteerToInterrupt = useCallback(
    async (sessionId: string | null, steerId: string, slot: 'primary' | 'split' = 'primary'): Promise<void> => {
      if (!sessionId) return;
      const scope = accountKeyRef.current;
      const startToken = queueCtl.current!.currentRunToken(scope, sessionId);
      const cancelled = await cancelSteer(sessionId, steerId);
      if (!cancelled || cancelled === 'capacity_exceeded') return;
      if (
        accountKeyRef.current !== scope ||
        !queueCtl.current!.canPromoteAfterCancel(scope, cancelled.originRunToken, startToken)
      ) {
        // If the turn already terminated via manual stop / failure while cancel was awaiting,
        // recover into composer draft when foreground & within image budget, else preserve FIFO in queue.
        if (accountKeyRef.current === scope && !queueCtl.current!.isRunning(sessionId, scope)) {
          const cur = draftsRef.current[sessionId] ?? EMPTY_DRAFT;
          if (cur.images.length + cancelled.images.length <= MAX_ATTACHMENTS_PER_TURN) {
            setDraftFor(sessionId, (draft) => ({
              text: draft.text.trim() ? `${cancelled.prompt}\n${draft.text}` : cancelled.prompt,
              images: [...cancelled.images, ...draft.images],
            }));
            syncQueueState();
            return;
          }
        }
        queueCtl.current!.restoreEntry(scope, sessionId, cancelled);
        syncQueueState();
        return;
      }
      await steer(cancelled.prompt, cancelled.images, {
        sessionId,
        slot,
        interrupt: true,
        attachments: cancelled.attachments,
      });
    },
    [cancelSteer, steer, setDraftFor, syncQueueState],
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
      req.attachments ?? [],
      req.model,
      req.effort,
      req.harness,
      req.credential,
      req.workdir,
      req.useWorktree,
      req.clarify,
      req.permissionMode,
      true,
      req.slot,
      Boolean(req.background),
      req.fromQueueEntry,
    );
  }, [pendingStepUp, dispatchSend]);

  const cancelStepUp = useCallback(() => {
    const req = pendingStepUp;
    setPendingStepUp(null);
    if (!req || req.accountKey !== accountKeyRef.current) return;
    if (req.fromQueueEntry) {
      // Never overwrite a user's active draft when cancelling an auto-follow-up's Step-Up prompt (M-05)!
      queueCtl.current!.requeueFront(req.accountKey, req.sessionId, req.fromQueueEntry);
      syncQueueState();
    } else {
      setDrafts((m) => ({
        ...m,
        [req.sessionId]: {
          text: req.prompt,
          images: req.images,
          ...(req.attachments?.length ? { files: req.attachments } : {}),
        },
      }));
    }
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
  }, [pendingStepUp, syncQueueState, setDrafts]);

  const stop = useCallback((id?: string | null) => {
    const target = id ?? currentIdRef.current;
    if (target) {
      queueCtl.current!.markManualStop(accountKeyRef.current, target);
      agentApi.stop(target).catch(() => {});
    }
  }, []);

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
      delete sessionTurnEpochRef.current[id];
      delete sessionWorkdirVersionRef.current[id];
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
    [setWorktreePendingFlag, syncQueueState, setDrafts],
  );

  const reloadModelsNow = useCallback(
    (opts?: { slot?: 'primary' | 'split'; force?: boolean }) => {
      const sKey = stationOf(accountKeyRef.current);
      const force = opts?.force ?? true;
      if (opts?.slot === 'split') {
        reloadSplitModels(splitHarnessRef.current, sKey, undefined, splitIdRef.current, splitCredentialRef.current, force);
      } else {
        reloadModels(harnessRef.current, sKey, undefined, currentIdRef.current, credentialRef.current, force);
      }
    },
    [harnessRef, splitHarnessRef, credentialRef, splitCredentialRef, reloadModels, reloadSplitModels],
  );

  const retryTurn = useCallback(
    async (
      sessionId: string,
      turnIndex: number,
      opts?: { prompt?: string; slot?: 'primary' | 'split' },
    ): Promise<boolean> => {
      const scope = accountKeyRef.current;
      if (!sessionId || queueCtl.current!.isRunning(sessionId, scope) || bindingWorkdirRef.current.has(sessionId)) {
        return false;
      }
      const existing = openRef.current[sessionId] ?? (await loadSessionIfNeeded(sessionId));
      if (!existing || accountKeyRef.current !== scope) return false;
      const targetTurn = existing.turns[turnIndex];
      if (!targetTurn) return false;
      const nextPrompt = opts?.prompt !== undefined ? opts.prompt.trim() : targetTurn.prompt;
      const nextImages: Attachment[] = targetTurn.images.map((data, idx) => ({
        name: `image-${idx + 1}.png`,
        data,
      }));
      const nextAttachments = targetTurn.attachments ?? [];
      if (!nextPrompt && nextImages.length === 0 && nextAttachments.length === 0) return false;

      const persistedBefore = existing.turns.slice(0, turnIndex).filter((t) => !t.local_only).length;
      const hasPersistedAtOrAfter = existing.turns.slice(turnIndex).some((t) => !t.local_only);

      bindingWorkdirRef.current.add(sessionId);
      bump((n) => n + 1);
      try {
        if (hasPersistedAtOrAfter) {
          const truncated = await agentApi.truncateTurns(sessionId, persistedBefore);
          if (accountKeyRef.current !== scope) return false;
          openRef.current = { ...openRef.current, [sessionId]: truncated };
          setOpen((o) => ({ ...o, [sessionId]: truncated }));
          setSummaries((list) =>
            list.map((x) => (x.id === sessionId ? { ...x, updated_at: truncated.updated_at } : x)),
          );
        } else {
          const sliced = { ...existing, turns: existing.turns.slice(0, turnIndex) };
          openRef.current = { ...openRef.current, [sessionId]: sliced };
          setOpen((o) => ({ ...o, [sessionId]: sliced }));
        }
      } finally {
        bindingWorkdirRef.current.delete(sessionId);
        bump((n) => n + 1);
      }

      const slot = opts?.slot ?? (splitIdRef.current === sessionId && currentIdRef.current !== sessionId ? 'split' : 'primary');
      return send(nextPrompt, nextImages, {
        sessionId,
        slot,
        attachments: nextAttachments,
      });
    },
    [loadSessionIfNeeded, send],
  );

  const forkSession = useCallback(
    async (
      sessionId: string,
      throughTurn: number,
      opts?: { title?: string | null; slot?: 'primary' | 'split' },
    ): Promise<Session | null> => {
      const scope = accountKeyRef.current;
      if (!sessionId || queueCtl.current!.isRunning(sessionId, scope) || bindingWorkdirRef.current.has(sessionId)) {
        return null;
      }
      const existing = openRef.current[sessionId] ?? (await loadSessionIfNeeded(sessionId));
      if (!existing || accountKeyRef.current !== scope) return null;
      const persistedIdx =
        existing.turns.slice(0, throughTurn + 1).filter((t) => !t.local_only).length - 1;
      if (persistedIdx < 0) return null;

      const forked = await agentApi.forkSession(sessionId, persistedIdx, opts?.title ?? null);
      if (accountKeyRef.current !== scope) return null;

      const summary: SessionSummary = {
        id: forked.id,
        title: forked.title,
        updated_at: forked.updated_at,
        pinned: forked.pinned,
        archived: forked.archived,
        workdir: forked.workdir,
        base_workdir: forked.base_workdir,
        worktree_branch: forked.worktree_branch,
        workdir_is_scratch: forked.workdir_is_scratch,
        harness: forked.harness,
        model: forked.model,
      };
      openRef.current = { ...openRef.current, [forked.id]: forked };
      setOpen((o) => ({ ...o, [forked.id]: forked }));
      setSummaries((list) => [summary, ...list.filter((x) => x.id !== forked.id)]);

      if (opts?.slot === 'split') {
        void selectSplit(forked.id);
      } else {
        void select(forked.id);
      }
      return forked;
    },
    [loadSessionIfNeeded, select, selectSplit],
  );

  const mergeWorktree = useCallback(
    async (sessionId: string, deleteAfter = true) => {
      const scope = accountKeyRef.current;
      if (!sessionId || queueCtl.current!.isRunning(sessionId, scope) || bindingWorkdirRef.current.has(sessionId)) {
        return null;
      }
      bindingWorkdirRef.current.add(sessionId);
      bump((n) => n + 1);
      try {
        const res = await agentApi.mergeWorktree(sessionId, deleteAfter);
        if (accountKeyRef.current !== scope) return null;
        queueCtl.current!.updateSessionWorkdir(scope, sessionId, res.summary.workdir ?? null);
        bumpWorkdirVersion(sessionId);
        setOpen((o) =>
          o[sessionId]
            ? {
                ...o,
                [sessionId]: {
                  ...o[sessionId],
                  workdir: res.summary.workdir,
                  base_workdir: res.summary.base_workdir,
                  worktree_branch: res.summary.worktree_branch,
                  workdir_is_scratch: res.summary.workdir_is_scratch,
                },
              }
            : o,
        );
        setSummaries((list) => list.map((x) => (x.id === sessionId ? res.summary : x)));
        return res;
      } finally {
        bindingWorkdirRef.current.delete(sessionId);
        bump((n) => n + 1);
      }
    },
    [bumpWorkdirVersion],
  );

  const removeWorktree = useCallback(
    async (sessionId: string) => {
      const scope = accountKeyRef.current;
      if (!sessionId || queueCtl.current!.isRunning(sessionId, scope) || bindingWorkdirRef.current.has(sessionId)) {
        return null;
      }
      bindingWorkdirRef.current.add(sessionId);
      bump((n) => n + 1);
      try {
        const summary = await agentApi.removeWorktree(sessionId);
        if (accountKeyRef.current !== scope) return null;
        queueCtl.current!.updateSessionWorkdir(scope, sessionId, summary.workdir ?? null);
        bumpWorkdirVersion(sessionId);
        setOpen((o) =>
          o[sessionId]
            ? {
                ...o,
                [sessionId]: {
                  ...o[sessionId],
                  workdir: summary.workdir,
                  base_workdir: summary.base_workdir,
                  worktree_branch: summary.worktree_branch,
                  workdir_is_scratch: summary.workdir_is_scratch,
                },
              }
            : o,
        );
        setSummaries((list) => list.map((x) => (x.id === sessionId ? summary : x)));
        return summary;
      } finally {
        bindingWorkdirRef.current.delete(sessionId);
        bump((n) => n + 1);
      }
    },
    [bumpWorkdirVersion],
  );

  const isAwaitingInput = useCallback(
    (id: string | null): boolean => {
      if (!id || !queueCtl.current!.isRunning(id)) return false;
      const s = open[id];
      if (!s || s.turns.length === 0) return false;
      return isTurnAwaitingInput(s.turns[s.turns.length - 1]);
    },
    [open],
  );

  const compactSession = useCallback(async (sessionId: string): Promise<CompactSessionResult | null> => {
    const scope = accountKeyRef.current;
    if (!sessionId || queueCtl.current!.isRunning(sessionId, scope) || bindingWorkdirRef.current.has(sessionId)) {
      return null;
    }
    bindingWorkdirRef.current.add(sessionId);
    bump((n) => n + 1);
    try {
      const res = await agentApi.compactSession(sessionId);
      if (accountKeyRef.current !== scope) return null;
      openRef.current = { ...openRef.current, [sessionId]: res.session };
      setOpen((o) => ({ ...o, [sessionId]: res.session }));
      setSummaries((list) =>
        list.map((x) => (x.id === sessionId ? { ...x, updated_at: res.session.updated_at } : x)),
      );
      return res;
    } finally {
      bindingWorkdirRef.current.delete(sessionId);
      bump((n) => n + 1);
    }
  }, []);

  const hasActiveWork =
    queueCtl.current!.hasAnyActiveWork() ||
    pendingWorktrees.size > 0 ||
    pendingStepUp !== null ||
    Object.keys(open).some((id) => isAwaitingInput(id)) ||
    Object.values(drafts).some((d) => d.text.trim() !== '' || d.images.length > 0 || (d.files?.length ?? 0) > 0);

  return {
    summaries,
    current: currentId ? (open[currentId] ?? null) : null,
    currentId,
    splitSession: splitId ? (open[splitId] ?? null) : null,
    splitId,
    splitOpen,
    setSplitOpen,
    selectSplit,
    hasActiveWork,
    isRunning: (id: string | null) => queueCtl.current!.isRunning(id),
    isBindingWorkdir,
    isAwaitingInput,
    isWorktreePending: (id: string | null) => !!id && pendingWorktrees.has(id),
    isUnread: (id: string) => unread.has(id),
    setViewing,
    update,
    draft: drafts[draftKey] ?? EMPTY_DRAFT,
    setDraft,
    clearPinnedPrimaryNewDraft,
    getDraftFor,
    setDraftFor,
    getQueuedSteers,
    steer,
    cancelSteer,
    recallIntoDraft,
    promoteSteerToInterrupt,
    harnesses,
    refreshHarnesses,
    harness,
    setHarness,
    splitHarness,
    setSplitHarness,
    setSessionHarness,
    credential,
    splitCredential,
    getCredentialFor,
    setSessionCredential,
    customKeys,
    saveCustomKey,
    deleteCustomKey,
    workdir,
    recentWorkdirs,
    setWorkdir,
    setSessionWorkdir,
    bindSessionWorkdir,
    clarify,
    setClarify,
    permissionMode,
    setPermissionMode,
    skills,
    reloadSkills,
    useWorktree,
    setUseWorktree,
    models,
    modelsError,
    modelsLoading,
    reloadModels: reloadModelsNow,
    model,
    setModel,
    splitModels,
    splitModelsError,
    splitModelsLoading,
    splitModel,
    setSplitModel,
    effort,
    setEffort,
    select,
    send,
    stop,
    answer,
    remove,
    retryTurn,
    forkSession,
    compactSession,
    mergeWorktree,
    removeWorktree,
    pendingStepUp,
    retryStepUp,
    cancelStepUp,
  };
}

export type Agent = ReturnType<typeof useAgent>;
