import { Channel, invoke } from '@tauri-apps/api/core';

export type PermissionMode = 'ask' | 'workspace' | 'full';
export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'workspace', 'full'];

export interface TextAttachment {
  name: string;
  content: string;
  mime?: string;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  description_zh?: string | null;
  source: 'project' | 'cloudborne' | 'claude' | 'codex' | 'agents';
  path: string;
}

export interface MemorySettings {
  dream_enabled: boolean;
}

export interface MemoryDiaryEntry {
  id: string;
  kind: 'bootstrap' | 'manual' | 'dream' | 'rollback' | 'manual_edit' | string;
  timestamp: number;
  scopes: ('global' | 'project' | string)[];
  summary: string;
  project_name?: string | null;
  revision_id?: string | null;
}

export interface MemorySnapshot {
  global: string;
  project: string;
  project_name?: string | null;
  has_project: boolean;
  settings?: MemorySettings;
  last_bootstrap_at?: number | null;
  last_updated_at?: number | null;
  last_dream_at?: number | null;
  pending_sessions?: number;
  dream_due?: boolean;
  diary?: MemoryDiaryEntry[];
}

export type MemoryJobStage =
  | 'scanning_local'
  | 'analyzing_profile'
  | 'drafting_questions'
  | 'writing_memory'
  | 'scanning_sessions'
  | 'consolidating'
  | 'pruning';

export type MemoryJobEvent = {
  type: 'stage';
  stage: MemoryJobStage;
  detail?: string | null;
};

export interface MemoryBootstrapProbeOptions {
  workdir?: string | null;
  model?: string | null;
  lang: string;
}

export interface MemoryBootstrapProbeResult {
  probe_id: string;
  profile_tags: string[];
  impression: string;
  questions: Question[];
  has_project: boolean;
  project_name?: string | null;
}

export interface MemoryBootstrapCommitOptions {
  probe_id: string;
  answers: Record<string, string[]>;
  skipped?: boolean;
  workdir?: string | null;
  model?: string | null;
  lang: string;
}

export interface MemoryRefreshOptions {
  kind: 'manual' | 'dream';
  scope: 'all' | 'global' | 'project';
  workdir?: string | null;
  model?: string | null;
  lang: string;
}

export interface MemoryJobResult {
  snapshot: MemorySnapshot;
  changed_scopes: ('global' | 'project' | string)[];
  summary: string;
  revision_id?: string | null;
  no_changes: boolean;
}

export interface CompactSessionResult {
  summary: string;
  compacted_turns: number;
  session: Session;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet?: string;
}

/** A question the agent asked mid-turn (Codex's request_user_input). */
export interface Question {
  id: string;
  header: string;
  question: string;
  /** The recommended option comes first, its label ending in "(Recommended)". */
  options?: { label: string; description: string }[] | null;
  isSecret?: boolean;
}

/**
 * One step of a Codex run, in the shape `codex exec --json` reported it (the
 * app-server runner converts to it). `status` on messages and reasoning, and
 * `duration_ms`, come only from the app-server runner.
 */
export type AgentItem =
  | { id: string; type: 'agent_message'; text: string; status?: 'in_progress' | 'completed' }
  | { id: string; type: 'reasoning'; text: string; status?: 'in_progress' | 'completed'; duration_ms?: number }
  | {
      id: string;
      type: 'command_execution';
      command: string;
      aggregated_output: string;
      exit_code: number | null;
      status: 'in_progress' | 'completed' | 'failed' | 'declined' | 'stopped';
    }
  | {
      id: string;
      type: 'file_change';
      changes: {
        path: string;
        kind: 'add' | 'delete' | 'update';
        diff?: string;
        additions?: number;
        deletions?: number;
      }[];
      status: 'in_progress' | 'completed' | 'failed';
    }
  | {
      id: string;
      type: 'explore';
      kind: 'list' | 'glob' | 'grep' | 'read';
      target: string;
      status: 'in_progress' | 'completed' | 'failed';
    }
  | { id: string; type: 'mcp_tool_call'; server: string; tool: string; status: 'in_progress' | 'completed' | 'failed' }
  | { id: string; type: 'web_search'; query: string; results?: WebSearchResultItem[] }
  | { id: string; type: 'subagent'; role: string; task: string; status: 'in_progress' | 'completed' | 'failed'; summary?: string }
  | { id: string; type: 'memory_update'; scope: 'global' | 'project'; summary: string }
  | { id: string; type: 'compaction'; compacted_turns: number; summary: string }
  | { id: string; type: 'todo_list'; items: { text: string; completed: boolean }[] }
  | {
      id: string;
      type: 'question';
      /** What `agent_answer` needs to reach the turn that asked. */
      request: string;
      questions: Question[];
      /** Chosen labels or typed text by question id; secret answers are masked. */
      answers?: Record<string, string[]>;
      status: 'pending' | 'answered' | 'expired';
    }
  | {
      id: string;
      type: 'steer_message';
      text: string;
      images?: string[];
      interrupt?: boolean;
    }
  | { id: string; type: 'error'; message: string };

