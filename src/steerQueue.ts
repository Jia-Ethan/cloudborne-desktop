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
}

export type ResolveSteerOutcome =
  | { kind: 'already_handled' }
  | { kind: 'backend_queued'; needsBackendCancel: boolean }
  | { kind: 'local_queued' }
  | { kind: 'stop_for_interrupt' }
  | { kind: 'dispatch_now'; entry: SteerQueueEntry };

export type BeginCancelOutcome =
  | { kind: 'none' }
  | { kind: 'removed_local'; entry: SteerQueueEntry }
  | { kind: 'await_backend'; entry: SteerQueueEntry };

export type SettleTurnOutcome =
  | { kind: 'idle' }
  | { kind: 'auto_send'; next: SteerQueueEntry }
  | { kind: 'restore_draft'; text: string; images: Attachment[] };

/**
 * Synchronous, scope-isolated state machine for active turns and mid-run steering queues.
 * Mutates synchronously before any `await` so React render timing can never cause
 * double-execution on recall, dropped messages on `done`, or cross-account leaks.
 */
export class SteerQueueController {
  private scope: string | number | null = null;
  private runSeq = 0;
  private activeRuns = new Map<string, number>();
  private queues = new Map<string, SteerQueueEntry[]>();
  private consumed = new Map<string, Set<string>>();

  resetScope(nextScope: string | number | null): void {
    this.scope = nextScope;
    this.activeRuns.clear();
    this.queues.clear();
    this.consumed.clear();
  }

  getScope(): string | number | null {
    return this.scope;
  }

  startRun(scope: string | number | null, sessionId: string): number | null {
    if (scope !== this.scope) return null;
    if (this.activeRuns.has(sessionId)) return null;
    const token = ++this.runSeq;
    this.activeRuns.set(sessionId, token);
    return token;
  }

  abortRun(scope: string | number | null, sessionId: string, token?: number): void {
    if (scope !== this.scope) return;
    if (token !== undefined && this.activeRuns.get(sessionId) !== token) return;
    this.activeRuns.delete(sessionId);
  }

  isRunning(sessionId: string | null | undefined, scope?: string | number | null): boolean {
    if (!sessionId) return false;
    if (scope !== undefined && scope !== this.scope) return false;
    return this.activeRuns.has(sessionId);
  }

  deleteSession(scope: string | number | null, sessionId: string): void {
    if (scope !== this.scope) return;
    this.activeRuns.delete(sessionId);
    this.queues.delete(sessionId);
    this.consumed.delete(sessionId);
  }

  /** Visible non-cancelling queued items for UI rendering. */
  visibleQueue(sessionId: string): QueuedSteerItem[] {
    const list = this.queues.get(sessionId);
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

  snapshotAllVisible(): Record<string, QueuedSteerItem[]> {
    const out: Record<string, QueuedSteerItem[]> = {};
    for (const sessionId of this.queues.keys()) {
      const visible = this.visibleQueue(sessionId);
      if (visible.length > 0) out[sessionId] = visible;
    }
    return out;
  }

  private consumedSet(sessionId: string): Set<string> {
    let set = this.consumed.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.consumed.set(sessionId, set);
    }
    return set;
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
    if (scope !== this.scope) return false;
    if (this.consumedSet(sessionId).has(item.id)) return false;
    const list = this.queues.get(sessionId) ?? [];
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
    this.queues.set(sessionId, list);
    return true;
  }

  /** Re-inserts a popped follow-up entry at the front if `dispatchSend` could not start. */
  requeueFront(scope: string | number | null, sessionId: string, entry: SteerQueueEntry): void {
    if (scope !== this.scope) return;
    if (this.consumedSet(sessionId).has(entry.id)) return;
    const list = this.queues.get(sessionId) ?? [];
    list.unshift({
      ...entry,
      delivery: 'local',
      backendAccepted: false,
      cancelling: false,
      interrupt: false,
    });
    this.queues.set(sessionId, list);
  }

  /** Marks steer IDs as authoritatively consumed by the backend turn (tombstoned against late IPC returns). */
  markConsumed(scope: string | number | null, sessionId: string, ids: readonly string[]): boolean {
    if (scope !== this.scope || ids.length === 0) return false;
    const set = this.consumedSet(sessionId);
    for (const id of ids) set.add(id);
    const list = this.queues.get(sessionId);
    if (!list) return false;
    const next = list.filter((e) => !set.has(e.id));
    if (next.length === list.length) return false;
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    return true;
  }

  /** Reconciles the result of `agent_steer` IPC with current run, cancellation, and consumption state. */
  resolveSteerIpc(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    accepted: boolean,
  ): ResolveSteerOutcome {
    if (scope !== this.scope) return { kind: 'already_handled' };
    if (this.consumedSet(sessionId).has(steerId)) {
      this.removeById(sessionId, steerId);
      return { kind: 'already_handled' };
    }
    const list = this.queues.get(sessionId);
    const entry = list?.find((e) => e.id === steerId);
    if (!entry) return { kind: 'already_handled' };

    if (accepted) {
      entry.delivery = 'backend';
      entry.backendAccepted = true;
      return { kind: 'backend_queued', needsBackendCancel: Boolean(entry.cancelling) };
    }

    // Not accepted by backend (external CLI harness or turn already finished).
    if (entry.cancelling) {
      this.removeById(sessionId, steerId);
      return { kind: 'already_handled' };
    }

    entry.delivery = 'local';
    entry.backendAccepted = false;

    if (!this.activeRuns.has(sessionId)) {
      this.removeById(sessionId, steerId);
      return { kind: 'dispatch_now', entry };
    }

    if (entry.interrupt) {
      return { kind: 'stop_for_interrupt' };
    }
    return { kind: 'local_queued' };
  }

