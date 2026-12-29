import { Channel, invoke } from '@tauri-apps/api/core';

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
      changes: { path: string; kind: 'add' | 'delete' | 'update' }[];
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
  | { id: string; type: 'web_search'; query: string }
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
    }
  | {
      type: 'activity';
      phase: ActivityPhase;
      tool?: string | null;
      target?: string | null;
      streamed_chars: number;
    }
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

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh'];

export interface Turn {
  prompt: string;
  /** Data URLs of attached screenshots, for display only. */
  images: string[];
  items: AgentItem[];
  status: 'running' | 'done' | 'stopped' | 'failed';
  failure?: { kind: FailureKind; message: string };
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
  createdAt: number;
  backendAccepted?: boolean;
}

export interface HarnessInfo {
  id: string;
  name: string;
  installed: boolean;
  location?: string | null;
  builtin?: boolean;
  description?: string;
}

export interface AgentModelItem {
  id: string;
  vendor: string;
  group_id?: number | null;
  is_omni?: boolean;
}

export interface AgentModels {
  models: string[];
  /** Unfiltered compatible chat models available on the user's key/groups, for continuing legacy sessions. */
  all_models?: string[];
  default: string | null;
  using_omni_key?: boolean;
  items?: AgentModelItem[];
}

export const agentApi = {
  harnesses: () => invoke<HarnessInfo[]>('agent_harnesses'),
  models: (harness?: string | null) => invoke<AgentModels>('agent_models', { harness: harness ?? null }),
  sessions: () => invoke<SessionSummary[]>('agent_sessions'),
  session: (id: string) => invoke<Session>('agent_session', { id }),
  search: (query: string) => invoke<SearchHit[]>('agent_search', { query }),
  updateSession: (id: string, patch: SessionPatch) => invoke<SessionSummary>('agent_update_session', { id, patch }),
  setWorkdir: (session: string, workdir: string) => invoke<SessionSummary>('agent_set_workdir', { session, workdir }),
  deleteSession: (id: string) => invoke<void>('agent_delete_session', { id }),
  /** Starts a turn; returns the session id (new when `session` is null). */
  send: (
    opts: {
      session: string;
      prompt: string;
      images: Attachment[];
      model: string;
      effort: Effort;
      lang: string;
      harness?: string | null;
      workdir?: string | null;
      use_worktree?: boolean;
      clarify?: boolean;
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
      return { phase: 'exploring', tool: 'web_fetch', target: item.query, streamed_chars: chars };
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