export type ActivityPhase =
  | 'thinking'
  | 'exploring'
  | 'editing'
  | 'command'
  | 'asking'
  | 'responding';

export interface TurnActivity {
  phase: ActivityPhase;
  tool?: string | null;
  target?: string | null;
  streamed_chars: number;
  /** True once backend `Event::Activity` takes authoritative ownership of `streamed_chars`. */
  authoritative?: boolean;
}

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  reasoning_tokens?: number;
  context_tokens?: number;
  cost_usd?: number | null;
}

export interface WorktreeMergeResult {
  target_branch?: string | null;
  merged_branch: string;
  removed: boolean;
  summary: SessionSummary;
}

/** Why a turn failed, so the card can say what to do about it. */
export type FailureKind = 'balance' | 'auth' | 'rate' | 'runtime' | 'network' | 'other';

export type AgentEvent =
  | { type: 'runtime'; percent: number | null }
  | {
      type: 'session';
      workdir?: string | null;
      base_workdir?: string | null;
      worktree_branch?: string | null;
      workdir_is_scratch?: boolean;
      harness?: string | null;
      model?: string | null;
      credential_kind?: CredentialKind | string | null;
      credential_key_id?: string | null;
    }
  | {
      type: 'activity';
      phase: ActivityPhase;
      tool?: string | null;
      target?: string | null;
      streamed_chars: number;
    }
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'steer_consumed'; ids: string[] }
  | { type: 'item'; item: AgentItem }
  /** Streamed text: `field` of item `id` grows by `text`. */
  | { type: 'delta'; id: string; item_type: AgentItem['type']; field: 'text' | 'aggregated_output'; text: string }
  | { type: 'done' }
  | { type: 'stopped' }
  | { type: 'failed'; kind: FailureKind; message: string };

/** Session follows begin_turn. Transcript content also confirms persistence if
 * the metadata event was missed. Progress notifications alone do not. */
export function confirmsTurnPersistence(event: AgentEvent): boolean {
  return event.type === 'session' || event.type === 'item' || event.type === 'delta';
}

export type Effort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export const EFFORTS: Effort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function normalizeEffort(raw: string | null | undefined): Effort {
  if (
    raw === 'minimal' ||
    raw === 'low' ||
    raw === 'medium' ||
    raw === 'high' ||
    raw === 'xhigh' ||
    raw === 'max' ||
    raw === 'ultra'
  ) {
    return raw;
  }
  return 'medium';
}

export interface Turn {
  prompt: string;
  /** Data URLs of attached screenshots, for display only. */
  images: string[];
  /** Attached text/code files sent with this turn. */
  attachments?: TextAttachment[];
  /** The model used for this turn (persisted by backend). */
  model?: string | null;
  items: AgentItem[];
  status: 'running' | 'done' | 'stopped' | 'failed';
  failure?: { kind: FailureKind; message: string };
  /** Cumulative token/cache/context/cost usage reported for this turn. */
  usage?: TurnUsage;
  /** Download progress while the Codex runtime is being fetched. */
  runtime?: number | null;
  /** Client epoch ms when this live turn started (transient). */
  started_at?: number;
  /** Real-time stage & stream telemetry for the active spinner bar (transient). */
  activity?: TurnActivity;
  /** True when this turn failed locally before backend persistence (`begin_turn`). */
  local_only?: boolean;
}

export interface Session {
  id: string;
  title: string;
  updated_at: number;
  turns: Turn[];
  pinned?: boolean;
  archived?: boolean;
  workdir?: string | null;
  base_workdir?: string | null;
  worktree_branch?: string | null;
  workdir_is_scratch?: boolean;
  harness?: string | null;
  model?: string | null;
  credential_kind?: CredentialKind | string | null;
  credential_key_id?: string | null;
  compacted_summary?: string | null;
  compacted_through_turn?: number | null;
}

