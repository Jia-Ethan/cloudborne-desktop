import type {
  Attachment,
  CredentialSelection,
  Effort,
  PermissionMode,
  QueuedSteerItem,
  TextAttachment,
} from './agent';

export const MAX_ATTACHMENTS_PER_TURN = 4;
export const MAX_TEXT_ATTACHMENTS_PER_TURN = 6;

export interface SteerRoutingSnapshot {
  harness: string;
  model: string;
  effort: Effort;
  workdir: string | null;
  clarify: boolean;
  permissionMode?: PermissionMode;
  credential?: CredentialSelection;
  slot: 'primary' | 'split';
}

export interface SteerQueueEntry extends QueuedSteerItem {
  orderSeq: number;
  originRunToken: number;
  delivery: 'pending_ipc' | 'backend' | 'awaiting_verdict' | 'local';
  resolveCancel?: (item: SteerQueueEntry | null) => void;
  interrupt?: boolean;
  routing: SteerRoutingSnapshot;
}

export type ResolveSteerOutcome =
  | { kind: 'already_handled' }
  | { kind: 'cancelled_before_backend' }
  | { kind: 'backend_queued'; needsBackendCancel: boolean }
  | { kind: 'local_queued' }
  | { kind: 'stop_for_interrupt' }
  | { kind: 'dispatch_now'; entry: SteerQueueEntry };

export type BeginCancelOutcome =
  | { kind: 'none' }
  | { kind: 'capacity_exceeded'; entry: SteerQueueEntry }
  | { kind: 'removed_local'; entry: SteerQueueEntry }
  | { kind: 'await_pending_ipc'; promise: Promise<SteerQueueEntry | null> }
  | { kind: 'await_backend'; entry: SteerQueueEntry; promise: Promise<SteerQueueEntry | null> };

export type SettleTurnOutcome =
  | { kind: 'idle' }
  | { kind: 'auto_send'; next: SteerQueueEntry }
  | { kind: 'wait_head_ipc' }
  | { kind: 'restore_draft'; text: string; images: Attachment[]; attachments?: TextAttachment[] };

interface ProgrammaticInterrupt {
  runToken: number;
  steerId: string;
}

interface ScopeQueueState {
  activeRuns: Map<string, number>;
  activeRoutes: Map<string, SteerRoutingSnapshot>;
  // Only held while a successful turn is waiting for the FIFO head's IPC.
  autoHandoffAllowed: Map<string, number>;
  manualStoppedRunToken: Map<string, number>;
  // Run tokens that were manually stopped, failed, or background-settled and must never auto-promote into a new turn.
  disallowedPromoteTokens: Set<number>;
  programmaticStops: Map<string, ProgrammaticInterrupt>;
  queues: Map<string, SteerQueueEntry[]>;
  consumed: Map<string, Set<string>>;
}

function createScopeState(): ScopeQueueState {
  return {
    activeRuns: new Map(),
    activeRoutes: new Map(),
    autoHandoffAllowed: new Map(),
    manualStoppedRunToken: new Map(),
    disallowedPromoteTokens: new Set(),
    programmaticStops: new Map(),
    queues: new Map(),
    consumed: new Map(),
  };
}

function scopeKeyOf(scope: string | number | null | undefined): string {
  return scope == null ? '__signed_out__' : String(scope);
}

/**
 * Synchronous, per-scope state machine for active turns and mid-run steering queues.
 * Partitions state by `<station>:<userId>` scope so temporary account switches preserve
 * live background turn tracking (`A -> B -> A`) without leaking across accounts.
 */
export class SteerQueueController {
  private currentScopeKey?: string;
  private runSeq = 0;
  private entrySeq = 0;
  private scopes = new Map<string, ScopeQueueState>();

  private stateFor(scope?: string | number | null): ScopeQueueState {
    const key = scope === undefined ? this.currentScopeKey ?? scopeKeyOf(null) : scopeKeyOf(scope);
    let st = this.scopes.get(key);
    if (!st) {
      st = createScopeState();
      this.scopes.set(key, st);
    }
    return st;
  }

  private isBackgroundScope(scope: string | number | null): boolean {
    return this.currentScopeKey !== undefined && this.currentScopeKey !== scopeKeyOf(scope);
  }

  /** Switches the active foreground `<station>:<userId>` scope without destroying background scopes' live run tokens. */
  setActiveScope(nextScope: string | number | null): void {
    this.currentScopeKey = scopeKeyOf(nextScope);
    if (nextScope === null) {
      this.scopes.delete('__signed_out__');
    }
  }

