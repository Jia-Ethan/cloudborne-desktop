import { describe, expect, it } from 'vitest';
import { applyEvent, type AgentItem, type Session, type Turn } from './agent';
import { normalizeRelPath, parentRelDir } from './components/InspectorDrawer';
import { mergeRefreshedSession, resolveTurnRouting } from './useAgent';

const turn = (items: AgentItem[] = []): Turn => ({ prompt: 'p', images: [], items, status: 'running' });

describe('applyEvent', () => {
  it('streams deltas into an item, creating it when the delta arrives first', () => {
    let t = turn();
    t = applyEvent(t, { type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: '**Checking**' });
    t = applyEvent(t, { type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: ' the config' });
    expect(t.items).toEqual([{ id: 'r1', type: 'reasoning', status: 'in_progress', text: '**Checking** the config' }]);

    // The completed item replaces the streamed one.
    t = applyEvent(t, { type: 'item', item: { id: 'r1', type: 'reasoning', text: '**Checking** the config.', status: 'completed', duration_ms: 2100 } });
    expect(t.items).toEqual([{ id: 'r1', type: 'reasoning', text: '**Checking** the config.', status: 'completed', duration_ms: 2100 }]);
  });

  it('appends command output to the matching command only', () => {
    const cmd: AgentItem = { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: 'a\n', exit_code: null, status: 'in_progress' };
    const msg: AgentItem = { id: 'm1', type: 'agent_message', text: 'hi' };
    const t = applyEvent(turn([cmd, msg]), { type: 'delta', id: 'c1', item_type: 'command_execution', field: 'aggregated_output', text: 'b\n' });
    expect(t.items[0]).toMatchObject({ aggregated_output: 'a\nb\n' });
    expect(t.items[1]).toBe(msg);
  });

  it('updates a question in place when it is answered', () => {
    const ask: AgentItem = { id: 'q', type: 'question', request: '3', questions: [{ id: 'dir', header: 'Project', question: 'Which?' }], status: 'pending' };
    const t = applyEvent(turn([ask]), { type: 'item', item: { ...ask, status: 'answered', answers: { dir: ['A'] } } });
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ status: 'answered', answers: { dir: ['A'] } });
  });

  it('ignores session metadata events at the turn item layer', () => {
    const initial = turn([{ id: 'm1', type: 'agent_message', text: 'working' }]);
    const next = applyEvent(initial, {
      type: 'session',
      workdir: '/tmp/wt',
      base_workdir: '/tmp/repo',
      worktree_branch: 'cb/task-1',
      harness: 'codex',
      model: 'gpt-6.3-astra',
    });
    expect(next).toBe(initial);
  });
});

describe('session routing & refresh guards', () => {
  it('preserves legacy Codex harness and null workdir when continuing a v1 session', () => {
    const legacySession = { harness: 'codex', workdir: null };
    expect(
      resolveTurnRouting({
        existingSession: legacySession,
        defaultHarness: 'builtin',
        defaultWorkdir: '/Users/dev/other-project',
      }),
    ).toEqual({
      effectiveHarness: 'codex',
      effectiveWorkdir: null,
    });
  });

  it('keeps local pre-turn failed turn when disk reload has fewer turns', () => {
    const failedTurn: Turn = {
      prompt: 'test',
      images: [],
      items: [],
      status: 'failed',
      failure: { kind: 'other', message: 'Model discovery failed' },
    };
    const local: Session = {
      id: 's1',
      title: 'Existing',
      updated_at: 20,
      turns: [{ prompt: 'ok', images: [], items: [], status: 'done' }, failedTurn],
      harness: 'codex',
    };
    const staleDisk: Session = {
      id: 's1',
      title: 'Existing',
      updated_at: 10,
      turns: [{ prompt: 'ok', images: [], items: [], status: 'done' }],
      harness: 'codex',
    };
    const merged = mergeRefreshedSession(local, staleDisk);
    expect(merged.turns).toHaveLength(2);
    expect(merged.turns[1]).toEqual(failedTurn);
  });

  it('normalizes Windows backslash relative paths in Inspector file tree helpers', () => {
    expect(normalizeRelPath('src\\components\\App.tsx')).toBe('src/components/App.tsx');
    expect(parentRelDir('src\\components\\nested')).toBe('src/components');
    expect(parentRelDir('src')).toBe('');
    expect(parentRelDir('')).toBeNull();
  });
});