export type SessionSummary = Pick<
  Session,
  | 'id'
  | 'title'
  | 'updated_at'
  | 'pinned'
  | 'archived'
  | 'workdir'
  | 'base_workdir'
  | 'worktree_branch'
  | 'workdir_is_scratch'
  | 'harness'
  | 'model'
  | 'credential_kind'
  | 'credential_key_id'
>;

const SCRATCH_PATH_RE = /(?:^|[\\/])agent[\\/]projects[\\/][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\/]?$/i;

/** Whether a filesystem path points at an auto-created per-session scratch directory. */
export function isScratchPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return SCRATCH_PATH_RE.test(path.trim());
}

/** Whether a session or summary is currently bound to a temporary scratch workspace. */
export function isScratchWorkdir(
  session: Pick<Session, 'workdir' | 'workdir_is_scratch'> | null | undefined,
): boolean {
  if (!session) return false;
  if (session.workdir_is_scratch !== undefined) return Boolean(session.workdir_is_scratch);
  return isScratchPath(session.workdir);
}

/** A task found by search; `snippet` is the matching line when the title does not match. */
export type SearchHit = SessionSummary & { snippet?: string };

/** A sidebar change; fields left out stay as they are. */
export type SessionPatch = Partial<Pick<Session, 'title' | 'pinned' | 'archived'>>;

export interface Attachment {
  name: string;
  /** Data URL. */
  data: string;
}

export interface QueuedSteerItem {
  id: string;
  prompt: string;
  images: Attachment[];
  attachments?: TextAttachment[];
  createdAt: number;
  backendAccepted?: boolean;
}

export type CustomWireProtocol = 'openai_chat' | 'openai_responses' | 'anthropic_messages' | 'gemini';
export type CredentialKind = 'cloudborne' | 'local' | 'api_key';

export interface CredentialSelection {
  kind: CredentialKind;
  key_id?: string | null;
}

export const DEFAULT_CREDENTIAL: CredentialSelection = { kind: 'cloudborne' };

const LOCAL_ACCOUNT_HARNESSES = new Set([
  'claude',
  'codex',
  'antigravity',
  'grok',
  'kimi',
  'qwen',
  'zcode',
  'opencode',
]);

export function harnessSupportsLocalAccount(
  harnessId: string,
  info?: Pick<HarnessInfo, 'supports_local_account'> | null,
): boolean {
  if (!LOCAL_ACCOUNT_HARNESSES.has(harnessId)) return false;
  return info?.supports_local_account !== false;
}

export function normalizeCredentialSelection(
  raw: Partial<CredentialSelection> | null | undefined,
  opts?: { supportsLocal?: boolean; validKeyIds?: ReadonlySet<string> },
): CredentialSelection {
  if (!raw || typeof raw !== 'object') return DEFAULT_CREDENTIAL;
  if (raw.kind === 'local') {
    if (opts?.supportsLocal === false) return DEFAULT_CREDENTIAL;
    return { kind: 'local' };
  }
  if (raw.kind === 'api_key' && typeof raw.key_id === 'string' && raw.key_id.trim() !== '') {
    const keyId = raw.key_id.trim();
    if (opts?.validKeyIds && !opts.validKeyIds.has(keyId)) return DEFAULT_CREDENTIAL;
    return { kind: 'api_key', key_id: keyId };
  }
  return DEFAULT_CREDENTIAL;
}

export function credentialCacheKey(cred: CredentialSelection | null | undefined): string {
  if (!cred || cred.kind === 'cloudborne') return 'cloudborne';
  if (cred.kind === 'local') return 'local';
  return `api_key:${cred.key_id ?? ''}`;
}

export interface CustomApiKeyProfile {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  wire: CustomWireProtocol;
  masked_key: string;
  models: string[];
  created_at: number;
  updated_at: number;
}

export interface SaveCustomApiKeyInput {
  id?: string | null;
  name: string;
  provider: string;
  base_url: string;
  wire: CustomWireProtocol;
  api_key?: string | null;
  models?: string[];
}

export interface CustomProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  wire: CustomWireProtocol;
  placeholderModels: string;
}