  /** Alias kept for unit tests that explicitly reset a scope from scratch. */
  resetScope(nextScope: string | number | null): void {
    const key = scopeKeyOf(nextScope);
    this.scopes.set(key, createScopeState());
    this.currentScopeKey = key;
  }

  startRun(
    scope: string | number | null,
    sessionId: string,
    route?: SteerRoutingSnapshot,
  ): number | null {
    const st = this.stateFor(scope);
    if (st.activeRuns.has(sessionId)) return null;
    const token = ++this.runSeq;
    st.autoHandoffAllowed.delete(sessionId);
    st.programmaticStops.delete(sessionId);
    st.activeRuns.set(sessionId, token);
    if (route) st.activeRoutes.set(sessionId, route);
    return token;
  }

  getActiveRoute(scope: string | number | null, sessionId: string): SteerRoutingSnapshot | null {
    return this.stateFor(scope).activeRoutes.get(sessionId) ?? null;
  }

  /** Synchronizes authoritative session workdir changes onto active runs and queued follow-ups (H8). */
  updateSessionWorkdir(scope: string | number | null, sessionId: string, workdir: string | null): void {
    const st = this.stateFor(scope);
    const active = st.activeRoutes.get(sessionId);
    if (active) {
      st.activeRoutes.set(sessionId, { ...active, workdir });
    }
    const list = st.queues.get(sessionId);
    if (list) {
      for (const entry of list) {
        entry.routing = { ...entry.routing, workdir };
      }
    }
  }

  abortRun(scope: string | number | null, sessionId: string, token?: number): void {
    const st = this.stateFor(scope);
    if (token !== undefined && st.activeRuns.get(sessionId) !== token) return;
    const active = st.activeRuns.get(sessionId);
    if (active !== undefined) this.settleTurn(scope, sessionId, active, 'failed', 0, { keepQueued: true });
  }

  /** Remember intent even if the interrupt request has not come back yet. */
  markManualStop(scope: string | number | null, sessionId: string): void {
    const st = this.stateFor(scope);
    const token = st.activeRuns.get(sessionId);
    if (token !== undefined) {
      st.manualStoppedRunToken.set(sessionId, token);
      st.disallowedPromoteTokens.add(token);
    }
    st.programmaticStops.delete(sessionId);
    st.autoHandoffAllowed.delete(sessionId);
  }

  currentRunToken(scope: string | number | null, sessionId: string): number | null {
    const st = this.stateFor(scope);
    return st.activeRuns.get(sessionId) ?? st.autoHandoffAllowed.get(sessionId) ?? null;
  }

  canPromoteAfterCancel(
    scope: string | number | null,
    entryOriginToken: number,
    promoteStartToken: number | null,
  ): boolean {
    if (this.isBackgroundScope(scope)) return false;
    const st = this.stateFor(scope);
    if (st.disallowedPromoteTokens.has(entryOriginToken)) return false;
    if (promoteStartToken !== null && st.disallowedPromoteTokens.has(promoteStartToken)) return false;
    return true;
  }

  /** True if a turn is actively running OR holding the send lock while awaiting head `pending_ipc` handoff. */
  isRunning(sessionId: string | null | undefined, scope?: string | number | null): boolean {
    if (!sessionId) return false;
    const st = this.stateFor(scope);
    return st.activeRuns.has(sessionId) || st.autoHandoffAllowed.has(sessionId);
  }

  deleteSession(scope: string | number | null, sessionId: string): void {
    const st = this.stateFor(scope);
    const list = st.queues.get(sessionId) ?? [];
    for (const entry of list) {
      this.resolveCancel(entry, null);
    }
    st.activeRuns.delete(sessionId);
    st.activeRoutes.delete(sessionId);
    st.autoHandoffAllowed.delete(sessionId);
    st.manualStoppedRunToken.delete(sessionId);
    st.programmaticStops.delete(sessionId);
    st.queues.delete(sessionId);
    st.consumed.delete(sessionId);
  }

  visibleQueue(sessionId: string, scope?: string | number | null): QueuedSteerItem[] {
    const st = this.stateFor(scope);
    const list = st.queues.get(sessionId);
    if (!list || list.length === 0) return [];
    return list
      .filter((e) => !e.resolveCancel)
      .map((e) => ({
        id: e.id,
        prompt: e.prompt,
        images: e.images,
        attachments: e.attachments,
        createdAt: e.createdAt,
        backendAccepted: e.delivery === 'backend',
      }));
  }

