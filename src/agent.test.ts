import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentApi,
  applyEvent,
  isScratchPath,
  isScratchWorkdir,
  isTurnAwaitingInput,
  toBlocks,
  type AgentItem,
  type AgentModels,
  type Session,
  type Turn,
} from './agent';
import { formatElapsed, formatStreamedVolume, resolveEffectivePhase } from './components/AgentStatusLine';
import { normalizeQuestionOptions } from './components/Conversation';
import { normalizeRelPath, parentRelDir } from './components/InspectorDrawer';
import { applyMentionChoice, findMentionAtCaret, formatMentionToken } from './mention';
import { loadRecentWorkdirs, loadScopedWorkdir, mergeRefreshedSession, pickPreferredDefaultModel, resolveTurnRouting, saveScopedWorkdir, useAgent } from './useAgent';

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

  it('tracks transient activity phase, pre-stream tool targets, and clears on completion', () => {
    let t = turn();
    t = applyEvent(t, {
      type: 'activity',
      phase: 'editing',
      tool: 'edit_file',
      target: 'src/components/ModelMenu.tsx',
      streamed_chars: 480,
    });
    expect(resolveEffectivePhase(t)).toEqual({
      phase: 'editing',
      tool: 'edit_file',
      target: 'src/components/ModelMenu.tsx',
      streamedChars: 480,
    });

    t = applyEvent(t, {
      type: 'item',
      item: {
        id: 's1',
        type: 'steer_message',
        text: '顺便把暗色模式检查一下',
        interrupt: false,
      },
    });
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ type: 'steer_message', text: '顺便把暗色模式检查一下' });

    t = applyEvent(t, { type: 'done' });
    expect(t.status).toBe('done');
    expect(t.activity).toBeUndefined();
  });

  it('detects awaiting user input accurately and formats status telemetry cleanly', () => {
    const ask: AgentItem = {
      id: 'q1',
      type: 'question',
      request: 'r1',
      questions: [{ id: 'a', header: '确认', question: '选择方案？' }],
      status: 'pending',
    };
    const waitingTurn = turn([ask]);
    expect(isTurnAwaitingInput(waitingTurn)).toBe(true);
    expect(resolveEffectivePhase(waitingTurn).phase).toBe('asking');

    const answeredTurn = applyEvent(waitingTurn, {
      type: 'item',
      item: { ...ask, status: 'answered', answers: { a: ['方案 A'] } },
    });
    expect(isTurnAwaitingInput(answeredTurn)).toBe(false);

    expect(formatElapsed(9)).toBe('9s');
    expect(formatElapsed(74)).toBe('1m 14s');
    expect(formatStreamedVolume(10)).toBeNull();
    expect(formatStreamedVolume(360)).toBe('↓ 100');
    expect(formatStreamedVolume(5040)).toBe('↓ 1.4k');
  });

  it('L1: does not double-count Delta text once authoritative backend Activity telemetry arrives', () => {
    let t = turn();
    const chunk = 'a'.repeat(80);
    t = applyEvent(t, { type: 'activity', phase: 'responding', streamed_chars: 80 });
    t = applyEvent(t, { type: 'delta', id: 'm1', item_type: 'agent_message', field: 'text', text: chunk });
    expect(t.activity?.streamed_chars).toBe(80);

    // Without authoritative Activity (e.g. external appserver), Delta counts Unicode codepoints directly
    let ext = turn();
    ext = applyEvent(ext, { type: 'delta', id: 'm1', item_type: 'agent_message', field: 'text', text: '你好🚀' });
    expect(ext.activity?.streamed_chars).toBe(3);
  });

  it('M1: preserves legacy non-curated session model when still present in all_models', () => {
    const catalog = {
      models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
      all_models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra'],
      default: 'gpt-6.3-astra',
    };
    expect(pickPreferredDefaultModel(catalog, 'gpt-6.2-astra')).toBe('gpt-6.2-astra');
    expect(pickPreferredDefaultModel(catalog, 'retired-model')).toBe('gpt-6.3-astra');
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

  it('H-05: preserves live in-memory question items during newer active turn and never duplicates turns after local_only failure', () => {
    const liveAsk: AgentItem = {
      id: 'q-live',
      type: 'question',
      request: 'req-live',
      questions: [{ id: 'pick', header: '确认', question: '继续吗？' }],
      status: 'pending',
    };
    const localWithLiveTurn: Session = {
      id: 's1',
      title: 'Live',
      updated_at: 30,
      turns: [
        { prompt: 't1', images: [], items: [], status: 'done' },
        { prompt: 't2', images: [], items: [liveAsk], status: 'running' },
      ],
    };
    const diskWithEmptyRunningTurn: Session = {
      id: 's1',
      title: 'Live',
      updated_at: 29,
      worktree_branch: 'cb/wt-1',
      turns: [
        { prompt: 't1', images: [], items: [], status: 'done' },
        { prompt: 't2', images: [], items: [], status: 'running' },
      ],
    };
    const preserved = mergeRefreshedSession(localWithLiveTurn, diskWithEmptyRunningTurn, {
      preserveLiveTurns: true,
    });
    expect(preserved.worktree_branch).toBe('cb/wt-1');
    expect(preserved.turns[1].items).toEqual([liveAsk]);

    // Scenario B: local had a `local_only` pre-persistence failure followed by a succeeded retry on disk
    const localAfterRetry: Session = {
      id: 's2',
      title: 'Retry',
      updated_at: 40,
      turns: [
        { prompt: 't1', images: [], items: [], status: 'done' },
        { prompt: 't2-fail', images: [], items: [], status: 'failed', local_only: true },
        { prompt: 't3-ok', images: [], items: [], status: 'done' },
      ],
    };
    const diskAfterRetry: Session = {
      id: 's2',
      title: 'Retry',
      updated_at: 40,
      turns: [
        { prompt: 't1', images: [], items: [], status: 'done' },
        { prompt: 't3-ok', images: [], items: [], status: 'done' },
      ],
    };
    const deduped = mergeRefreshedSession(localAfterRetry, diskAfterRetry);
    expect(deduped.turns.map((t) => t.prompt)).toEqual(['t1', 't3-ok']);
  });

  it('normalizes Windows backslash relative paths in Inspector file tree helpers', () => {
    expect(normalizeRelPath('src\\components\\App.tsx')).toBe('src/components/App.tsx');
    expect(parentRelDir('src\\components\\nested')).toBe('src/components');
    expect(parentRelDir('src')).toBe('');
    expect(parentRelDir('')).toBeNull();
  });

  it('folds consecutive explore items into a single explores block before clarifying questions', () => {
    const items: AgentItem[] = [
      { id: 'e1', type: 'explore', kind: 'list', target: '.', status: 'completed' },
      { id: 'e2', type: 'explore', kind: 'grep', target: 'AuthProvider', status: 'completed' },
      { id: 'e3', type: 'explore', kind: 'read', target: 'src/App.tsx', status: 'completed' },
      {
        id: 'q1',
        type: 'question',
        request: 'req-1',
        questions: [{ id: 'flow', header: '登录方式', question: '希望点击后如何展示登录窗口？' }],
        status: 'pending',
      },
    ];
    const blocks = toBlocks(items);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ kind: 'explores' });
    if (blocks[0].kind === 'explores') {
      expect(blocks[0].items).toHaveLength(3);
    }
    expect(blocks[1]).toMatchObject({ kind: 'single', item: { id: 'q1', type: 'question' } });
  });

  it('normalizes plain-string and object question options safely without crashing on malformed entries', () => {
    expect(
      normalizeQuestionOptions([
        '极简紧凑（推荐）',
        { label: '详细图表', description: '附带趋势对比图' },
        null,
        {},
        { label: '   ' },
        42,
      ]),
    ).toEqual([
      { label: '极简紧凑（推荐）', description: '' },
      { label: '详细图表', description: '附带趋势对比图' },
    ]);
    expect(normalizeQuestionOptions(null)).toEqual([]);
  });

  it('isolates default project workdir by full <station>:<userId> account scope', () => {
    const store = new Map<string, string>();
    const prev = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      saveScopedWorkdir('cn:1', '/projects/account-a');
      expect(loadScopedWorkdir('cn:1')).toBe('/projects/account-a');
      expect(loadScopedWorkdir('cn:2')).toBeNull();
      expect(loadScopedWorkdir(null)).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prev });
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe('useAgent IPC ordering', () => {
  let root: ReturnType<typeof createRoot>;
  let agent: ReturnType<typeof useAgent>;

  // The probe renders no DOM. Only event registration and focus lookup are needed
  // to exercise the real React effects, refs and batched updates in Node.
  function Probe({ scope }: { scope: string }) {
    agent = useAgent('en', scope);
    return null;
  }

  async function mount() {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    root = createRoot({ nodeType: 11, ownerDocument: null, addEventListener() {} } as unknown as DocumentFragment);
    vi.spyOn(agentApi, 'harnesses').mockResolvedValue([]);
    vi.spyOn(agentApi, 'sessions').mockResolvedValue([]);
    const models = vi.spyOn(agentApi, 'models').mockResolvedValue({ models: ['base'], default: 'base' });
    const send = vi.spyOn(agentApi, 'send').mockImplementation(async (opts) => opts.session);
    const session = vi.spyOn(agentApi, 'session').mockRejectedValue(new Error('no disk snapshot'));
    const render = (scope: string) => act(async () => root.render(createElement(Probe, { scope })));
    await render('global:1');
    return { models, send, session, render };
  }

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('M-02: a pre-session channel failure stays local until the next turn without a disk refresh', async () => {
    const { send, session } = await mount();
    await act(async () => { await agent.send('initial', []); });
    const id = agent.currentId!;
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session' });
      emit({ type: 'done' });
    });
    session.mockClear();
    // A preparation error can reach the channel before agent_send itself returns.
    send.mockImplementationOnce(async (opts, emit) => {
      emit({ type: 'runtime', percent: 0 });
      emit({ type: 'failed', kind: 'auth', message: 'Preparation failed' });
      return opts.session;
    });
    await act(async () => { await agent.send('prepare', []); });
    expect(agent.isRunning(id)).toBe(false);
    expect(session).not.toHaveBeenCalled();
    expect(agent.current?.turns).toMatchObject([
      { prompt: 'initial', status: 'done' },
      { prompt: 'prepare', status: 'failed', local_only: true, failure: { kind: 'auth', message: 'Preparation failed' } },
    ]);
    await act(async () => { await agent.send('retry', []); });
    expect(agent.current?.turns).toMatchObject([
      { prompt: 'initial', status: 'done' },
      { prompt: 'retry', status: 'running' },
    ]);
  });

  it.each(['session', 'item'] as const)('M-02: failure after %s survives the next turn', async (signal) => {
    const { send, session } = await mount();
    await act(async () => { await agent.send('persisted', []); });
    await act(async () => {
      const emit = send.mock.calls[0][1];
      if (signal === 'session') emit({ type: 'session' });
      else emit({ type: 'item', item: { id: 'm', type: 'agent_message', text: 'started' } });
      emit({ type: 'failed', kind: 'other', message: 'failed after start' });
    });
    expect(session).toHaveBeenCalledWith(agent.currentId);
    expect(agent.current?.turns[0].local_only).toBeUndefined();
    await act(async () => { await agent.send('retry', []); });
    expect(agent.current?.turns).toMatchObject([
      { prompt: 'persisted', status: 'failed' },
      { prompt: 'retry', status: 'running' },
    ]);
  });

  it.each(['primary', 'split'] as const)('M-01: %s New Task reloads the new harness before its first reply', async (slot) => {
    const { models, send } = await mount();
    const split = slot === 'split';
    const current = () => split ? agent.splitModels : agent.models;
    const stale = deferred<AgentModels>();
    const latest = deferred<AgentModels>();
    const fresh = { models: ['codex-only'], default: 'codex-only' };
    expect(current()?.models).toEqual(['base']);
    models.mockClear().mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);

    // Cover both a queued React update and a rendered harness whose catalog is still loading.
    if (split) {
      await act(async () => {
        agent.setSplitHarness('codex');
        await agent.selectSplit(null);
      });
    } else {
      act(() => agent.setHarness('codex'));
      await act(async () => agent.select(null));
    }
    expect(models.mock.calls).toEqual([['codex'], ['codex']]);
    expect(current()).toBeNull();
    expect(split ? agent.splitModel : agent.model).toBe('');
    await act(async () => latest.resolve(fresh));
    await act(async () => stale.resolve({ models: ['stale'], default: 'stale' }));
    expect(current()).toEqual(fresh);
    expect(split ? agent.models?.models : agent.splitModels?.models).toEqual(['base']);
    await act(async () => { await agent.send('new task', [], { slot }); });
    expect(send.mock.calls[0][0]).toMatchObject({ harness: 'codex', model: 'codex-only' });
  });

  it('M-01: steer keeps the running model while the target harness catalog is loading', async () => {
    const { models, send } = await mount();
    const pending = deferred<AgentModels>();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: false });
    await act(async () => { await agent.send('start', [], { harness: 'codex', model: 'running' }); });
    models.mockReturnValueOnce(pending.promise);
    await act(async () => {
      agent.setHarness('codex');
      await agent.steer('queued', []);
    });
    await act(async () => pending.resolve({ models: ['other'], default: 'other' }));
    await act(async () => send.mock.calls[0][1]({ type: 'done' }));
    expect(send.mock.calls[1][0]).toMatchObject({ prompt: 'queued', harness: 'codex', model: 'running' });
  });

  it.each(['edit', 'last'])('H-05: %s rolls back the entire entry when images arrive before recall commits', async (mode) => {
    await mount();
    const reply = deferred<boolean>();
    vi.spyOn(agentApi, 'cancelSteer').mockReturnValue(reply.promise);
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: true });
    const images = ['a', 'b'].map((name) => ({ name, data: `data:image/png;base64,${name}` }));
    const draft = { text: 'editing', images: [...images, { name: 'c', data: 'data:image/png;base64,c' }] };
    await act(async () => { await agent.send('start', [], { workdir: '/repo', slot: 'split' }); });
    const id = agent.splitId!;
    await act(async () => {
      await agent.steer('queued', images, { slot: 'split' });
      agent.setDraftFor(id, () => ({ text: 'first draft', images: [images[0]] }));
    });
    const [original] = agent.getQueuedSteers(id);
    await act(async () => {
      const recall = agent.recallIntoDraft(id, mode === 'edit' ? original.id : undefined);
      agent.setDraftFor(id, () => draft);
      reply.resolve(true);
      expect(await recall).toBe(false);
    });
    expect(agent.getDraftFor(id)).toEqual(draft);
    expect(agent.getQueuedSteers(id)).toEqual([{ ...original, backendAccepted: false }]);
    await act(async () => {
      expect(await agent.cancelSteer(id, original.id)).toMatchObject({
        ...original, images, backendAccepted: false, delivery: 'local',
        routing: { harness: 'builtin', model: 'base', slot: 'split', workdir: '/repo', effort: 'medium', clarify: true },
      });
    });
    expect(agentApi.cancelSteer).toHaveBeenCalledTimes(1);
  });

  it('H-03/H-05: an unconsumed recall commits once alongside stopped-turn recovery', async () => {
    const { send } = await mount();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: true });
    vi.spyOn(agentApi, 'cancelSteer').mockResolvedValue(false);
    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    await act(async () => {
      await agent.steer('older', []);
      await agent.steer('edit', []);
    });
    await act(async () => {
      const recall = agent.recallIntoDraft(id);
      await Promise.resolve();
      agent.setDraft(() => ({ text: 'typing', images: [] }));
      send.mock.calls[0][1]({ type: 'stopped' });
      expect(await recall).toBe(true);
    });
    expect(agent.draft).toEqual({ text: 'edit\nolder\ntyping', images: [] });
    expect(agent.getQueuedSteers(id)).toEqual([]);
  });

  it('H-01/H-04: an interrupt reply in B cannot authorize a stopped handoff after returning to A', async () => {
    const { send, render } = await mount();
    const pending = deferred<{ accepted: boolean }>();
    vi.spyOn(agentApi, 'steer').mockReturnValue(pending.promise);
    const stop = vi.spyOn(agentApi, 'stop').mockResolvedValue();
    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    let steering!: Promise<boolean>;
    act(() => { steering = agent.steer('save me', [], { interrupt: true }); });
    await render('global:2');
    await act(async () => {
      pending.resolve({ accepted: false });
      await steering;
    });
    expect(stop).not.toHaveBeenCalled();
    await render('global:1');
    await act(async () => send.mock.calls[0][1]({ type: 'stopped' }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(agent.getDraftFor(id)).toEqual({ text: 'save me', images: [] });
    expect(agent.getQueuedSteers(id)).toEqual([]);
  });

  it('H-04: finish in B keeps A’s pending follow-up visible on return without sending in B', async () => {
    const { send, render } = await mount();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: false });
    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    await act(async () => { await agent.steer('follow-up', []); });
    await render('global:2');
    await act(async () => send.mock.calls[0][1]({ type: 'done' }));
    expect(agent.getQueuedSteers(id)).toEqual([]);
    await render('global:1');
    expect(agent.getQueuedSteers(id)).toMatchObject([{ prompt: 'follow-up', backendAccepted: false }]);
    expect(agent.isRunning(id)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['manual_stop', 'failed'] as const)(
    'H-01/H-02: promoteSteerToInterrupt never auto-starts a new turn on %s while cancel awaits',
    async (end) => {
      const { send } = await mount();
      vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: true });
      vi.spyOn(agentApi, 'cancelSteer').mockResolvedValue(false);
      vi.spyOn(agentApi, 'stop').mockResolvedValue();

      await act(async () => { await agent.send('start', []); });
      const id = agent.currentId!;
      await act(async () => { await agent.steer('queued-promote', []); });
      const [queued] = agent.getQueuedSteers(id);

      await act(async () => {
        const promoting = agent.promoteSteerToInterrupt(id, queued.id);
        if (end === 'manual_stop') {
          agent.stop(id);
          await Promise.resolve();
          send.mock.calls[0][1]({ type: 'stopped' });
        } else {
          await Promise.resolve();
          send.mock.calls[0][1]({ type: 'failed', kind: 'network', message: 'boom' });
        }
        await promoting;
      });

      expect(send).toHaveBeenCalledTimes(1);
      expect(agent.isRunning(id)).toBe(false);
      expect(agent.draft).toEqual({ text: 'queued-promote', images: [] });
      expect(agent.getQueuedSteers(id)).toEqual([]);
    },
  );

  it('H-01/H-02: promoteSteerToInterrupt blocks auto-send even when cancelSteer=true empties queue right before turn fails', async () => {
    const { send } = await mount();
    const cancelReply = deferred<boolean>();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: true });
    vi.spyOn(agentApi, 'cancelSteer').mockReturnValue(cancelReply.promise);

    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    await act(async () => { await agent.steer('sole-item', []); });
    const [queued] = agent.getQueuedSteers(id);

    await act(async () => {
      const promoting = agent.promoteSteerToInterrupt(id, queued.id);
      // Backend removes the sole item (flush microtask so queue actually empties), then turn fails!
      cancelReply.resolve(true);
      await Promise.resolve();
      send.mock.calls[0][1]({ type: 'failed', kind: 'network', message: 'boom' });
      await promoting;
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(agent.isRunning(id)).toBe(false);
    expect(agent.draft).toEqual({ text: 'sole-item', images: [] });
    expect(agent.getQueuedSteers(id)).toEqual([]);
  });

  it('H-05: multi-item capacity rollback restores non-head entry to its original FIFO position', async () => {
    const { send } = await mount();
    const cancelReply = deferred<boolean>();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: true });
    vi.spyOn(agentApi, 'cancelSteer').mockReturnValue(cancelReply.promise);
    const imgs = ['1', '2', '3'].map((n) => ({ name: `${n}.png`, data: `data:image/png;base64,${n}` }));

    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    await act(async () => {
      await agent.steer('first-A', []);
      await agent.steer('second-B', [imgs[0], imgs[1]]);
    });
    const [itemA, itemB] = agent.getQueuedSteers(id);
    expect([itemA.prompt, itemB.prompt]).toEqual(['first-A', 'second-B']);

    await act(async () => {
      const recallB = agent.recallIntoDraft(id, itemB.id);
      // Add 3 images to draft while cancel IPC is in flight so B (2 images) overflows MAX=4
      agent.setDraft(() => ({ text: 'draft', images: imgs }));
      cancelReply.resolve(true);
      expect(await recallB).toBe(false);
    });

    // FIFO order [first-A, second-B] MUST be preserved!
    expect(agent.getQueuedSteers(id).map((q) => q.prompt)).toEqual(['first-A', 'second-B']);

    // Completing turn 1 must auto-dispatch `first-A`, NOT `second-B`!
    await act(async () => send.mock.calls[0][1]({ type: 'done' }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ prompt: 'first-A' });
    expect(agent.getQueuedSteers(id).map((q) => q.prompt)).toEqual(['second-B']);
  });

  it('P0: binds a scratch session to a real workspace in place and syncs mid-turn Event::session switches', async () => {
    const { send } = await mount();
    const scratchDir = '/Users/ethan/Library/Application Support/cn.cloudborne.desktop/agent/projects/91eb5301-f0af-43e3-b2da-e2391614b023';
    const setWorkdirSpy = vi.spyOn(agentApi, 'setWorkdir').mockResolvedValue({
      id: 'placeholder',
      title: 'start',
      updated_at: 100,
      workdir: '/Users/ethan/Projects/real-repo',
      base_workdir: null,
      worktree_branch: null,
      workdir_is_scratch: false,
      harness: 'builtin',
      model: 'base',
    });

    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    setWorkdirSpy.mockResolvedValueOnce({
      id,
      title: 'start',
      updated_at: 100,
      workdir: '/Users/ethan/Projects/real-repo',
      base_workdir: null,
      worktree_branch: null,
      workdir_is_scratch: false,
      harness: 'builtin',
      model: 'base',
    });

    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: scratchDir, workdir_is_scratch: true });
      emit({ type: 'done' });
    });
    expect(agent.current?.workdir_is_scratch).toBe(true);
    expect(agent.workdir).toBeNull();
    expect(agent.recentWorkdirs).toEqual([]);

    await act(async () => {
      const bound = await agent.bindSessionWorkdir(id, '/Users/ethan/Projects/real-repo');
      expect(bound?.workdir).toBe('/Users/ethan/Projects/real-repo');
    });
    expect(setWorkdirSpy).toHaveBeenCalledWith(id, '/Users/ethan/Projects/real-repo');
    expect(agent.current?.workdir).toBe('/Users/ethan/Projects/real-repo');
    expect(agent.current?.workdir_is_scratch).toBe(false);
    expect(agent.workdir).toBe('/Users/ethan/Projects/real-repo');
    expect(agent.recentWorkdirs).toEqual(['/Users/ethan/Projects/real-repo']);

    // Mid-turn set_workspace tool emits a new non-scratch Event::session
    await act(async () => { await agent.send('switch repo', []); });
    await act(async () => {
      const emit = send.mock.calls[1][1];
      emit({ type: 'session', workdir: '/Users/ethan/Projects/other-repo', workdir_is_scratch: false });
      emit({ type: 'done' });
    });
    expect(agent.current?.workdir).toBe('/Users/ethan/Projects/other-repo');
    expect(agent.workdir).toBe('/Users/ethan/Projects/other-repo');
    expect(agent.recentWorkdirs[0]).toBe('/Users/ethan/Projects/other-repo');
  });

  it('H8: mid-turn Event::session workdir switch updates queued steer follow-up routing so it never reverts to old workdir', async () => {
    const { send } = await mount();
    vi.spyOn(agentApi, 'steer').mockResolvedValue({ accepted: false });

    await act(async () => { await agent.send('start in A', [], { workdir: '/projects/repo-a' }); });
    const id = agent.currentId!;

    // User queues a follow-up while running in A (backend rejects steer -> local queue)
    await act(async () => { await agent.steer('follow up after switch', []); });

    // Tool switches session mid-turn from A -> B
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: '/projects/repo-b', workdir_is_scratch: false });
      emit({ type: 'done' });
    });

    // Auto-dispatched follow-up MUST use `/projects/repo-b`, never stale `/projects/repo-a`!
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({
      session: id,
      prompt: 'follow up after switch',
      workdir: '/projects/repo-b',
    });
  });

  it('H9: blocks concurrent send while bindSessionWorkdir is in flight, then allows send with new workdir', async () => {
    const { send } = await mount();
    const bindReply = deferred<import('./agent').SessionSummary>();
    vi.spyOn(agentApi, 'setWorkdir').mockReturnValueOnce(bindReply.promise);

    await act(async () => { await agent.send('start scratch', []); });
    const id = agent.currentId!;
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: '/tmp/agent/projects/91eb5301-f0af-43e3-b2da-e2391614b023', workdir_is_scratch: true });
      emit({ type: 'done' });
    });

    let binding!: Promise<import('./agent').SessionSummary | null>;
    act(() => { binding = agent.bindSessionWorkdir(id, '/projects/bound'); });
    expect(agent.isBindingWorkdir(id)).toBe(true);

    // Concurrent send while binding is in flight must be rejected cleanly
    let sendAccepted = true;
    await act(async () => { sendAccepted = await agent.send('race turn', []); });
    expect(sendAccepted).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => {
      bindReply.resolve({
        id,
        title: 'start scratch',
        updated_at: 200,
        workdir: '/projects/bound',
        base_workdir: null,
        worktree_branch: null,
        workdir_is_scratch: false,
        harness: 'builtin',
        model: 'base',
      });
      await binding;
    });
    expect(agent.isBindingWorkdir(id)).toBe(false);

    // After binding completes, send succeeds with the bound directory
    await act(async () => { sendAccepted = await agent.send('after bind', []); });
    expect(sendAccepted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ session: id, workdir: '/projects/bound' });
  });

  it('H01: historical primary Event::session does not hijack global workdir away from B', async () => {
    const { send } = await mount();
    // Start a session in repo A and finish it
    await act(async () => { await agent.send('in A', [], { workdir: '/repo-A' }); });
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: '/repo-A', workdir_is_scratch: false });
      emit({ type: 'done' });
    });
    // User sets global workdir to B (e.g. for new split pane)
    act(() => agent.setWorkdir('/repo-B'));
    expect(agent.workdir).toBe('/repo-B');

    // Continuing primary session in A emits Event::session with unchanged workdir A
    await act(async () => { await agent.send('continue in A', []); });
    await act(async () => {
      const emit = send.mock.calls[1][1];
      emit({ type: 'session', workdir: '/repo-A', workdir_is_scratch: false });
      emit({ type: 'done' });
    });
    // Global workdir MUST remain `/repo-B` so empty split pane still targets `/repo-B`!
    expect(agent.workdir).toBe('/repo-B');
  });

  it('H02: late agentApi.session refresh after bindSessionWorkdir or mid-turn switch never reverts workdir', async () => {
    const { send, session } = await mount();
    const staleRefresh = deferred<Session>();
    session.mockReturnValueOnce(staleRefresh.promise);

    const scratchDir = '/tmp/agent/projects/91eb5301-f0af-43e3-b2da-e2391614b023';
    await act(async () => { await agent.send('turn 1', []); });
    const id = agent.currentId!;
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: scratchDir, workdir_is_scratch: true });
      emit({ type: 'done' });
    });

    // User binds scratch session to `/repo-real` BEFORE the turn-1 refresh returns!
    vi.spyOn(agentApi, 'setWorkdir').mockResolvedValueOnce({
      id,
      title: 'turn 1',
      updated_at: 200,
      workdir: '/repo-real',
      base_workdir: null,
      worktree_branch: null,
      workdir_is_scratch: false,
      harness: 'builtin',
      model: 'base',
    });
    await act(async () => { await agent.bindSessionWorkdir(id, '/repo-real'); });
    expect(agent.current?.workdir).toBe('/repo-real');
    expect(agent.current?.workdir_is_scratch).toBe(false);

    // Late turn-1 disk snapshot arrives still claiming scratchDir
    await act(async () => {
      staleRefresh.resolve({
        id,
        title: 'turn 1',
        updated_at: 100,
        workdir: scratchDir,
        workdir_is_scratch: true,
        turns: [{ prompt: 'turn 1', images: [], items: [], status: 'done' }],
      });
      await Promise.resolve();
    });

    // Both open session AND summary MUST preserve `/repo-real` and `workdir_is_scratch: false`!
    expect(agent.current?.workdir).toBe('/repo-real');
    expect(agent.current?.workdir_is_scratch).toBe(false);
    expect(agent.summaries.find((s) => s.id === id)?.workdir).toBe('/repo-real');
    expect(agent.summaries.find((s) => s.id === id)?.workdir_is_scratch).toBe(false);
  });

  it('H03: managed worktree checkout never pollutes global workdir or recentWorkdirs', async () => {
    const { send } = await mount();
    act(() => agent.setWorkdir('/projects/main-repo'));

    await act(async () => {
      await agent.send('isolated work', [], { workdir: '/projects/main-repo', useWorktree: true });
    });
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({
        type: 'session',
        workdir: '/tmp/cloudborne-work-abc123',
        base_workdir: '/projects/main-repo',
        worktree_branch: 'cb/task-abc123',
        workdir_is_scratch: false,
      });
      emit({ type: 'done' });
    });

    expect(agent.current?.workdir).toBe('/tmp/cloudborne-work-abc123');
    expect(agent.current?.worktree_branch).toBe('cb/task-abc123');
    // Global workdir and recentWorkdirs MUST keep `/projects/main-repo`, NEVER `/tmp/cloudborne-work-abc123`!
    expect(agent.workdir).toBe('/projects/main-repo');
    expect(agent.recentWorkdirs).toEqual(['/projects/main-repo']);
  });

  it('L02: explicit backend workdir_is_scratch: false preserves global workdir even when path looks scratch-shaped', async () => {
    const { send } = await mount();
    const scratchShapedReal = '/Users/ethan/Library/Application Support/cn.cloudborne.desktop/agent/projects/91eb5301-f0af-43e3-b2da-e2391614b023';
    await act(async () => { await agent.send('start', []); });
    const id = agent.currentId!;
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: '/other', workdir_is_scratch: false });
      emit({ type: 'done' });
    });

    vi.spyOn(agentApi, 'setWorkdir').mockResolvedValueOnce({
      id,
      title: 'start',
      updated_at: 300,
      workdir: scratchShapedReal,
      base_workdir: null,
      worktree_branch: null,
      workdir_is_scratch: false,
      harness: 'builtin',
      model: 'base',
    });
    await act(async () => { await agent.bindSessionWorkdir(id, scratchShapedReal); });
    expect(agent.workdir).toBe(scratchShapedReal);
    expect(agent.recentWorkdirs[0]).toBe(scratchShapedReal);
    // L02: persists trusted backend non-scratch classification across app reload and re-selection from recent projects!
    expect(loadScopedWorkdir('global:1')).toBe(scratchShapedReal);
    expect(loadRecentWorkdirs('global:1')[0]).toBe(scratchShapedReal);
    act(() => agent.setWorkdir('/projects/another'));
    expect(agent.workdir).toBe('/projects/another');
    act(() => agent.setWorkdir(scratchShapedReal, { trustNonScratch: true }));
    expect(agent.workdir).toBe(scratchShapedReal);
  });

  it('H01: clearPinnedPrimaryNewDraft prevents stale A-pinned new-task draft from running in A after switching from historical C to B', async () => {
    const { send } = await mount();
    // 1. Pin new-task draft to /repo-A
    act(() => {
      agent.setWorkdir('/repo-A');
      agent.setDraft(() => ({ text: 'check @notes.md', images: [], workdir: '/repo-A' }));
    });
    expect(agent.draft).toEqual({ text: 'check @notes.md', images: [], workdir: '/repo-A' });

    // 2. Switch to historical session C
    await act(async () => { await agent.send('history in C', [], { workdir: '/repo-C' }); });
    await act(async () => {
      const emit = send.mock.calls[0][1];
      emit({ type: 'session', workdir: '/repo-C', workdir_is_scratch: false });
      emit({ type: 'done' });
    });

    // 3. From historical C, explicitly pick /repo-B -> clears stale A-pinned new-task draft and selects null
    await act(async () => {
      agent.setWorkdir('/repo-B');
      agent.clearPinnedPrimaryNewDraft('/repo-B');
      await agent.select(null);
    });
    expect(agent.workdir).toBe('/repo-B');
    expect(agent.draft).toEqual({ text: '', images: [] });
  });
});