export const CUSTOM_PROVIDER_PRESETS: readonly CustomProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    wire: 'openai_chat',
    placeholderModels: 'deepseek-chat, deepseek-reasoner',
  },
  {
    id: 'kimi',
    name: 'Kimi (Moonshot)',
    baseUrl: 'https://api.moonshot.cn',
    wire: 'openai_chat',
    placeholderModels: 'kimi-k2.5, moonshot-v1-128k',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    wire: 'anthropic_messages',
    placeholderModels: 'claude-opus-4-6, claude-sonnet-4-6',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    wire: 'openai_responses',
    placeholderModels: 'gpt-5.4, o3, o4-mini',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    wire: 'gemini',
    placeholderModels: 'gemini-2.5-pro, gemini-2.5-flash',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM (BigModel)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    wire: 'openai_chat',
    placeholderModels: 'glm-5, glm-4-plus',
  },
  {
    id: 'qwen',
    name: '通义千问 (DashScope)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
    wire: 'openai_chat',
    placeholderModels: 'qwen3-max, qwen3-coder-plus',
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com',
    wire: 'openai_chat',
    placeholderModels: 'MiniMax-M2.7, MiniMax-Text-01',
  },
  {
    id: 'grok',
    name: 'xAI Grok',
    baseUrl: 'https://api.x.ai',
    wire: 'openai_chat',
    placeholderModels: 'grok-4, grok-3',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    wire: 'openai_chat',
    placeholderModels: 'anthropic/claude-sonnet-4.6, google/gemini-2.5-pro',
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow (硅基流动)',
    baseUrl: 'https://api.siliconflow.cn',
    wire: 'openai_chat',
    placeholderModels: 'deepseek-ai/DeepSeek-V3, Qwen/Qwen3-Coder',
  },
  {
    id: 'custom',
    name: 'Custom (自定义兼容端点)',
    baseUrl: '',
    wire: 'openai_chat',
    placeholderModels: 'model-id-1, model-id-2',
  },
];

export interface LocalAccountStatus {
  available: boolean;
  label?: string | null;
}

export interface HarnessInfo {
  id: string;
  name: string;
  installed: boolean;
  location?: string | null;
  builtin?: boolean;
  description?: string;
  supports_local_account?: boolean;
  local_account?: LocalAccountStatus | null;
}

export interface AgentModelItem {
  id: string;
  vendor: string;
  group_id?: number | null;
  is_omni?: boolean;
  is_flagship?: boolean;
}

export interface AgentModels {
  models: string[];
  /** Unfiltered compatible chat models available on the user's key/groups, for continuing legacy sessions. */
  all_models?: string[];
  /** Flagship recommended IDs highlighted at the top of each vendor group. */
  recommended?: string[];
  default: string | null;
  using_omni_key?: boolean;
  items?: AgentModelItem[];
}

