import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentApi, applyEvents, extractThinkingSummary, parseInlineFilePath, type Turn } from './agent';
import { normalizeTerminalText, parseAnsiSegments, stripAnsi } from './ansi';
import { highlightCode, resolveLanguage } from './codeHighlight';
import { repairStreamingMarkdown, splitMarkdownBlocks } from './streamingMarkdown';
import { useAgent } from './useAgent';

describe('streamingMarkdown', () => {
  it('splits completed blocks cleanly while keeping the active streaming tail isolated', () => {
    const doc = [
      'First paragraph.',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      'Still typing **now',
    ].join('\n');

    const live = splitMarkdownBlocks(doc, true);
    expect(live.completed).toEqual(['First paragraph.', '```ts\nconst x = 1;\n```']);
    expect(live.active).toBe('Still typing **now');

    const done = splitMarkdownBlocks(doc, false);
    expect(done.completed).toEqual(['First paragraph.', '```ts\nconst x = 1;\n```', 'Still typing **now']);
    expect(done.active).toBe('');
  });

  it('keeps fenced code blocks with internal blank lines in a single block', () => {
    const doc = 'Intro\n\n```rust\nfn a() {}\n\nfn b() {}\n```\n\nNext';
    const res = splitMarkdownBlocks(doc, true);
    expect(res.completed).toEqual(['Intro', '```rust\nfn a() {}\n\nfn b() {}\n```']);
    expect(res.active).toBe('Next');
  });

  it('keeps loose ordered lists together so numbering never resets', () => {
    const doc = '1. First item\n\n2. Second item\n\nTail paragraph';
    const res = splitMarkdownBlocks(doc, true);
    expect(res.completed).toEqual(['1. First item\n\n2. Second item']);
    expect(res.active).toBe('Tail paragraph');
  });

  it('repairs unclosed fences, inline code, bold, strikethrough, and links on the active tail', () => {
    expect(repairStreamingMarkdown('```ts\nconst a = 1;')).toBe('```ts\nconst a = 1;\n```');
    expect(repairStreamingMarkdown('~~~python\nprint(1)')).toBe('~~~python\nprint(1)\n~~~');
    expect(repairStreamingMarkdown('Use `src/app.ts')).toBe('Use `src/app.ts`');
    expect(repairStreamingMarkdown('Checking **important detail')).toBe('Checking **important detail**');
    expect(repairStreamingMarkdown('Checking **important detail*')).toBe('Checking **important detail**');
    expect(repairStreamingMarkdown('Deprecated ~~old api')).toBe('Deprecated ~~old api~~');
    expect(repairStreamingMarkdown('See [docs](https://cloudborne.cn/docs')).toBe('See [docs](https://cloudborne.cn/docs)');
    // Already complete markdown stays untouched
    expect(repairStreamingMarkdown('Complete **bold** and `code`.')).toBe('Complete **bold** and `code`.');
  });
});

describe('ansi terminal output parser', () => {
  it('parses standard SGR colors and styles while stripping non-SGR control sequences', () => {
    const raw = '\x1b]0;title\x07\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m \x1b[2Kdone';
    const segments = parseAnsiSegments(raw);
    expect(segments).toEqual([
      { text: 'PASS', fg: 'ansi-fg-green', bold: true },
      { text: ' ' },
      { text: 'FAIL', fg: 'ansi-fg-red' },
      { text: ' done' },
    ]);
    expect(stripAnsi(raw)).toBe('PASS FAIL done');
  });

  it('normalizes CRLF and carriage-return progress overwrites', () => {
    expect(normalizeTerminalText('step 1\r\nDownloading 10%\rDownloading 100%\r\nDone')).toBe(
      'step 1\nDownloading 100%\nDone',
    );
  });
});