describe('scratch workspace & @file mention helpers', () => {
  it('detects scratch UUID paths across macOS/Windows, trusts explicit backend boolean (L2), and filters scoped storage', () => {
    const macScratch = '/Users/ethan/Library/Application Support/cn.cloudborne.desktop/agent/projects/91eb5301-f0af-43e3-b2da-e2391614b023';
    const winScratch = 'C:\\Users\\ethan\\AppData\\Roaming\\cn.cloudborne.desktop\\agent\\projects\\91eb5301-f0af-43e3-b2da-e2391614b023';
    expect(isScratchPath(macScratch)).toBe(true);
    expect(isScratchPath(winScratch)).toBe(true);
    expect(isScratchPath('/Users/ethan/Documents/cloudborne-suite')).toBe(false);
    expect(isScratchWorkdir({ workdir: '/tmp/real', workdir_is_scratch: true })).toBe(true);
    expect(isScratchWorkdir({ workdir: macScratch })).toBe(true);
    // L2: explicit backend `workdir_is_scratch: false` MUST win even if path shape looks like scratch
    expect(isScratchWorkdir({ workdir: macScratch, workdir_is_scratch: false })).toBe(false);
    expect(isScratchWorkdir({ workdir: '/Users/ethan/Documents/cloudborne-suite', workdir_is_scratch: false })).toBe(false);

    const store = new Map<string, string>();
    const prev = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      saveScopedWorkdir('cn:1', macScratch);
      expect(loadScopedWorkdir('cn:1')).toBeNull();
      store.set('cloudborne.agent.workdir.cn:1', macScratch);
      expect(loadScopedWorkdir('cn:1')).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prev });
    }
  });

  it('extracts and applies @file mentions at caret while ignoring email addresses', () => {
    expect(findMentionAtCaret('@src/App', 8)).toEqual({ start: 0, end: 8, query: 'src/App' });
    expect(findMentionAtCaret('看下 @work', 8)).toEqual({ start: 3, end: 8, query: 'work' });
    expect(findMentionAtCaret('检查（@bench', 9)).toEqual({ start: 3, end: 9, query: 'bench' });
    expect(findMentionAtCaret('email foo@bar.com', 17)).toBeNull();
    expect(findMentionAtCaret('@foo bar', 8)).toBeNull();

    const text = '请帮我修改 @work 和测试';
    const match = findMentionAtCaret(text, 11)!;
    expect(match).toEqual({ start: 6, end: 11, query: 'work' });
    expect(applyMentionChoice(text, match, 'src/components/WorkbenchView.tsx')).toEqual({
      text: '请帮我修改 @src/components/WorkbenchView.tsx 和测试',
      caret: 40,
    });
    const endMatch = findMentionAtCaret('看看 @app', 7)!;
    expect(applyMentionChoice('看看 @app', endMatch, 'src/App.tsx')).toEqual({
      text: '看看 @src/App.tsx ',
      caret: 16,
    });
    // M4 / M01: quote & escape filenames with spaces, `@`, quotes, or trailing punctuation
    expect(formatMentionToken('docs/v2.md')).toBe('@docs/v2.md');
    expect(formatMentionToken('docs/report 2026.md')).toBe('@"docs/report 2026.md"');
    expect(formatMentionToken('notes@2.md')).toBe('@"notes@2.md"');
    expect(formatMentionToken('draft (copy)')).toBe('@"draft (copy)"');
    expect(formatMentionToken('results[1]')).toBe('@"results[1]"');
    expect(formatMentionToken('plan!')).toBe('@"plan!"');
    expect(formatMentionToken('plan；')).toBe('@"plan；"');
    expect(formatMentionToken('plan”')).toBe('@"plan”"');
    expect(formatMentionToken('plan’')).toBe('@"plan’"');
    expect(formatMentionToken('a"b.txt')).toBe('@"a\\"b.txt"');
    expect(formatMentionToken('.hidden.md')).toBe('@.hidden.md');
    const spaced = findMentionAtCaret('检查 @rep', 7)!;
    expect(applyMentionChoice('检查 @rep', spaced, 'docs/report 2026.md')).toEqual({
      text: '检查 @"docs/report 2026.md" ',
      caret: 26,
    });
  });
});
