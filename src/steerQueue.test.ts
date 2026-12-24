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

describe('SteerQueueController adversarial regression suite', () => {
  it('H1: immediate interrupt on external CLI pops only the interrupt item and preserves earlier queued items', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run = ctl.startRun('global:1', 's1')!;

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

    // When the external CLI stops, `qNow` auto-sends immediately AND `qA` remains queued for the next turn!
    const settled = ctl.settleTurn('global:1', 's1', run, 'stopped', 0);
    expect(settled).toMatchObject({ kind: 'auto_send', next: { id: 'qNow', prompt: 'Immediate C' } });
    expect(ctl.visibleQueue('s1').map((x) => x.id)).toEqual(['qA']);
  });

  it('H2: synchronous recall before done prevents double-execution, and late IPC after done dispatches immediately', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run1 = ctl.startRun('global:1', 's1')!;

    // Race order 1: local recall happens right before `done` arrives (before React commit)
    ctl.enqueuePending('global:1', 's1', {
      id: 'q1',
      prompt: 'Recall me',
      images: [],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's1', 'q1', false);

    const recalled = ctl.beginCancel('global:1', 's1');
    expect(recalled).toMatchObject({ kind: 'removed_local', entry: { id: 'q1', prompt: 'Recall me' } });
    expect(ctl.settleTurn('global:1', 's1', run1, 'done', 0)).toEqual({ kind: 'idle' });

    // Race order 2: `done` arrives while `agent_steer` IPC is still in flight
    const run2 = ctl.startRun('global:1', 's1')!;
    ctl.enqueuePending('global:1', 's1', {
      id: 'q2',
      prompt: 'In-flight when done',
      images: [],
      createdAt: 2,
      interrupt: false,
      routing: ROUTE_A,
    });
    expect(ctl.settleTurn('global:1', 's1', run2, 'done', 0)).toEqual({ kind: 'idle' });
    const lateIpc = ctl.resolveSteerIpc('global:1', 's1', 'q2', false);
    expect(lateIpc).toMatchObject({ kind: 'dispatch_now', entry: { id: 'q2', prompt: 'In-flight when done' } });
    expect(ctl.visibleQueue('s1')).toEqual([]);
  });

  it('H3: queued entry freezes original session harness, model, effort, and workdir across session switches', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run = ctl.startRun('global:1', 'session-a')!;

    ctl.enqueuePending('global:1', 'session-a', {
      id: 'qa',
      prompt: 'Continue A',
      images: [],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 'session-a', 'qa', false);

    const settled = ctl.settleTurn('global:1', 'session-a', run, 'done', 0);
    expect(settled).toMatchObject({
      kind: 'auto_send',
      next: {
        routing: {
          harness: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          workdir: '/repo/a',
        },
      },
    });
  });

  it('H4: unconsumed backend-accepted steer is restored to draft on manual Esc stop or upstream failure', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run = ctl.startRun('global:1', 's1')!;

    ctl.enqueuePending('global:1', 's1', {
      id: 'qb',
      prompt: 'Add dark mode support',
      images: [img(1)],
      createdAt: 1,
      interrupt: false,
      routing: { ...ROUTE_A, harness: 'builtin' },
    });
    expect(ctl.resolveSteerIpc('global:1', 's1', 'qb', true)).toEqual({
      kind: 'backend_queued',
      needsBackendCancel: false,
    });

    // Upstream fails BEFORE SteerConsumed arrives -> must restore to draft, never vanish!
    const settled = ctl.settleTurn('global:1', 's1', run, 'failed', 0);
    expect(settled).toEqual({
      kind: 'restore_draft',
      text: 'Add dark mode support',
      images: [img(1)],
    });
    expect(ctl.visibleQueue('s1')).toEqual([]);
  });

  it('H5: switching account/station scope clears running flags and rejects late events from previous scope', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const runA = ctl.startRun('global:1', 's-shared')!;
    expect(ctl.isRunning('s-shared')).toBe(true);

    // Switch to Account 2 -> Account 1's active run is cleared cleanly
    ctl.resetScope('global:2');
    expect(ctl.isRunning('s-shared')).toBe(false);
    expect(ctl.settleTurn('global:1', 's-shared', runA, 'stopped', 0)).toEqual({ kind: 'idle' });

    // Switching back to Account 1 has no stuck running state
    ctl.resetScope('global:1');
    expect(ctl.isRunning('s-shared')).toBe(false);
    expect(ctl.startRun('global:1', 's-shared')).not.toBeNull();
  });

  it('M2: steer_consumed arriving before agent_steer IPC resolves tombstones the ID and never re-adds it', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    ctl.startRun('global:1', 's1');

    ctl.enqueuePending('global:1', 's1', {
      id: 'fast-1',
      prompt: 'Fast interrupt',
      images: [],
      createdAt: 1,
      interrupt: true,
      routing: { ...ROUTE_A, harness: 'builtin' },
    });

    // Event channel delivers SteerConsumed BEFORE invoke('agent_steer') promise settles
    expect(ctl.markConsumed('global:1', 's1', ['fast-1'])).toBe(true);
    expect(ctl.visibleQueue('s1')).toEqual([]);

    // Now IPC resolves `accepted: true` -> must recognize tombstone and keep queue empty!
    expect(ctl.resolveSteerIpc('global:1', 's1', 'fast-1', true)).toEqual({ kind: 'already_handled' });
    expect(ctl.visibleQueue('s1')).toEqual([]);
  });

  it('M3 & M4: multi-message queues with 3 + 2 images dispatch sequentially 1-by-1 and never truncate the 5th image even on stop', () => {
    const ctl = new SteerQueueController();
    ctl.resetScope('global:1');
    const run1 = ctl.startRun('global:1', 's1')!;

    ctl.enqueuePending('global:1', 's1', {
      id: 'm1',
      prompt: 'Batch 1',
      images: [img(1), img(2), img(3)],
      createdAt: 1,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's1', 'm1', false);

    ctl.enqueuePending('global:1', 's1', {
      id: 'm2',
      prompt: 'Batch 2',
      images: [img(4), img(5)],
      createdAt: 2,
      interrupt: false,
      routing: ROUTE_A,
    });
    ctl.resolveSteerIpc('global:1', 's1', 'm2', false);

    // On `done`, only `m1` (3 images) pops; `m2` (2 images) remains queued for turn 3
    const first = ctl.settleTurn('global:1', 's1', run1, 'done', 0);
    expect(first).toMatchObject({ kind: 'auto_send', next: { id: 'm1' } });
    if (first.kind === 'auto_send') {
      expect(first.next.images).toHaveLength(3);
    }
    expect(ctl.visibleQueue('s1').map((x) => x.id)).toEqual(['m2']);

    // And if a stop happens when 3 + 2 images are queued, first 3 restore to draft and the 2-image item stays queued (0 lost!)
    const run2 = ctl.startRun('global:1', 's2')!;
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

    const stopped = ctl.settleTurn('global:1', 's2', run2, 'stopped', 0);
    expect(stopped).toEqual({
      kind: 'restore_draft',
      text: 'Stop 1',
      images: [img(1), img(2), img(3)],
    });
    expect(ctl.visibleQueue('s2')).toHaveLength(1);
    expect(ctl.visibleQueue('s2')[0].images).toEqual([img(4), img(5)]);
  });
});
