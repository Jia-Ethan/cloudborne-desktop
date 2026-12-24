import { describe, expect, it } from 'vitest';
import type { Attachment } from './agent';
import { SteerQueueController, type SteerRoutingSnapshot } from './steerQueue';

const ROUTE_A: SteerRoutingSnapshot = {
  harness: 'codex',
  model: 'gpt-6.3-astra',
  effort: 'high',
  workdir: '/repo/a',
  clarify: true,
  slot: 'primary',
};

const img = (n: number): Attachment => ({ name: `img-${n}.png`, data: `data:image/png;base64,AA${n}` });

describe('SteerQueueController adversarial regression suite (Round 1 & Round 2)', () => {
  it('H1 & H-02: external CLI programmatic interrupt auto-sends on stopped, whereas manual stop on builtin restores unconsumed interrupt to draft', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run = ctl.startRun('global:1', 's1', ROUTE_A)!;

    ctl.enqueuePending('global:1', 's1', {
      id: 'qA',
      prompt: 'Queued A',
      images: [],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    expect(ctl.resolveSteerIpc('global:1', 's1', 'qA', false)).toEqual({ kind: 'local_queued' });

    ctl.enqueuePending('global:1', 's1', {
      id: 'qNow',
      prompt: 'Immediate C',
      images: [],
      createdAt: 2,
      interrupt: true,
      routing: ROUTE_A,
    });
    expect(ctl.resolveSteerIpc('global:1', 's1', 'qNow', false)).toEqual({ kind: 'stop_for_interrupt' });

    // Programmatic stop on external CLI dispatches `qNow` and keeps `qA`
    const settled = ctl.settleTurn('global:1', 's1', run, 'stopped', 0);
    expect(settled).toMatchObject({ kind: 'auto_send', next: { id: 'qNow', prompt: 'Immediate C' } });
    expect(ctl.visibleQueue('s1').map((x) => x.id)).toEqual(['qA']);

    // H-02: builtin accepts an `interrupt: true` steer, then user hits manual Esc BEFORE SteerConsumed -> must restore to draft, NOT auto-send!
    const builtinRoute = { ...ROUTE_A, harness: 'builtin' };
    const runBuiltin = ctl.startRun('global:1', 's-builtin', builtinRoute)!;
    ctl.enqueuePending('global:1', 's-builtin', {
      id: 'bi-now',
      prompt: 'Steer builtin',
      images: [],
      createdAt: 3,
      interrupt: true,
      routing: builtinRoute,
    });
    expect(ctl.resolveSteerIpc('global:1', 's-builtin', 'bi-now', true)).toEqual({
      kind: 'backend_queued',
      needsBackendCancel: false,
    });
    ctl.markManualStop('global:1', 's-builtin');
    expect(ctl.settleTurn('global:1', 's-builtin', runBuiltin, 'stopped', 0)).toEqual({
      kind: 'restore_draft',
      text: 'Steer builtin',
      images: [],
    });
  });

  it('H-01: recalling a pending_ipc entry before agent_steer resolves waits for IPC and recovers the item when accepted=false', async () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    ctl.startRun('global:1', 's1', ROUTE_A);

    ctl.enqueuePending('global:1', 's1', {
      id: 'p1',
      prompt: 'In-flight recall',
      images: [img(1)],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });

    // Recall pressed BEFORE `agent_steer` IPC returns!
    const cancelStart = ctl.beginCancel('global:1', 's1');
    expect(cancelStart.kind).toBe('await_pending_ipc');
    if (cancelStart.kind !== 'await_pending_ipc') throw new Error('expected await_pending_ipc');

    // Now external CLI `agent_steer` IPC returns `accepted: false`
    expect(ctl.resolveSteerIpc('global:1', 's1', 'p1', false)).toEqual({
      kind: 'cancelled_before_backend',
    });

    const recovered = await cancelStart.promise;
    expect(recovered).toMatchObject({ id: 'p1', prompt: 'In-flight recall', images: [img(1)] });
    expect(ctl.visibleQueue('s1')).toEqual([]);
  });

  it('H-03: editing a remaining 2-image queued item when draft already holds 3 images refuses recall instead of slicing image #3', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run = ctl.startRun('global:1', 's2', ROUTE_A)!;

    ctl.enqueuePending('global:1', 's2', {
      id: 's2-1',
      prompt: 'Stop 1',
      images: [img(1), img(2), img(3)],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's2', 's2-1', false);

    ctl.enqueuePending('global:1', 's2', {
      id: 's2-2',
      prompt: 'Stop 2',
      images: [img(4), img(5)],
      createdAt: 2,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's2', 's2-2', false);

    // Stop restores first 3 images to draft, keeping 2-image item in queue
    const stopped = ctl.settleTurn('global:1', 's2', run, 'stopped', 0);
    expect(stopped).toMatchObject({ kind: 'restore_draft', images: [img(1), img(2), img(3)] });
    expect(ctl.visibleQueue('s2')).toHaveLength(1);

    // User clicks Edit on `s2-2` while draft still holds 3 images (`maxImages = 4 - 3 = 1`) -> refused without removing!
    const blocked = ctl.beginCancel('global:1', 's2', 's2-2', { maxImages: 1 });
    expect(blocked.kind).toBe('capacity_exceeded');
    expect(ctl.visibleQueue('s2')).toHaveLength(1);

    // Once user clears 1 image from draft (`maxImages = 2`), recall succeeds cleanly!
    const allowed = ctl.beginCancel('global:1', 's2', 's2-2', { maxImages: 2 });
    expect(allowed).toMatchObject({ kind: 'removed_local', entry: { id: 's2-2' } });
    expect(ctl.visibleQueue('s2')).toEqual([]);
  });

  it('H-04: done arriving while A and B are both pending_ipc holds send lock and dispatches A before B even if B resolves first', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run1 = ctl.startRun('global:1', 's1', ROUTE_A)!;

    ctl.enqueuePending('global:1', 's1', {
      id: 'A',
      prompt: 'First',
      images: [],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.enqueuePending('global:1', 's1', {
      id: 'B',
      prompt: 'Second',
      images: [],
      createdAt: 2,
      interrupt: false,
      routing: ROUTE_A,
    });

    // Turn 1 finishes while both A and B are still `pending_ipc`
    expect(ctl.settleTurn('global:1', 's1', run1, 'done', 0)).toEqual({ kind: 'wait_head_ipc' });
    // Session MUST still report isRunning === true (holding handoff lock so manual sends queue behind B!)
    expect(ctl.isRunning('s1', 'global:1')).toBe(true);

    // B's IPC resolves FIRST -> must NOT leapfrog A!
    expect(ctl.resolveSteerIpc('global:1', 's1', 'B', false)).toEqual({ kind: 'local_queued' });
    expect(ctl.isRunning('s1', 'global:1')).toBe(true);

    // Now A's IPC resolves -> A dispatches FIRST, while B remains queued for after A finishes!
    const dispatchA = ctl.resolveSteerIpc('global:1', 's1', 'A', false);
    expect(dispatchA).toMatchObject({ kind: 'dispatch_now', entry: { id: 'A', prompt: 'First' } });
    expect(ctl.visibleQueue('s1').map((x) => x.id)).toEqual(['B']);
  });

  it('H5 & M-01: switching A -> B -> A preserves live activeRuns for A when still running, settles cleanly if stopped in background, and ignores stale runTokens', () => {
    const ctl = new SteerQueueController();
    ctl.setActiveScope('global:1');
    const runStillLive = ctl.startRun('global:1', 's-live', ROUTE_A)!;
    const runStoppedInBg = ctl.startRun('global:1', 's-bg', ROUTE_A)!;

    // Switch foreground to Account 2: Account 2 sees neither session running
    ctl.setActiveScope('global:2');
    expect(ctl.isRunning('s-live')).toBe(false);
    expect(ctl.isRunning('s-bg')).toBe(false);

    // `s-bg` finishes while Account 2 is in foreground
    ctl.settleTurn('global:1', 's-bg', runStoppedInBg, 'done', 0);

    // Switch back to Account 1: `s-live` is STILL recognized as running, `s-bg` is settled!
    ctl.setActiveScope('global:1');
    expect(ctl.isRunning('s-live')).toBe(true);
    expect(ctl.isRunning('s-bg')).toBe(false);

    // Stale runToken cannot disturb a newly started turn's queue
    ctl.enqueuePending('global:1', 's-live', {
      id: 'q-live',
      prompt: 'Keep me',
      images: [],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's-live', 'q-live', false);
    expect(ctl.settleTurn('global:1', 's-live', 99999, 'failed', 0)).toEqual({ kind: 'idle' });
    expect(ctl.visibleQueue('s-live').map((x) => x.id)).toEqual(['q-live']);
    expect(ctl.isRunning('s-live')).toBe(true);

    // Matching runToken settles cleanly
    expect(ctl.settleTurn('global:1', 's-live', runStillLive, 'done', 0)).toMatchObject({
      kind: 'auto_send',
      next: { id: 'q-live' },
    });
  });

  it('M2: steer_consumed arriving before agent_steer IPC resolves tombstones the ID and never re-adds it', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    ctl.startRun('global:1', 's1', ROUTE_A);

    ctl.enqueuePending('global:1', 's1', {
      id: 'fast-1',
      prompt: 'Fast interrupt',
      images: [],
      createdAt: 1,
      interrupt: true,
      routing: { ...ROUTE_A, harness: 'builtin' },
    });

    expect(ctl.markConsumed('global:1', 's1', ['fast-1'])).toBe(true);
    expect(ctl.visibleQueue('s1')).toEqual([]);
    expect(ctl.resolveSteerIpc('global:1', 's1', 'fast-1', true)).toEqual({ kind: 'already_handled' });
    expect(ctl.visibleQueue('s1')).toEqual([]);
  });
});