export const agentApi = {
  harnesses: () => invoke<HarnessInfo[]>('agent_harnesses'),
  models: (
    harness?: string | null,
    credential?: CredentialSelection | null,
    refresh?: boolean,
  ) =>
    invoke<AgentModels>('agent_models', {
      harness: harness ?? null,
      credential: credential ?? null,
      refresh: Boolean(refresh),
    }),
  listCustomKeys: () => invoke<CustomApiKeyProfile[]>('agent_list_custom_keys'),
  saveCustomKey: (input: SaveCustomApiKeyInput) =>
    invoke<CustomApiKeyProfile>('agent_save_custom_key', { input }),
  deleteCustomKey: (id: string) => invoke<void>('agent_delete_custom_key', { id }),
  sessions: () => invoke<SessionSummary[]>('agent_sessions'),
  session: (id: string) => invoke<Session>('agent_session', { id }),
  search: (query: string) => invoke<SearchHit[]>('agent_search', { query }),
  updateSession: (id: string, patch: SessionPatch) => invoke<SessionSummary>('agent_update_session', { id, patch }),
  setWorkdir: (session: string, workdir: string) => invoke<SessionSummary>('agent_set_workdir', { session, workdir }),
  deleteSession: (id: string) => invoke<void>('agent_delete_session', { id }),
  truncateTurns: (session: string, keepTurns: number) =>
    invoke<Session>('agent_truncate_turns', { session, keepTurns }),
  forkSession: (session: string, throughTurn: number, title?: string | null) =>
    invoke<Session>('agent_fork_session', { session, throughTurn, title: title ?? null }),
  mergeWorktree: (session: string, deleteAfter = true) =>
    invoke<WorktreeMergeResult>('agent_merge_worktree', { session, deleteAfter }),
  removeWorktree: (session: string) => invoke<SessionSummary>('agent_remove_worktree', { session }),
  listSkills: (workdir?: string | null) =>
    invoke<SkillInfo[]>('agent_list_skills', { workdir: workdir ?? null }),
  memoryGet: (workdir?: string | null) =>
    invoke<MemorySnapshot>('agent_memory_get', { workdir: workdir ?? null }),
  memorySave: (scope: 'global' | 'project', workdir: string | null, content: string) =>
    invoke<MemorySnapshot>('agent_memory_save', { scope, workdir, content }),
  memorySettingsSet: (dreamEnabled: boolean, workdir?: string | null) =>
    invoke<MemorySnapshot>('agent_memory_settings_set', { dreamEnabled, workdir: workdir ?? null }),
  memoryRollback: (revisionId: string, workdir?: string | null) =>
    invoke<MemorySnapshot>('agent_memory_rollback', { revisionId, workdir: workdir ?? null }),
  memoryBootstrapProbe: (
    options: MemoryBootstrapProbeOptions,
    onEvent?: (e: MemoryJobEvent) => void,
  ) => {
    const channel = new Channel<MemoryJobEvent>();
    if (onEvent) channel.onmessage = onEvent;
    return invoke<MemoryBootstrapProbeResult>('agent_memory_bootstrap_probe', { options, channel });
  },
  memoryBootstrapCommit: (
    options: MemoryBootstrapCommitOptions,
    onEvent?: (e: MemoryJobEvent) => void,
  ) => {
    const channel = new Channel<MemoryJobEvent>();
    if (onEvent) channel.onmessage = onEvent;
    return invoke<MemoryJobResult>('agent_memory_bootstrap_commit', { options, channel });
  },
  memoryRefresh: (
    options: MemoryRefreshOptions,
    onEvent?: (e: MemoryJobEvent) => void,
  ) => {
    const channel = new Channel<MemoryJobEvent>();
    if (onEvent) channel.onmessage = onEvent;
    return invoke<MemoryJobResult>('agent_memory_refresh', { options, channel });
  },
  compactSession: (session: string) =>
    invoke<CompactSessionResult>('agent_compact_session', { session }),
  /** Starts a turn; returns the session id (new when `session` is null). */
  send: (
    opts: {
      session: string;
      prompt: string;
      images: Attachment[];
      attachments?: TextAttachment[];
      model: string;
      effort: Effort;
      lang: string;
      harness?: string | null;
      workdir?: string | null;
      use_worktree?: boolean;
      clarify?: boolean;
      permission_mode?: PermissionMode;
      credential?: CredentialSelection | null;
    },
    onEvent: (e: AgentEvent) => void,
  ) => {
    const channel = new Channel<AgentEvent>();
    channel.onmessage = onEvent;
    return invoke<string>('agent_send', { options: opts, channel });
  },
  stop: (id: string) => invoke<void>('agent_stop', { id }),
  answer: (session: string, request: string, answers: Record<string, string[]>) =>
    invoke<void>('agent_answer', { session, request, answers }),
  steer: (opts: {
    session: string;
    id: string;
    prompt: string;
    images: Attachment[];
    attachments?: TextAttachment[];
    interrupt?: boolean;
  }) => invoke<{ accepted: boolean }>('agent_steer', { options: opts }),
  cancelSteer: (session: string, steerId: string) =>
    invoke<boolean>('agent_cancel_steer', { session, steerId }),
};

/** Whether a live turn is paused waiting for the user's answer or shell approval. */
export function isTurnAwaitingInput(turn: Turn | null | undefined): boolean {
  if (!turn || turn.status !== 'running') return false;
  return turn.items.some((item) => item.type === 'question' && item.status === 'pending');
}

