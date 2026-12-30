import type { Session, TurnUsage } from './agent';
import type { ModelPlazaResponse } from './api';

export interface ModelPricePerMillion {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionUsageSummary {
  hasUsage: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Latest single-request occupancy (input + output of the newest LLM round). */
  contextTokens: number;
  contextWindow: number;
  contextPercent: number;
  /** Fraction in [0, 1], or null if no input tokens were recorded. */
  cacheHitRate: number | null;
  costUsd: number | null;
  costExact: boolean;
}

/** Fallback reference pricing (USD per 1M tokens) when Relay plaza pricing is unavailable. */
const FALLBACK_PRICING: { match: RegExp; price: ModelPricePerMillion }[] = [
  { match: /^claude-opus-/i, price: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
  { match: /^claude-(sonnet|fable)-/i, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { match: /^claude-haiku-/i, price: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 } },
  { match: /^gpt-6\.3-astra|^gpt-6\.2-astra|^gpt-5\.6-sol/i, price: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 } },
  { match: /^gpt-6\.|^gpt-5\./i, price: { input: 1.5, output: 10, cacheRead: 0.15, cacheWrite: 1.5 } },
  { match: /^gpt-4\.1|^gpt-4o/i, price: { input: 2.0, output: 8, cacheRead: 0.5, cacheWrite: 2.0 } },
  { match: /^gemini-.*(helium|neon|pro)/i, price: { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 } },
  { match: /^gemini-/i, price: { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 } },
  { match: /^deepseek-.*pro|^deepseek-r/i, price: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 } },
  { match: /^deepseek-/i, price: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 } },
  { match: /^grok-/i, price: { input: 3.0, output: 15, cacheRead: 0.75, cacheWrite: 3.0 } },
  { match: /^kimi-/i, price: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 } },
  { match: /^glm-/i, price: { input: 0.5, output: 2.0, cacheRead: 0.1, cacheWrite: 0.5 } },
  { match: /^qwen/i, price: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 } },
  { match: /^minimax-/i, price: { input: 0.3, output: 1.2, cacheRead: 0.075, cacheWrite: 0.3 } },
];