  snapshotAllVisible(scope?: string | number | null): Record<string, QueuedSteerItem[]> {
    const st = this.stateFor(scope);
    const out: Record<string, QueuedSteerItem[]> = {};
    for (const sessionId of st.queues.keys()) {
      const visible = this.visibleQueue(sessionId, scope);
      if (visible.length > 0) out[sessionId] = visible;
    }
    return out;
  }

  private consumedSet(st: ScopeQueueState, sessionId: string): Set<string> {
    let set = st.consumed.get(sessionId);
    if (!set) {
      set = new Set<string>();
      st.consumed.set(sessionId, set);
    }
    return set;
  }

  private resolveCancel(entry: SteerQueueEntry, result: SteerQueueEntry | null): void {
    const resolve = entry.resolveCancel;
    entry.resolveCancel = undefined;
    resolve?.(result);
  }

  /** Insert synchronously BEFORE invoking `agent_steer` IPC so early `steer_consumed` events win cleanly. */
  enqueuePending(
    scope: string | number | null,
    sessionId: string,
    item: {
      id: string;
      prompt: string;
      images: Attachment[];
      attachments?: TextAttachment[];
      createdAt: number;
      interrupt: boolean;
      routing: SteerRoutingSnapshot;
    },
  ): boolean {
    const st = this.stateFor(scope);
    const originRunToken = st.activeRuns.get(sessionId) ?? st.autoHandoffAllowed.get(sessionId);
    if (originRunToken === undefined || this.consumedSet(st, sessionId).has(item.id)) return false;
    const list = st.queues.get(sessionId) ?? [];
    list.push({
      id: item.id,
      orderSeq: ++this.entrySeq,
      prompt: item.prompt,
      images: item.images,
      attachments: item.attachments,
      createdAt: item.createdAt,
      backendAccepted: false,
      delivery: 'pending_ipc',
      originRunToken,
      interrupt: item.interrupt,
      routing: item.routing,
    });
    st.queues.set(sessionId, list);
    return true;
  }

  /** Restores a recalled/cancelled entry at its original FIFO `orderSeq` position (used on capacity rollback). */
  restoreEntry(scope: string | number | null, sessionId: string, entry: SteerQueueEntry): void {
    const st = this.stateFor(scope);
    if (this.consumedSet(st, sessionId).has(entry.id)) return;
    const list = st.queues.get(sessionId) ?? [];
    const normalized: SteerQueueEntry = {
      ...entry,
      orderSeq: entry.orderSeq ?? ++this.entrySeq,
      delivery: 'local',
      backendAccepted: false,
      resolveCancel: undefined,
      interrupt: false,
    };
    const insertAt = list.findIndex((e) => e.orderSeq > normalized.orderSeq);
    if (insertAt === -1) list.push(normalized);
    else list.splice(insertAt, 0, normalized);
    st.queues.set(sessionId, list);
  }

  /** Re-inserts a popped follow-up entry at the front if `dispatchSend` or TOTP Step-Up was cancelled. */
  requeueFront(scope: string | number | null, sessionId: string, entry: SteerQueueEntry): void {
    const st = this.stateFor(scope);
    if (this.consumedSet(st, sessionId).has(entry.id)) return;
    const list = st.queues.get(sessionId) ?? [];
    list.unshift({
      ...entry,
      delivery: 'local',
      backendAccepted: false,
      resolveCancel: undefined,
      interrupt: false,
    });
    st.queues.set(sessionId, list);
  }

  /** Marks steer IDs as authoritatively consumed by the backend turn (tombstoned against late IPC returns). */
  markConsumed(scope: string | number | null, sessionId: string, ids: readonly string[]): boolean {
    if (ids.length === 0) return false;
    const st = this.stateFor(scope);
    const set = this.consumedSet(st, sessionId);
    for (const id of ids) set.add(id);
    const list = st.queues.get(sessionId);
    if (!list) return false;
    let changed = false;
    const next: SteerQueueEntry[] = [];
    for (const entry of list) {
      if (set.has(entry.id)) {
        changed = true;
        this.resolveCancel(entry, null);
      } else {
        next.push(entry);
      }
    }
    if (!changed) return false;
    if (next.length === 0) st.queues.delete(sessionId);
    else st.queues.set(sessionId, next);
    return true;
  }