  /** Begins cancelling a specific or most-recent queued entry synchronously. */
  beginCancel(
    scope: string | number | null,
    sessionId: string,
    steerId?: string,
  ): BeginCancelOutcome {
    if (scope !== this.scope) return { kind: 'none' };
    const list = this.queues.get(sessionId);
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

    if (entry.delivery === 'local') {
      list.splice(idx, 1);
      if (list.length === 0) this.queues.delete(sessionId);
      return { kind: 'removed_local', entry };
    }

    entry.cancelling = true;
    return { kind: 'await_backend', entry };
  }

  /** Finalizes an async `agent_cancel_steer` call. */
  completeBackendCancel(
    scope: string | number | null,
    sessionId: string,
    steerId: string,
    removedByBackend: boolean,
  ): SteerQueueEntry | null {
    if (scope !== this.scope) return null;
    if (!removedByBackend) {
      this.consumedSet(sessionId).add(steerId);
    }
    const entry = this.removeById(sessionId, steerId);
    if (!entry) return null;
    return removedByBackend ? entry : null;
  }

  /**
   * Settles a finished turn (`done` | `stopped` | `failed`) atomically:
   * - Releases `activeRuns` for `runToken`
   * - Pops at most 1 interrupt entry (preserving any other queued items!) or 1 next entry on `done`
   * - On manual `stopped` or `failed`, restores unconsumed entries (including unconsumed backend-accepted steers!)
   *   into the composer draft up to `MAX_ATTACHMENTS_PER_TURN`, keeping any extra image-bearing entries queued
   *   so zero text or attachments are ever silently truncated or lost.
   */
  settleTurn(
    scope: string | number | null,
    sessionId: string,
    runToken: number,
    endKind: 'done' | 'stopped' | 'failed',
    existingDraftImagesCount: number,
  ): SettleTurnOutcome {
    if (scope !== this.scope) return { kind: 'idle' };
    if (this.activeRuns.get(sessionId) === runToken) {
      this.activeRuns.delete(sessionId);
    }

    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { kind: 'idle' };

    // Downgrade any surviving unconsumed backend entries to local since the backend turn has ended.
    for (const e of list) {
      if (!e.cancelling && e.delivery === 'backend') {
        e.delivery = 'local';
        e.backendAccepted = false;
      }
    }

    // 1. If an interrupt entry is waiting (e.g. external CLI stopped specifically to steer now), pop ONLY that entry.
    const interruptIdx = list.findIndex((e) => !e.cancelling && e.interrupt);
    if (interruptIdx !== -1) {
      const [picked] = list.splice(interruptIdx, 1);
      picked.interrupt = false;
      if (list.length === 0) this.queues.delete(sessionId);
      return { kind: 'auto_send', next: picked };
    }

    // 2. Normal turn completion: strictly preserve FIFO order (if head is still pending_ipc, its IPC resolution will dispatch it).
    if (endKind === 'done') {
      const headIdx = list.findIndex((e) => !e.cancelling);
      if (headIdx !== -1 && list[headIdx].delivery !== 'pending_ipc') {
        const [picked] = list.splice(headIdx, 1);
        if (list.length === 0) this.queues.delete(sessionId);
        return { kind: 'auto_send', next: picked };
      }
      return { kind: 'idle' };
    }

    // 3. Manual `stopped` or `failed`: restore unconsumed entries to draft without exceeding MAX_ATTACHMENTS_PER_TURN.
    const restoredPrompts: string[] = [];
    const restoredImages: Attachment[] = [];
    let currentImageBudget = Math.max(0, MAX_ATTACHMENTS_PER_TURN - existingDraftImagesCount);

    let i = 0;
    while (i < list.length) {
      const entry = list[i];
      if (entry.cancelling) {
        i++;
        continue;
      }
      const neededImages = entry.images.length;
      const canFitImages =
        neededImages === 0 ||
        neededImages <= currentImageBudget ||
        (existingDraftImagesCount === 0 && restoredImages.length === 0 && neededImages <= MAX_ATTACHMENTS_PER_TURN);
      if (!canFitImages) {
        // Leave remaining image-heavy entries safely in the visible queue rather than truncating attachments!
        i++;
        continue;
      }
      list.splice(i, 1);
      if (entry.prompt) restoredPrompts.push(entry.prompt);
      restoredImages.push(...entry.images);
      currentImageBudget = Math.max(0, currentImageBudget - neededImages);
    }

    if (list.length === 0) this.queues.delete(sessionId);
    if (restoredPrompts.length === 0 && restoredImages.length === 0) {
      return { kind: 'idle' };
    }
    return {
      kind: 'restore_draft',
      text: restoredPrompts.join('\n'),
      images: restoredImages,
    };
  }

  private removeById(sessionId: string, steerId: string): SteerQueueEntry | null {
    const list = this.queues.get(sessionId);
    if (!list) return null;
    const idx = list.findIndex((e) => e.id === steerId);
    if (idx === -1) return null;
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) this.queues.delete(sessionId);
    return removed;
  }
}