/** Returns the effective context window size (tokens) for a model ID. */
export function contextWindowForModel(modelId: string | null | undefined): number {
  if (!modelId) return 128_000;
  const id = modelId.trim().toLowerCase().replace(/^.*\//, '');
  if (id.includes('-1m')) return 1_000_000;
  if (id.startsWith('gemini-')) return 1_000_000;
  if (id.startsWith('gpt-4.1')) return 1_000_000;
  if (id.startsWith('gpt-6.') || id.startsWith('gpt-5.')) return 400_000;
  if (id.startsWith('claude-')) return 200_000;
  if (id.startsWith('grok-4') || id.startsWith('kimi-k3') || id.startsWith('kimi-k2') || id.startsWith('qwen3')) {
    return 256_000;
  }
  if (id.startsWith('glm-5') || id.startsWith('glm-4.7') || id.startsWith('minimax-') || id.startsWith('o3') || id.startsWith('o4')) {
    return 200_000;
  }
  if (id.startsWith('deepseek-') || id.startsWith('gpt-4o')) return 128_000;
  return 128_000;
}

function normalizePerMillionUsd(v: number | null | undefined): number | null {
  if (v == null || !Number.isFinite(v) || v < 0) return null;
  // Relay pricing is per-token USD when < 0.005, or already per-1M when >= 0.005.
  return v > 0 && v < 0.005 ? v * 1_000_000 : v;
}

/** Extracts a lowest-effective-price lookup table (USD / 1M tokens) from Relay Model Plaza. */
export function buildPriceTable(plaza: ModelPlazaResponse | null | undefined): Map<string, ModelPricePerMillion> {
  const table = new Map<string, ModelPricePerMillion>();
  if (!plaza?.groups) return table;
  for (const g of plaza.groups) {
    const rate = g.user_rate_multiplier && g.user_rate_multiplier > 0 ? g.user_rate_multiplier : g.rate_multiplier || 1;
    for (const m of g.models ?? []) {
      const key = m.name.trim().toLowerCase();
      if (!key) continue;
      let input = normalizePerMillionUsd(m.pricing?.input_price);
      let output = normalizePerMillionUsd(m.pricing?.output_price);
      let cacheRead = normalizePerMillionUsd(m.pricing?.cache_read_price);
      let cacheWrite = normalizePerMillionUsd(m.pricing?.cache_write_price);

      if (input == null || output == null) {
        const offIn = normalizePerMillionUsd(m.official_pricing?.input_price);
        const offOut = normalizePerMillionUsd(m.official_pricing?.output_price);
        const offRead = normalizePerMillionUsd(m.official_pricing?.cache_read_price);
        const offWrite = normalizePerMillionUsd(m.official_pricing?.cache_write_price);
        if (input == null && offIn != null) input = offIn * rate;
        if (output == null && offOut != null) output = offOut * rate;
        if (cacheRead == null && offRead != null) cacheRead = offRead * rate;
        if (cacheWrite == null && offWrite != null) cacheWrite = offWrite * rate;
      }
      if (input == null || output == null) continue;
      const candidate: ModelPricePerMillion = {
        input,
        output,
        cacheRead: cacheRead ?? input * 0.25,
        cacheWrite: cacheWrite ?? input,
      };
      const existing = table.get(key);
      if (!existing || candidate.input + candidate.output < existing.input + existing.output) {
        table.set(key, candidate);
      }
    }
  }
  return table;
}

export function resolveModelPrice(
  modelId: string | null | undefined,
  priceTable?: ReadonlyMap<string, ModelPricePerMillion> | null,
): ModelPricePerMillion | null {
  if (!modelId) return null;
  const clean = modelId.trim().toLowerCase().replace(/^.*\//, '');
  if (priceTable) {
    const direct = priceTable.get(clean);
    if (direct) return direct;
  }
  for (const entry of FALLBACK_PRICING) {
    if (entry.match.test(clean)) return entry.price;
  }
  return null;
}

export function estimateTurnCostUsd(
  usage: TurnUsage,
  modelId: string | null | undefined,
  priceTable?: ReadonlyMap<string, ModelPricePerMillion> | null,
): { cost: number; exact: boolean } | null {
  if (usage.cost_usd != null && Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0) {
    return { cost: usage.cost_usd, exact: true };
  }
  const price = resolveModelPrice(modelId, priceTable);
  if (!price) return null;
  const cacheRead = Math.min(usage.cache_read_tokens || 0, usage.input_tokens);
  const cacheCreate = Math.min(usage.cache_creation_tokens || 0, Math.max(0, usage.input_tokens - cacheRead));
  const uncachedInput = Math.max(0, usage.input_tokens - cacheRead - cacheCreate);
  const cost =
    (uncachedInput * price.input +
      cacheRead * price.cacheRead +
      cacheCreate * price.cacheWrite +
      usage.output_tokens * price.output) /
    1_000_000;
  return { cost, exact: false };
}

/** Aggregates token, cache hit, context occupancy, and cost telemetry for a session. */
export function summarizeSessionUsage(
  session: Session | null | undefined,
  activeModel?: string | null,
  priceTable?: ReadonlyMap<string, ModelPricePerMillion> | null,
): SessionUsageSummary {
  const modelForWindow = activeModel || session?.model || null;
  const contextWindow = contextWindowForModel(modelForWindow);
  if (!session || session.turns.length === 0) {
    return {
      hasUsage: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      contextWindow,
      contextPercent: 0,
      cacheHitRate: null,
      costUsd: null,
      costExact: false,
    };
  }

  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;
  let contextTokens = 0;
  let totalCost = 0;
  let hasCost = false;
  let allExact = true;

  for (const turn of session.turns) {
    const u = turn.usage;
    if (!u) continue;
    const roundTotal = (u.input_tokens || 0) + (u.output_tokens || 0);
    if (roundTotal === 0 && (u.cost_usd == null || u.cost_usd === 0)) continue;
    hasUsage = true;
    inputTokens += u.input_tokens || 0;
    outputTokens += u.output_tokens || 0;
    cacheReadTokens += u.cache_read_tokens || 0;
    cacheCreationTokens += u.cache_creation_tokens || 0;
    reasoningTokens += u.reasoning_tokens || 0;
    const ctx = u.context_tokens && u.context_tokens > 0 ? u.context_tokens : roundTotal;
    if (ctx > 0) contextTokens = ctx;

    const est = estimateTurnCostUsd(u, turn.model || session.model || activeModel, priceTable);
    if (est) {
      totalCost += est.cost;
      hasCost = true;
      if (!est.exact) allExact = false;
    }
  }

  const totalTokens = inputTokens + outputTokens;
  const cacheHitRate = inputTokens > 0 && cacheReadTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null;
  const contextPercent = contextWindow > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : 0;

  return {
    hasUsage,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens,
    contextTokens,
    contextWindow,
    contextPercent,
    cacheHitRate,
    costUsd: hasCost ? totalCost : null,
    costExact: hasCost && allExact,
  };
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.001) return '<$0.001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