  /** A permission is single-use. Only the matching turn can release a waiting FIFO head. */
  private tryPopHandoffHead(st: ScopeQueueState, sessionId: string, runToken: number): SteerQueueEntry | null {
    if (st.autoHandoffAllowed.get(sessionId) !== runToken) return null;
    const list = st.queues.get(sessionId);
    const head = list?.find((e) => !e.resolveCancel);
    if (head?.delivery === 'pending_ipc') return null;
    st.autoHandoffAllowed.delete(sessionId);
    return head ? this.removeById(st, sessionId, head.id) : null;
  }

  resolveSteerIpc(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    accepted: boolean,
    isBackgroundScope = this.isBackgroundScope(scope),
  ): ResolveSteerOutcome {
    const st = this.stateFor(scope);
    const entry = st.queues.get(sessionId)?.find((e) => e.id === steerId);
    if (!entry || entry.delivery !== 'pending_ipc') return { kind: 'already_handled' };

    const token = entry.originRunToken;
    const sameRun = st.activeRuns.get(sessionId) === token;
    if (accepted && sameRun) {
      entry.delivery = 'backend';
      entry.backendAccepted = true;
      return { kind: 'backend_queued', needsBackendCancel: Boolean(entry.resolveCancel) };
    }

    entry.delivery = 'local';
    const cancelling = Boolean(entry.resolveCancel);
    if (cancelling) {
      this.removeById(st, sessionId, steerId);
      this.resolveCancel(entry, entry);
    }
    // The foreground account owns the stop IPC. Never record a stop that it cannot issue.
    if (isBackgroundScope) {
      if (st.autoHandoffAllowed.get(sessionId) === token) st.autoHandoffAllowed.delete(sessionId);
      return cancelling ? { kind: 'cancelled_before_backend' } : { kind: 'local_queued' };
    }
    const head = this.tryPopHandoffHead(st, sessionId, token);
    if (head) return { kind: 'dispatch_now', entry: head };
    if (cancelling) return { kind: 'cancelled_before_backend' };

    if (entry.interrupt && sameRun && st.manualStoppedRunToken.get(sessionId) !== token) {
      if (!st.programmaticStops.has(sessionId)) {
        st.programmaticStops.set(sessionId, { runToken: token, steerId });
      }
      return { kind: 'stop_for_interrupt' };
    }
    return { kind: 'local_queued' };
  }

