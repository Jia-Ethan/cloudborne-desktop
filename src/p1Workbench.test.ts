import { describe, expect, it } from 'vitest';
import { applyEvent, type Session, type Turn } from './agent';
import { buildSplitRows, formatReviewReference, parseUnifiedDiff } from './diffParser';
import { findTranscriptMatches } from './transcriptSearch';
import {
  buildPriceTable,
  contextWindowForModel,
  estimateTurnCostUsd,
  formatCostUsd,
  formatTokenCount,
  summarizeSessionUsage,
} from './turnUsage';

describe('parseUnifiedDiff & buildSplitRows', () => {
  it('computes real old/new 1-based file line numbers from unified hunk headers', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 111..222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,4 +10,5 @@ function main() {',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 20;',
      '+const c = 30;',
      ' return a + b;',
      '@@ -40 +41 @@',
      '-oldTail()',
      '+newTail()',
      '\\ No newline at end of file',
      '',
    ].join('\n');

    const lines = parseUnifiedDiff(diff);
    const metaLines = lines.filter((l) => l.kind === 'meta');
    expect(metaLines).toHaveLength(4);
    expect(metaLines.every((l) => !l.commentable && l.anchorLine === null)).toBe(true);

    const hunks = lines.filter((l) => l.kind === 'hunk');
    expect(hunks).toHaveLength(2);
    expect(hunks.every((l) => !l.commentable && l.anchorLine === null)).toBe(true);

    const codeLines = lines.filter((l) => l.commentable);
    expect(
      codeLines.map((l) => ({
        kind: l.kind,
        oldLine: l.oldLine,
        newLine: l.newLine,
        anchorLine: l.anchorLine,
        side: l.side,
        content: l.content,
      })),
    ).toEqual([
      { kind: 'context', oldLine: 10, newLine: 10, anchorLine: 10, side: 'new', content: 'const a = 1;' },
      { kind: 'del', oldLine: 11, newLine: null, anchorLine: 11, side: 'old', content: 'const b = 2;' },
      { kind: 'add', oldLine: null, newLine: 11, anchorLine: 11, side: 'new', content: 'const b = 20;' },
      { kind: 'add', oldLine: null, newLine: 12, anchorLine: 12, side: 'new', content: 'const c = 30;' },
      { kind: 'context', oldLine: 12, newLine: 13, anchorLine: 13, side: 'new', content: 'return a + b;' },
      { kind: 'del', oldLine: 40, newLine: null, anchorLine: 40, side: 'old', content: 'oldTail()' },
      { kind: 'add', oldLine: null, newLine: 41, anchorLine: 41, side: 'new', content: 'newTail()' },
    ]);

    const note = lines.find((l) => l.kind === 'note');
    expect(note?.commentable).toBe(false);

    const split = buildSplitRows(lines).filter((r) => r.kind === 'pair');
    expect(split).toHaveLength(5);
    // Del line 11 pairs with Add line 11; Add line 12 sits on right with null left
    expect(split[1].left?.oldLine).toBe(11);
    expect(split[1].right?.newLine).toBe(11);
    expect(split[2].left).toBeNull();
    expect(split[2].right?.newLine).toBe(12);
    expect(split[4].left?.oldLine).toBe(40);
    expect(split[4].right?.newLine).toBe(41);

    expect(formatReviewReference('src/app.ts', 12, 'new')).toBe('`src/app.ts:12`');
    expect(formatReviewReference('src/app.ts', 40, 'old')).toBe('`src/app.ts:40` (old/deleted line)');
  });

  it('handles newly added untracked files and truncated diff markers cleanly', () => {
    const diff = [
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1;',
      '+export const b = 2;',
      '[truncated]',
    ].join('\n');
    const lines = parseUnifiedDiff(diff);
    const code = lines.filter((l) => l.commentable);
    expect(code.map((l) => [l.oldLine, l.newLine, l.anchorLine, l.side])).toEqual([
      [null, 1, 1, 'new'],
      [null, 2, 2, 'new'],
    ]);
    expect(lines.at(-1)?.kind).toBe('note');
    expect(lines.at(-1)?.commentable).toBe(false);
    expect(parseUnifiedDiff('')).toEqual([]);
  });
});