function inferActivityFromItem(
  item: AgentItem,
  prev?: TurnActivity,
): TurnActivity | undefined {
  const chars = prev?.streamed_chars ?? 0;
  switch (item.type) {
    case 'question':
      if (item.status === 'pending') return { phase: 'asking', tool: 'request_user_input', target: null, streamed_chars: chars };
      return prev?.phase === 'asking' ? { phase: 'thinking', streamed_chars: chars } : prev;
    case 'command_execution':
      if (item.status === 'in_progress') {
        return { phase: 'command', tool: 'exec', target: item.command, streamed_chars: chars };
      }
      return prev;
    case 'file_change':
      if (item.status === 'in_progress') {
        return { phase: 'editing', tool: 'edit_file', target: item.changes[0]?.path ?? null, streamed_chars: chars };
      }
      return prev;
    case 'explore':
      if (item.status === 'in_progress') {
        return { phase: 'exploring', tool: item.kind, target: item.target, streamed_chars: chars };
      }
      return prev;
    case 'web_search':
      return { phase: 'exploring', tool: item.results ? 'web_search' : 'web_fetch', target: item.query, streamed_chars: chars };
    case 'subagent':
      if (item.status === 'in_progress') {
        return { phase: 'exploring', tool: 'subagent', target: item.task, streamed_chars: chars };
      }
      return prev;
    case 'memory_update':
      return { phase: 'thinking', tool: 'memory_write', target: item.summary, streamed_chars: chars };
    case 'reasoning':
      if (item.status === 'in_progress') {
        return { phase: 'thinking', streamed_chars: Math.max(chars, item.text.length) };
      }
      return prev;
    case 'agent_message':
      if (item.status === 'in_progress') {
        return { phase: 'responding', streamed_chars: Math.max(chars, item.text.length) };
      }
      return prev;
    default:
      return prev;
  }
}

/** Codex re-sends an item as it grows; replace by id, else append. */
export function applyItem(items: AgentItem[], item: AgentItem): AgentItem[] {
  const i = items.findIndex((x) => x.id === item.id);
  if (i === -1) return [...items, item];
  const next = items.slice();
  next[i] = item;
  return next;
}

/** Appends streamed text, creating the item if its first piece got here before it. */
export function applyDelta(items: AgentItem[], e: Extract<AgentEvent, { type: 'delta' }>): AgentItem[] {
  const i = items.findIndex((x) => x.id === e.id);
  const base = (i === -1 ? { id: e.id, type: e.item_type, status: 'in_progress' } : items[i]) as Record<string, unknown>;
  const item = { ...base, [e.field]: String(base[e.field] ?? '') + e.text } as AgentItem;
  if (i === -1) return [...items, item];
  const next = items.slice();
  next[i] = item;
  return next;
}

export function applyEvent(turn: Turn, e: AgentEvent): Turn {
  switch (e.type) {
    case 'runtime':
      return { ...turn, runtime: e.percent };
    case 'session':
    case 'steer_consumed':
      return turn;
    case 'usage':
      return { ...turn, usage: e.usage };
    case 'activity':
      return {
        ...turn,
        runtime: undefined,
        activity: {
          phase: e.phase,
          tool: e.tool,
          target: e.target,
          streamed_chars: e.streamed_chars,
          authoritative: true,
        },
      };
    case 'item': {
      const items = applyItem(turn.items, e.item);
      const inferred = inferActivityFromItem(e.item, turn.activity);
      const activity =
        inferred && turn.activity?.authoritative
          ? { ...inferred, streamed_chars: turn.activity.streamed_chars, authoritative: true }
          : inferred;
      return { ...turn, runtime: undefined, items, ...(activity !== undefined ? { activity } : {}) };
    }
    case 'delta': {
      const items = applyDelta(turn.items, e);
      const prevChars = turn.activity?.streamed_chars ?? 0;
      const authoritative = Boolean(turn.activity?.authoritative);
      const deltaChars = authoritative ? 0 : Array.from(e.text).length;
      const phase: ActivityPhase =
        e.item_type === 'reasoning'
          ? 'thinking'
          : e.item_type === 'command_execution'
            ? 'command'
            : e.item_type === 'agent_message'
              ? 'responding'
              : (turn.activity?.phase ?? 'thinking');
      return {
        ...turn,
        runtime: undefined,
        items,
        activity: {
          phase,
          tool: phase === turn.activity?.phase ? turn.activity?.tool : null,
          target: phase === turn.activity?.phase ? turn.activity?.target : null,
          streamed_chars: prevChars + deltaChars,
          authoritative,
        },
      };
    }
    case 'done':
      return { ...turn, status: 'done', runtime: undefined, activity: undefined };
    case 'stopped':
      return { ...turn, status: 'stopped', runtime: undefined, activity: undefined };
    case 'failed':
      return { ...turn, status: 'failed', runtime: undefined, activity: undefined, failure: { kind: e.kind, message: e.message } };
  }
}