  /**
   * Begins cancelling/recalling a specific or most-recent queued entry synchronously.
   * Pass `maxImages` when recalling into the composer draft so an entry exceeding
   * remaining attachment capacity stays safely in the queue instead of slicing images (H-03).
   */
  beginCancel(
    scope: string | number | null,
    sessionId: string,
    steerId?: string,
    opts?: { maxImages?: number },
  ): BeginCancelOutcome {
    const st = this.stateFor(scope);
    const list = st.queues.get(sessionId);
    if (!list || list.length === 0) return { kind: 'none' };

    let idx = -1;
    if (steerId !== undefined) {
      idx = list.findIndex((e) => e.id === steerId && !e.resolveCancel);
    } else {
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].resolveCancel) {
          idx = i;
          break;
        }
      }
    }
    if (idx === -1) return { kind: 'none' };
    const entry = list[idx];

    if (opts?.maxImages !== undefined && entry.images.length > opts.maxImages) {
      return { kind: 'capacity_exceeded', entry };
    }

    if (st.programmaticStops.get(sessionId)?.steerId === entry.id) {
      st.programmaticStops.delete(sessionId);
    }

    if (entry.delivery === 'local') {
      list.splice(idx, 1);
      if (list.length === 0) st.queues.delete(sessionId);
      if (!list.some((e) => !e.resolveCancel)) st.autoHandoffAllowed.delete(sessionId);
      return { kind: 'removed_local', entry };
    }

    // One caller owns the entry until removal, consumption or terminal reconciliation.
    const promise = new Promise<SteerQueueEntry | null>((resolve) => {
      entry.resolveCancel = resolve;
    });
    return entry.delivery === 'pending_ipc'
      ? { kind: 'await_pending_ipc', promise }
      : { kind: 'await_backend', entry, promise };
  }

  completeBackendCancel(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    removedByBackend: boolean,
  ): void {
    const st = this.stateFor(scope);
    const entry = st.queues.get(sessionId)?.find((e) => e.id === steerId);
    // Consumption or settlement may already have resolved the original cancellation.
    if (!entry?.resolveCancel || entry.delivery !== 'backend') return;
    if (!removedByBackend) {
      // close_builtin clears steers on teardown too. Only the ordered channel can tell us which won.
      entry.delivery = 'awaiting_verdict';
      return;
    }
    this.removeById(st, sessionId, steerId);
    this.resolveCancel(entry, entry);
  }

  settleTurn(
    scope: string | number | null,
    sessionId: string,
    runToken: number,
    endKind: 'done' | 'stopped' | 'failed',
    existingDraftImagesCount: number,
    opts?: { keepQueued?: boolean },
  ): SettleTurnOutcome {
    const st = this.stateFor(scope);
    if (st.activeRuns.get(sessionId) !== runToken) return { kind: 'idle' };
    const manual = st.manualStoppedRunToken.get(sessionId) === runToken;
    const progStop = st.programmaticStops.get(sessionId);
    st.activeRuns.delete(sessionId);
    st.activeRoutes.delete(sessionId);
    st.manualStoppedRunToken.delete(sessionId);
    st.programmaticStops.delete(sessionId);
    st.autoHandoffAllowed.delete(sessionId);

    const keepQueued = opts?.keepQueued ?? this.isBackgroundScope(scope);
    const canHandoff = !keepQueued && !manual && endKind !== 'failed' && (endKind === 'done' || progStop?.runToken === runToken);
    if (!canHandoff) {
      st.disallowedPromoteTokens.add(runToken);
    }

    const list = st.queues.get(sessionId);
    if (!list) return { kind: 'idle' };

    const waitForIpc = canHandoff && endKind === 'done';
    // All consumed IDs have already left via the ordered event channel. Hand each
    // remaining cancellation to its sole waiter before considering draft or FIFO recovery.
    const remaining = list.filter((entry) => {
      entry.interrupt = false;
      entry.backendAccepted = false;
      if (!waitForIpc || entry.originRunToken !== runToken || entry.delivery !== 'pending_ipc' || entry.resolveCancel) {
        entry.delivery = 'local';
      }
      if (!entry.resolveCancel) return true;
      this.resolveCancel(entry, entry);
      return false;
    });
    if (!remaining.length) {
      st.queues.delete(sessionId);
      return { kind: 'idle' };
    }
    st.queues.set(sessionId, remaining);
    if (keepQueued) return { kind: 'idle' };

    if (canHandoff && progStop?.runToken === runToken) {
      const next = this.removeById(st, sessionId, progStop.steerId);
      if (next) return { kind: 'auto_send', next };
    }
    if (waitForIpc) {
      st.autoHandoffAllowed.set(sessionId, runToken);
      const head = this.tryPopHandoffHead(st, sessionId, runToken);
      return head ? { kind: 'auto_send', next: head } : { kind: 'wait_head_ipc' };
    }

    const prompts: string[] = [];
    const images: Attachment[] = [];
    const attachments: TextAttachment[] = [];
    const budget = Math.max(0, MAX_ATTACHMENTS_PER_TURN - existingDraftImagesCount);
    const overflow = remaining.filter((entry) => {
      if (images.length + entry.images.length > budget) return true;
      if (entry.attachments?.length && attachments.length + entry.attachments.length > MAX_TEXT_ATTACHMENTS_PER_TURN) {
        return true;
      }
      if (entry.prompt) prompts.push(entry.prompt);
      images.push(...entry.images);
      if (entry.attachments?.length) attachments.push(...entry.attachments);
      return false;
    });
    if (overflow.length) st.queues.set(sessionId, overflow);
    else st.queues.delete(sessionId);
    return prompts.length || images.length || attachments.length
      ? { kind: 'restore_draft', text: prompts.join('\n'), images, ...(attachments.length ? { attachments } : {}) }
      : { kind: 'idle' };
  }

  private removeById(st: ScopeQueueState, sessionId: string, steerId: string): SteerQueueEntry | null {
    const list = st.queues.get(sessionId);
    if (!list) return null;
    const idx = list.findIndex((e) => e.id === steerId);
    if (idx === -1) return null;
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) st.queues.delete(sessionId);
    return removed;
  }

  /** Reports whether any foreground or background account scope currently has a running turn or queued steer. */
  hasAnyActiveWork(): boolean {
    for (const st of this.scopes.values()) {
      if (st.activeRuns.size > 0 || st.autoHandoffAllowed.size > 0) return true;
      for (const q of st.queues.values()) {
        if (q.length > 0) return true;
      }
    }
    return false;
  }
}