describe('turnUsage telemetry & cost estimation', () => {
  it('resolves model context windows and normalizes per-token vs per-1M plaza prices', () => {
    expect(contextWindowForModel('claude-opus-5-6')).toBe(200_000);
    expect(contextWindowForModel('claude-sonnet-4-6-1m')).toBe(1_000_000);
    expect(contextWindowForModel('gemini-helium')).toBe(1_000_000);
    expect(contextWindowForModel('gpt-6.3-astra')).toBe(400_000);
    expect(contextWindowForModel('deepseek-v4.1-flash')).toBe(128_000);

    const table = buildPriceTable({
      description: '',
      groups: [
        {
          id: 1,
          name: 'Pro',
          description: '',
          platform: 'anthropic',
          subscription_type: 'standard',
          rate_multiplier: 1,
          user_rate_multiplier: 0.8,
          peak_rate_enabled: false,
          peak_start: '',
          peak_end: '',
          peak_rate_multiplier: 1,
          is_exclusive: false,
          image_rate_independent: false,
          image_rate_multiplier: 1,
          models: [
            {
              name: 'claude-sonnet-5-6',
              platform: 'anthropic',
              pricing: {
                input_price: 0.000003,
                output_price: 0.000015,
                cache_read_price: 0.0000003,
                cache_write_price: 0.00000375,
              },
              official_pricing: null,
            },
          ],
        },
      ],
    });
    const est = estimateTurnCostUsd(
      {
        input_tokens: 100_000,
        output_tokens: 10_000,
        cache_read_tokens: 80_000,
        cache_creation_tokens: 0,
      },
      'claude-sonnet-5-6',
      table,
    );
    // 20k * $3/M ($0.06) + 80k * $0.3/M ($0.024) + 10k * $15/M ($0.15) = $0.234
    expect(est?.exact).toBe(false);
    expect(est?.cost).toBeCloseTo(0.234, 6);

    // Exact cost reported by harness (e.g. Claude Code total_cost_usd) takes precedence
    const exact = estimateTurnCostUsd(
      { input_tokens: 5000, output_tokens: 500, cost_usd: 0.0175 },
      'claude-sonnet-5-6',
      table,
    );
    expect(exact).toEqual({ cost: 0.0175, exact: true });
  });

  it('aggregates cumulative tokens across turns while tracking latest context occupancy', () => {
    const session: Session = {
      id: 's1',
      title: 'Test',
      updated_at: 1,
      model: 'claude-sonnet-5-6',
      turns: [
        {
          prompt: 'Turn 1',
          images: [],
          model: 'claude-sonnet-5-6',
          items: [],
          status: 'done',
          usage: {
            input_tokens: 60_000,
            output_tokens: 2_000,
            cache_read_tokens: 40_000,
            reasoning_tokens: 800,
            context_tokens: 22_000,
          },
        },
        {
          prompt: 'Turn 2',
          images: [],
          model: 'claude-sonnet-5-6',
          items: [],
          status: 'done',
          usage: {
            input_tokens: 40_000,
            output_tokens: 3_000,
            cache_read_tokens: 30_000,
            reasoning_tokens: 1_200,
            context_tokens: 40_000,
          },
        },
      ],
    };

    const sum = summarizeSessionUsage(session);
    expect(sum.hasUsage).toBe(true);
    expect(sum.inputTokens).toBe(100_000);
    expect(sum.outputTokens).toBe(5_000);
    expect(sum.totalTokens).toBe(105_000);
    expect(sum.reasoningTokens).toBe(2_000);
    expect(sum.cacheHitRate).toBeCloseTo(0.7, 5);
    // Latest turn's context occupancy is 40k / 200k = 20%, NOT cumulative 105k!
    expect(sum.contextTokens).toBe(40_000);
    expect(sum.contextPercent).toBe(20);
    expect(formatTokenCount(14_200)).toBe('14k');
    expect(formatTokenCount(1_420)).toBe('1.4k');
    expect(formatCostUsd(0.0004)).toBe('<$0.001');
    expect(formatCostUsd(0.0243)).toBe('$0.024');
  });

  it('applies live usage events cleanly in applyEvent', () => {
    const turn: Turn = { prompt: 'hi', images: [], items: [], status: 'running' };
    const next = applyEvent(turn, {
      type: 'usage',
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 600, context_tokens: 1500 },
    });
    expect(next.usage?.input_tokens).toBe(1200);
    expect(next.usage?.context_tokens).toBe(1500);
  });
});

describe('findTranscriptMatches', () => {
  it('finds case-insensitive hits across prompts, messages, reasoning, commands, and file diffs', () => {
    const session: Session = {
      id: 's1',
      title: 'Search test',
      updated_at: 1,
      turns: [
        {
          prompt: 'Check stream-json support',
          images: [],
          status: 'done',
          items: [
            { id: 'r1', type: 'reasoning', text: 'Inspecting STREAM-JSON flags', status: 'completed' },
            { id: 'm1', type: 'agent_message', text: 'Updated cli.rs', status: 'completed' },
          ],
        },
        {
          prompt: 'Run tests',
          images: [],
          status: 'done',
          items: [
            {
              id: 'c1',
              type: 'command_execution',
              command: 'cargo test stream_json',
              aggregated_output: 'ok stream-json parser',
              exit_code: 0,
              status: 'completed',
            },
          ],
        },
      ],
    };

    const hits = findTranscriptMatches(session, 'stream-json');
    expect(hits.map((h) => [h.turnIndex, h.kind])).toEqual([
      [0, 'prompt'],
      [0, 'reasoning'],
      [1, 'command'],
    ]);
  });
});