/** Applies a coalesced batch of events to a turn in a single immutable pass. */
export function applyEvents(turn: Turn, events: readonly AgentEvent[]): Turn {
  let next = turn;
  for (const e of events) {
    next = applyEvent(next, e);
  }
  return next;
}

/**
 * Extracts a clean one-line summary from model reasoning text for the collapsed
 * thinking pill ("Thought for Ns · <summary>"). Prefers a markdown bold/heading
 * phrase when present, otherwise takes the first meaningful clause.
 */
export function extractThinkingSummary(raw: string, maxChars = 64): string {
  const text = raw.trim();
  if (!text) return '';

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Prefer the first standalone bold heading (**Checking config**) or ATX heading (### Plan).
  let candidate = '';
  for (const line of lines.slice(0, 6)) {
    const boldHeading = line.match(/^\*\*([^*]{2,90})\*\*[.:：。!?！？]*$/);
    if (boldHeading) {
      candidate = boldHeading[1];
      break;
    }
    const atxHeading = line.match(/^#{1,6}\s+(.+)$/);
    if (atxHeading) {
      candidate = atxHeading[1];
      break;
    }
  }
  if (!candidate) {
    candidate = lines[0] ?? '';
  }

  // Strip lightweight Markdown syntax so the pill stays clean plain text.
  const cleaned = candidate
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Recognizes likely relative workspace file paths inside inline code (such as
 * `src/components/Markdown.tsx` or `src-tauri/src/agent/protocol.rs:758`) and
 * returns the normalized file path without trailing line/column suffixes.
 */
export function parseInlineFilePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 220 || /\s/.test(trimmed)) return null;
  if (/^[a-z]+:\/\//i.test(trimmed) || trimmed.startsWith('http:') || trimmed.startsWith('mailto:')) return null;
  if (trimmed.includes('..') || trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('-')) return null;

  const stripped = trimmed.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
  if (!stripped || stripped.startsWith('.') && !stripped.includes('/')) return null;

  // Require either a directory separator + file extension or a known source filename with extension.
  const hasSlash = stripped.includes('/');
  const extMatch = stripped.match(/\.([a-zA-Z0-9]{1,10})$/);
  if (!extMatch) return null;
  const ext = extMatch[1].toLowerCase();
  const CODE_EXTS = new Set([
    'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'go', 'py', 'rb', 'java', 'kt', 'swift',
    'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'php', 'css', 'scss', 'less', 'html', 'htm', 'vue', 'svelte',
    'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'md', 'mdx', 'txt', 'sql', 'sh', 'zsh', 'bash', 'ps1',
    'xml', 'svg', 'env', 'lock', 'cfg', 'conf', 'dockerfile', 'prisma', 'graphql', 'proto',
  ]);
  if (!CODE_EXTS.has(ext)) return null;
  if (!hasSlash && !/^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/.test(stripped)) return null;
  if (!/^[A-Za-z0-9_@./-]+$/.test(stripped)) return null;
  return stripped.replace(/^\.\//, '');
}

/** What the conversation view draws: runs of commands, file edits or code reads fold into one row. */
export type Block =
  | { kind: 'single'; item: AgentItem }
  | { kind: 'commands'; items: Extract<AgentItem, { type: 'command_execution' }>[] }
  | { kind: 'files'; items: Extract<AgentItem, { type: 'file_change' }>[] }
  | { kind: 'explores'; items: Extract<AgentItem, { type: 'explore' }>[] };

export function toBlocks(items: AgentItem[]): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (item.type === 'command_execution') {
      if (last?.kind === 'commands') last.items.push(item);
      else out.push({ kind: 'commands', items: [item] });
    } else if (item.type === 'file_change') {
      if (last?.kind === 'files') last.items.push(item);
      else out.push({ kind: 'files', items: [item] });
    } else if (item.type === 'explore') {
      if (last?.kind === 'explores') last.items.push(item);
      else out.push({ kind: 'explores', items: [item] });
    } else {
      out.push({ kind: 'single', item });
    }
  }
  return out;
}
