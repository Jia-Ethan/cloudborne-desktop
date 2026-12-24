import type { Attachment, Effort, QueuedSteerItem } from './agent';

export const MAX_ATTACHMENTS_PER_TURN = 4;

export interface SteerRoutingSnapshot {
  harness: string;
  model: string;
  effort: Effort;
  workdir: string | null;
  clarify: boolean;
  slot: 'primary' | 'split';
}

export interface SteerQueueEntry extends QueuedSteerItem {
  delivery: 'pending_ipc' | 'backend' | 'local';
  cancelling?: boolean;
  interrupt?: boolean;
  routing: SteerRoutingSnapshot;
  pendingCancelResolvers?: ((item: SteerQueueEntry | null) => void)[];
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
  | { kind: 'await_backend'; entry: SteerQueueEntry };

export type SettleTurnOutcome =
  | { kind: 'idle' }
  | { kind: 'auto_send'; next: SteerQueueEntry }
  | { kind: 'wait_head_ipc' }
  | { kind: 'restore_draft'; text: string; images: Attachment[] };

interface ProgrammaticInterrupt {
  runToken: number;
  steerId: string;
}

interface ScopeQueueState {
  activeRuns: Map<string, number>;
  activeRoutes: Map<string, SteerRoutingSnapshot>;
  handoffPending: Set<string>;
  programmaticStops: Map<string, ProgrammaticInterrupt>;
  queues: Map<string, SteerQueueEntry[]>;
  consumed: Map<string, Set<string>>;
}

function createScopeState(): ScopeQueueState {
  return {
    activeRuns: new Map(),
    activeRoutes: new Map(),
    handoffPending: new Set(),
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
  private currentScopeKey = scopeKeyOf(null);
  private runSeq = 0;
  private scopes = new Map<string, ScopeQueueState>();

  private stateFor(scope?: string | number | null): ScopeQueueState {
    const key = scope === undefined ? this.currentScopeKey : scopeKeyOf(scope);
    let st = this.scopes.get(key);
    if (!st) {
      st = createScopeState();
      this.scopes.set(key, st);
    }
    return st;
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
    st.handoffPending.delete(sessionId);
    st.programmaticStops.delete(sessionId);
    st.activeRuns.set(sessionId, token);
    if (route) st.activeRoutes.set(sessionId, route);
    return token;
  }

  getActiveRoute(scope: string | number | null, sessionId: string): SteerRoutingSnapshot | null {
    return this.stateFor(scope).activeRoutes.get(sessionId) ?? null;
  }

  abortRun(scope: string | number | null, sessionId: string, token?: number): void {
    const st = this.stateFor(scope);
    if (token !== undefined && st.activeRuns.get(sessionId) !== token) return;
    st.activeRuns.delete(sessionId);
    st.activeRoutes.delete(sessionId);
    st.handoffPending.delete(sessionId);
    st.programmaticStops.delete(sessionId);
  }

  /** Clears any programmatic external-CLI interrupt marker when the user explicitly clicks Stop / presses Esc. */
  markManualStop(scope: string | number | null, sessionId: string): void {
    this.stateFor(scope).programmaticStops.delete(sessionId);
  }

  /** True if a turn is actively running OR holding the send lock while awaiting head `pending_ipc` handoff. */
  isRunning(sessionId: string | null | undefined, scope?: string | number | null): boolean {
    if (!sessionId) return false;
    const st = this.stateFor(scope);
    return st.activeRuns.has(sessionId) || st.handoffPending.has(sessionId);
  }

  deleteSession(scope: string | number | null, sessionId: string): void {
    const st = this.stateFor(scope);
    const list = st.queues.get(sessionId) ?? [];
    for (const entry of list) {
      this.resolvePendingCancels(entry, null);
    }
    st.activeRuns.delete(sessionId);
    st.activeRoutes.delete(sessionId);
    st.handoffPending.delete(sessionId);
    st.programmaticStops.delete(sessionId);
    st.queues.delete(sessionId);
    st.consumed.delete(sessionId);
  }

  visibleQueue(sessionId: string, scope?: string | number | null): QueuedSteerItem[] {
    const st = this.stateFor(scope);
    const list = st.queues.get(sessionId);
    if (!list || list.length === 0) return [];
    return list
      .filter((e) => !e.cancelling)
      .map((e) => ({
        id: e.id,
        prompt: e.prompt,
        images: e.images,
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

  private resolvePendingCancels(entry: SteerQueueEntry, result: SteerQueueEntry | null): void {
    const resolvers = entry.pendingCancelResolvers;
    if (!resolvers || resolvers.length === 0) return;
    entry.pendingCancelResolvers = [];
    for (const resolve of resolvers) {
      resolve(result);
    }
  }

  /** Insert synchronously BEFORE invoking `agent_steer` IPC so early `steer_consumed` events win cleanly. */
  enqueuePending(
    scope: string | number | null,
    sessionId: string,
    item: {
      id: string;
      prompt: string;
      images: Attachment[];
      createdAt: number;
      interrupt: boolean;
      routing: SteerRoutingSnapshot;
    },
  ): boolean {
    const st = this.stateFor(scope);
    if (this.consumedSet(st, sessionId).has(item.id)) return false;
    const list = st.queues.get(sessionId) ?? [];
    list.push({
      id: item.id,
      prompt: item.prompt,
      images: item.images,
      createdAt: item.createdAt,
      backendAccepted: false,
      delivery: 'pending_ipc',
      interrupt: item.interrupt,
      routing: item.routing,
    });
    st.queues.set(sessionId, list);
    return true;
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
      cancelling: false,
      interrupt: false,
      pendingCancelResolvers: undefined,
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
        this.resolvePendingCancels(entry, null);
      } else {
        next.push(entry);
      }
    }
    if (!changed) return false;
    if (next.length === 0) st.queues.delete(sessionId);
    else st.queues.set(sessionId, next);
    return true;
  }

  /** Pops the ready FIFO head when no active run is holding the session (H-04 unified handoff). */
  private tryPopHandoffHead(st: ScopeQueueState, sessionId: string): SteerQueueEntry | null {
    if (st.activeRuns.has(sessionId)) return null;
    const list = st.queues.get(sessionId);
    if (!list || list.length === 0) {
      st.handoffPending.delete(sessionId);
      return null;
    }
    const headIdx = list.findIndex((e) => !e.cancelling);
    if (headIdx === -1) {
      st.handoffPending.delete(sessionId);
      return null;
    }
    if (list[headIdx].delivery === 'pending_ipc') {
      // Hold send lock until the FIFO head's IPC settles so later items cannot leapfrog it!
      st.handoffPending.add(sessionId);
      return null;
    }
    const [picked] = list.splice(headIdx, 1);
    picked.interrupt = false;
    if (list.length === 0) st.queues.delete(sessionId);
    st.handoffPending.delete(sessionId);
    return picked;
  }

  /** Reconciles the result of `agent_steer` IPC with current run, cancellation, and consumption state. */
  resolveSteerIpc(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    accepted: boolean,
  ): ResolveSteerOutcome {
    const st = this.stateFor(scope);
    if (this.consumedSet(st, sessionId).has(steerId)) {
      const removed = this.removeById(st, sessionId, steerId);
      if (removed) this.resolvePendingCancels(removed, null);
      return { kind: 'already_handled' };
    }
    const list = st.queues.get(sessionId);
    const entry = list?.find((e) => e.id === steerId);
    if (!entry) return { kind: 'already_handled' };

    // If the turn already terminated on the ordered event channel without emitting
    // `SteerConsumed` for `steerId`, the backend dropped its reservation without consuming it.
    const effectiveAccepted = accepted && st.activeRuns.has(sessionId);

    if (effectiveAccepted) {
      entry.delivery = 'backend';
      entry.backendAccepted = true;
      return { kind: 'backend_queued', needsBackendCancel: Boolean(entry.cancelling) };
    }

    // `accepted === false`: backend never took ownership (external CLI harness or turn already finished).
    if (entry.cancelling) {
      const removed = this.removeById(st, sessionId, steerId);
      if (removed) this.resolvePendingCancels(removed, removed);
      // Removing a cancelling head may unblock a ready second item waiting in handoffPending!
      const unblocked = this.tryPopHandoffHead(st, sessionId);
      if (unblocked) return { kind: 'dispatch_now', entry: unblocked };
      return { kind: 'cancelled_before_backend' };
    }

    entry.delivery = 'local';
    entry.backendAccepted = false;

    const activeRunToken = st.activeRuns.get(sessionId);
    if (activeRunToken === undefined) {
      // Turn already finished (`done` or programmatic stop): strictly dispatch FIFO head only!
      const head = this.tryPopHandoffHead(st, sessionId);
      if (head) return { kind: 'dispatch_now', entry: head };
      return { kind: 'local_queued' };
    }

    if (entry.interrupt) {
      // Record explicit programmatic interrupt on external CLI so manual stop vs steer-stop are never confused (H-02).
      if (!st.programmaticStops.has(sessionId)) {
        st.programmaticStops.set(sessionId, { runToken: activeRunToken, steerId: entry.id });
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
      idx = list.findIndex((e) => e.id === steerId && !e.cancelling);
    } else {
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].cancelling) {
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
      if (!st.activeRuns.has(sessionId) && !st.queues.get(sessionId)?.some((e) => !e.cancelling)) {
        st.handoffPending.delete(sessionId);
      }
      return { kind: 'removed_local', entry };
    }

    entry.cancelling = true;
    if (entry.delivery === 'pending_ipc') {
      // Wait for `agent_steer` IPC to finish first instead of calling `agent_cancel_steer` prematurely (H-01)!
      const promise = new Promise<SteerQueueEntry | null>((resolve) => {
        if (!entry.pendingCancelResolvers) entry.pendingCancelResolvers = [];
        entry.pendingCancelResolvers.push(resolve);
      });
      return { kind: 'await_pending_ipc', promise };
    }

    return { kind: 'await_backend', entry };
  }

  /** Finalizes an async `agent_cancel_steer` call for an entry that WAS `accepted: true` on the backend. */
  completeBackendCancel(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    removedByBackend: boolean,
  ): { cancelled: SteerQueueEntry | null; unblockedNext: SteerQueueEntry | null } {
    const st = this.stateFor(scope);
    const alreadyConsumed = this.consumedSet(st, sessionId).has(steerId);
    const turnEndedUnconsumed = !removedByBackend && !st.activeRuns.has(sessionId) && !alreadyConsumed;
    const effectivelyRemoved = removedByBackend || turnEndedUnconsumed;
    if (!effectivelyRemoved) {
      this.consumedSet(st, sessionId).add(steerId);
    }
    const entry = this.removeById(st, sessionId, steerId);
    const result = effectivelyRemoved ? (entry ?? null) : null;
    if (entry) this.resolvePendingCancels(entry, result);
    const unblockedNext = this.tryPopHandoffHead(st, sessionId);
    return { cancelled: result, unblockedNext };
  }

  /**
   * Settles a finished turn (`done` | `stopped` | `failed`) atomically:
   * - Rejects stale `runToken` before touching any state (M-01)
   * - Auto-sends an interrupt item on `stopped` ONLY if we programmatically initiated the stop for that `runToken` (H-02)
   * - Holds `handoffPending` lock on `done` if FIFO head is still `pending_ipc` (H-04)
   * - On manual `stopped` or `failed`, restores unconsumed entries (including unconsumed builtin interrupt/queue entries!)
   *   up to `MAX_ATTACHMENTS_PER_TURN` without losing extra image entries.
   */
  settleTurn(
    scope: string | number | null,
    sessionId: string,
    runToken: number,
    endKind: 'done' | 'stopped' | 'failed',
    existingDraftImagesCount: number,
  ): SettleTurnOutcome {
    const st = this.stateFor(scope);
    if (st.activeRuns.get(sessionId) !== runToken) {
      return { kind: 'idle' };
    }
    st.activeRuns.delete(sessionId);
    st.activeRoutes.delete(sessionId);

    const progStop = st.programmaticStops.get(sessionId);
    st.programmaticStops.delete(sessionId);

    const list = st.queues.get(sessionId);
    if (!list || list.length === 0) {
      st.handoffPending.delete(sessionId);
      return { kind: 'idle' };
    }

    // Downgrade any surviving unconsumed backend entries to local since the backend turn has ended.
    for (const e of list) {
      if (e.delivery === 'backend') {
        e.delivery = 'local';
        e.backendAccepted = false;
      }
    }

    // 1. Programmatic external-CLI interrupt stop (or `done` before stop landed): pop ONLY the designated interrupt entry!
    if (
      progStop &&
      progStop.runToken === runToken &&
      (endKind === 'stopped' || endKind === 'done')
    ) {
      const interruptIdx = list.findIndex((e) => !e.cancelling && e.id === progStop.steerId);
      if (interruptIdx !== -1) {
        const [picked] = list.splice(interruptIdx, 1);
        picked.interrupt = false;
        if (list.length === 0) st.queues.delete(sessionId);
        st.handoffPending.delete(sessionId);
        return { kind: 'auto_send', next: picked };
      }
    }

    // 2. Normal turn completion (`done`): strictly pop FIFO head or hold `handoffPending` if head is `pending_ipc` (H-04).
    if (endKind === 'done') {
      const head = this.tryPopHandoffHead(st, sessionId);
      if (head) return { kind: 'auto_send', next: head };
      return st.handoffPending.has(sessionId) ? { kind: 'wait_head_ipc' } : { kind: 'idle' };
    }

    // 3. Manual `stopped` or `failed`: clear `interrupt` flags and restore unconsumed entries safely without image loss.
    st.handoffPending.delete(sessionId);
    const restoredPrompts: string[] = [];
    const restoredImages: Attachment[] = [];
    let currentImageBudget = Math.max(0, MAX_ATTACHMENTS_PER_TURN - existingDraftImagesCount);

    let i = 0;
    while (i < list.length) {
      const entry = list[i];
      entry.interrupt = false;
      if (entry.cancelling) {
        i++;
        continue;
      }
      if (entry.delivery === 'pending_ipc') {
        // Mark as local so when its in-flight IPC returns `accepted: false`, it doesn't auto-dispatch after stop/fail!
        entry.delivery = 'local';
      }
      const neededImages = entry.images.length;
      const canFitImages =
        neededImages === 0 ||
        neededImages <= currentImageBudget ||
        (existingDraftImagesCount === 0 && restoredImages.length === 0 && neededImages <= MAX_ATTACHMENTS_PER_TURN);
      if (!canFitImages) {
        i++;
        continue;
      }
      list.splice(i, 1);
      if (entry.prompt) restoredPrompts.push(entry.prompt);
      restoredImages.push(...entry.images);
      currentImageBudget = Math.max(0, currentImageBudget - neededImages);
    }

    if (list.length === 0) st.queues.delete(sessionId);
    if (restoredPrompts.length === 0 && restoredImages.length === 0) {
      return { kind: 'idle' };
    }
    return {
      kind: 'restore_draft',
      text: restoredPrompts.join('\n'),
      images: restoredImages,
    };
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
}