describe('codeHighlight', () => {
  it('resolves common language aliases and highlights synchronously with HTML escaping', () => {
    expect(resolveLanguage('language-tsx')).toEqual({ hljsLang: 'typescript', label: 'TSX' });
    expect(resolveLanguage('rs')).toEqual({ hljsLang: 'rust', label: 'Rust' });

    const ts = highlightCode('const x: number = 42; // <tag>', 'ts');
    expect(ts.language).toBe('typescript');
    expect(ts.label).toBe('TypeScript');
    expect(ts.html).toContain('hljs-keyword');
    expect(ts.html).toContain('&lt;tag&gt;');
    expect(ts.html).not.toContain('<tag>');

    const unknown = highlightCode('<script>alert(1)</script>', 'unknownlang');
    expect(unknown.language).toBeNull();
    expect(unknown.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('thinking summary, inline file paths & batched events', () => {
  it('extracts concise one-line thinking summaries preferring headings and stripping markdown', () => {
    expect(extractThinkingSummary('**Inspecting relay auth flow**\n\nLet me read `src/api.ts` first.')).toBe(
      'Inspecting relay auth flow',
    );
    expect(extractThinkingSummary('### 检查协议字段\n需要确认 Gemini 的参数')).toBe('检查协议字段');
    expect(extractThinkingSummary('- 先检查 `protocol.rs` 里的 **thinking** 参数')).toBe(
      '先检查 protocol.rs 里的 thinking 参数',
    );
    expect(extractThinkingSummary('')).toBe('');
  });

  it('recognizes clickable workspace file paths and rejects URLs or traversal', () => {
    expect(parseInlineFilePath('src/components/Markdown.tsx')).toBe('src/components/Markdown.tsx');
    expect(parseInlineFilePath('src-tauri/src/agent/protocol.rs:758')).toBe('src-tauri/src/agent/protocol.rs');
    expect(parseInlineFilePath('./package.json#L12-L20')).toBe('package.json');
    expect(parseInlineFilePath('https://cloudborne.cn/index.html')).toBeNull();
    expect(parseInlineFilePath('../secret.ts')).toBeNull();
    expect(parseInlineFilePath('/etc/passwd')).toBeNull();
    expect(parseInlineFilePath('not a path.ts')).toBeNull();
  });

  it('applies coalesced batches of delta events in a single pass', () => {
    const base: Turn = { prompt: 'hi', images: [], items: [], status: 'running' };
    const next = applyEvents(base, [
      { type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: 'Step 1. ' },
      { type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: 'Step 2.' },
      { type: 'delta', id: 'm1', item_type: 'agent_message', field: 'text', text: 'Hello!' },
    ]);
    expect(next.items).toEqual([
      { id: 'r1', type: 'reasoning', status: 'in_progress', text: 'Step 1. Step 2.' },
      { id: 'm1', type: 'agent_message', status: 'in_progress', text: 'Hello!' },
    ]);
  });
});

describe('useAgent rAF delta coalescing', () => {
  let root: ReturnType<typeof createRoot>;
  let agent: ReturnType<typeof useAgent>;

  function Probe({ scope }: { scope: string }) {
    agent = useAgent('zh-CN', scope);
    return null;
  }

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('batches high-frequency deltas per animation frame and flushes strictly before item/done events', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const frames = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const raf = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      frames.set(id, cb);
      return id;
    });
    const cancelRaf = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal('window', {
      HTMLIFrameElement: class {},
      requestAnimationFrame: raf,
      cancelAnimationFrame: cancelRaf,
    });

    root = createRoot({ nodeType: 11, ownerDocument: null, addEventListener() {} } as unknown as DocumentFragment);
    vi.spyOn(agentApi, 'harnesses').mockResolvedValue([]);
    vi.spyOn(agentApi, 'sessions').mockResolvedValue([]);
    vi.spyOn(agentApi, 'models').mockResolvedValue({ models: ['claude-opus-5-6'], default: 'claude-opus-5-6' });
    const send = vi.spyOn(agentApi, 'send').mockImplementation(async (opts) => opts.session);
    vi.spyOn(agentApi, 'session').mockRejectedValue(new Error('no disk snapshot'));

    await act(async () => {
      root.render(createElement(Probe, { scope: 'global:1' }));
    });
    await act(async () => {
      await agent.send('explain streaming', []);
    });

    const emit = send.mock.calls[0][1];
    act(() => {
      emit({ type: 'session' });
      emit({ type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: 'First ' });
      emit({ type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: 'thought' });
    });

    // Coalesced into a single scheduled animation frame before flushing
    expect(raf).toHaveBeenCalledTimes(1);
    expect(agent.current?.turns[0].items).toEqual([]);

    // Flush the animation frame
    act(() => {
      for (const [id, cb] of [...frames.entries()]) {
        frames.delete(id);
        cb(16);
      }
    });
    expect(agent.current?.turns[0].items).toEqual([
      { id: 'r1', type: 'reasoning', status: 'in_progress', text: 'First thought' },
    ]);

    // Buffered deltas followed immediately by a completed item must flush strictly in order
    act(() => {
      emit({ type: 'delta', id: 'r1', item_type: 'reasoning', field: 'text', text: ' tail' });
      emit({
        type: 'item',
        item: { id: 'r1', type: 'reasoning', text: 'First thought tail', status: 'completed', duration_ms: 1500 },
      });
      emit({ type: 'delta', id: 'm1', item_type: 'agent_message', field: 'text', text: 'Answer' });
      emit({ type: 'done' });
    });

    expect(agent.current?.turns[0].status).toBe('done');
    expect(agent.current?.turns[0].items).toEqual([
      { id: 'r1', type: 'reasoning', text: 'First thought tail', status: 'completed', duration_ms: 1500 },
      { id: 'm1', type: 'agent_message', status: 'in_progress', text: 'Answer' },
    ]);
  });
});
