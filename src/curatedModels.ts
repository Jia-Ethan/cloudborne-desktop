import type { ModelPlazaModel } from './api';
import { brandOf, vendorOf } from './brands';
import type { LogoId } from './components/Logo';

export type ModelTagId = 'flagship' | 'fast' | 'balanced' | 'deep' | 'creative' | 'new';

export interface CuratedVendorGroup {
  vendorId: string;
  vendorName: string;
  logo: LogoId | null;
  models: string[];
}

export const VENDOR_DISPLAY_ORDER = [
  'deepseek',
  'openai',
  'anthropic',
  'gemini',
  'grok',
  'kimi',
  'zhipu',
  'qwen',
  'minimax',
  'mimo',
  'hunyuan',
  'other',
] as const;

const VENDOR_RANK: Record<string, number> = Object.fromEntries(
  VENDOR_DISPLAY_ORDER.map((v, i) => [v, i]),
);

const TIER_OR_VARIANT_SUFFIX =
  /-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4}|minimal|low|medium|high|xhigh|none|thinking|nothink|latest|preview|exp|beta|free|c|t|build)$/i;

/** Strips noisy date or thinking-tier suffixes to identify a model's base family. */
export function baseModelFamily(rawId: string): string {
  let s = rawId.trim().toLowerCase().replace(/^.*\//, '');
  for (let i = 0; i < 3; i++) {
    const next = s.replace(TIER_OR_VARIANT_SUFFIX, '');
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Human-crafted product display name for Relay model IDs (eliminating raw hyphen splits like "Claude Opus 5 6"). */
export function canonicalModelLabel(rawId: string, opts?: { compact?: boolean }): string {
  if (!rawId) return '—';
  const compact = Boolean(opts?.compact);
  const clean = rawId.trim().replace(/^.*\//, '');
  const lower = clean.toLowerCase();
  const base = baseModelFamily(clean);

  // DeepSeek
  if (/^deepseek-v4\.1-flash|^deepseek-v4-1-flash/.test(lower)) {
    return compact ? 'V4.1 Flash' : 'DeepSeek V4.1 Flash';
  }
  if (/^deepseek-v4-flash|^deepseek-flash/.test(lower)) {
    return compact ? 'V4 Flash' : 'DeepSeek V4 Flash';
  }
  if (/^deepseek-v4\.1-pro|^deepseek-v4-1-pro/.test(lower)) {
    return compact ? 'V4.1 Pro' : 'DeepSeek V4.1 Pro';
  }
  if (/^deepseek-v4-pro/.test(lower)) {
    return compact ? 'V4 Pro' : 'DeepSeek V4 Pro';
  }

  // OpenAI GPT-6 / 5 series
  if (/^gpt-6\.3-astra/.test(lower)) return compact ? '6.3 Astra' : 'GPT-6.3 Astra';
  if (/^gpt-6\.2-sol/.test(lower)) return compact ? '6.2 Sol' : 'GPT-6.2 Sol';
  if (/^gpt-6\.2-astra/.test(lower)) return compact ? '6.2 Astra' : 'GPT-6.2 Astra';
  if (/^gpt-6\.1-sol/.test(lower)) return compact ? '6.1 Sol' : 'GPT-6.1 Sol';
  if (/^gpt-6\.1-terra/.test(lower)) return compact ? '6.1 Terra' : 'GPT-6.1 Terra';

  // Anthropic Claude
  const claudeMatch = base.match(/^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?$/);
  if (claudeMatch) {
    const series = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    if (series === 'Fable') {
      return compact ? 'Fable' : `Claude Fable ${ver}`;
    }
    return compact ? `${series} ${ver}` : `Claude ${series} ${ver}`;
  }
  if (lower.startsWith('claude-fable')) return compact ? 'Fable' : 'Claude Fable';

  // Google Gemini & Antigravity Orchestrator
  if (base === 'gemini-helium' || base === 'gemini-4-helium') {
    return compact ? 'Helium' : 'Gemini Helium';
  }
  const geminiBare = base.match(/^gemini-(neon|carbon|hydrogen|argon)$/);
  if (geminiBare) {
    const codename = geminiBare[1].charAt(0).toUpperCase() + geminiBare[1].slice(1);
    return compact ? codename : `Gemini ${codename}`;
  }
  const gemini4 = base.match(/^gemini-4-(neon|carbon|hydrogen|argon)$/);
  if (gemini4) {
    const codename = gemini4[1].charAt(0).toUpperCase() + gemini4[1].slice(1);
    return compact ? `4 ${codename}` : `Gemini 4 ${codename}`;
  }
  const orchMatch = base.match(/^orchestrator-(neon|carbon|hydrogen|helium)$/);
  if (orchMatch) {
    const codename = orchMatch[1].charAt(0).toUpperCase() + orchMatch[1].slice(1);
    return `Orchestrator (${codename})`;
  }

  // xAI Grok
  const grokMatch = base.match(/^grok-(\d+(?:\.\d+)?)$/);
  if (grokMatch) return `Grok ${grokMatch[1]}`;

  // Kimi
  if (/^kimi-k3\.1-pro/.test(lower)) return compact ? 'K3.1 Pro' : 'Kimi K3.1 Pro';
  if (base === 'kimi-k3.1' || base === 'kimi-k3-1') return compact ? 'K3.1' : 'Kimi K3.1';
  if (base === 'kimi-k3') return compact ? 'K3' : 'Kimi K3';
  if (/^kimi-k2\.8/.test(lower)) return compact ? 'K2.8' : 'Kimi K2.8';
  if (/^kimi-k2\.7-code/.test(lower)) return compact ? 'K2.7 Code' : 'Kimi K2.7 Code';

  // Zhipu GLM
  const glmMatch = base.match(/^glm-(\d+(?:\.\d+)?)(?:-(flash|plus|turbo|prime|air))?$/);
  if (glmMatch) {
    const suffix = glmMatch[2] ? ` ${glmMatch[2].charAt(0).toUpperCase() + glmMatch[2].slice(1)}` : '';
    return `GLM-${glmMatch[1]}${suffix}`;
  }

  // Qwen
  const qwenMatch = base.match(/^qwen-?(\d+(?:\.\d+)?)-(max|plus|flash|turbo)$/);
  if (qwenMatch) {
    const tier = qwenMatch[2].charAt(0).toUpperCase() + qwenMatch[2].slice(1);
    return compact ? `${qwenMatch[1]} ${tier}` : `Qwen ${qwenMatch[1]} ${tier}`;
  }

  // MiniMax (including MiniMax-M4 / M4 Highspeed / M3 / M3.1 Flash)
  const mmMatch = lower.match(/^minimax-m(\d+(?:\.\d+)?)(?:-(highspeed|flash|pro|turbo))?/);
  if (mmMatch) {
    const suffix = mmMatch[2]
      ? ` ${mmMatch[2] === 'highspeed' ? 'Highspeed' : mmMatch[2].charAt(0).toUpperCase() + mmMatch[2].slice(1)}`
      : '';
    return compact ? `M${mmMatch[1]}${suffix}` : `MiniMax M${mmMatch[1]}${suffix}`;
  }

  // MiMo
  const mimoMatch = base.match(/^mimo-v(\d+(?:\.\d+)?)(?:-(pro|flash))?$/);
  if (mimoMatch) {
    const suffix = mimoMatch[2] ? ` ${mimoMatch[2].charAt(0).toUpperCase() + mimoMatch[2].slice(1)}` : '';
    return compact ? `V${mimoMatch[1]}${suffix}` : `MiMo V${mimoMatch[1]}${suffix}`;
  }

  // Generic polished fallback: collapse version digits like `5-6` -> `5.6` when preceded by model series
  return clean
    .replace(/-(20\d{6}|20\d{2}-\d{2}-\d{2})$/, '')
    .split('-')
    .map((part, i) => {
      if (i === 0 && /^gpt$/i.test(part)) return 'GPT';
      if (i === 0 && /^deepseek$/i.test(part)) return 'DeepSeek';
      if (i === 0 && /^glm$/i.test(part)) return 'GLM';
      if (i === 0 && /^minimax$/i.test(part)) return 'MiniMax';
      if (i === 0 && /^mimo$/i.test(part)) return 'MiMo';
      if (/^v\d/i.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ')
    .replace(/\b(\d)\s+(\d)\b/g, '$1.$2');
}

/** Concise 1-word positioning tag for curated flagship models. */
export function modelTagOf(rawId: string): ModelTagId | null {
  const lower = rawId.trim().toLowerCase().replace(/^.*\//, '');
  const base = baseModelFamily(lower);

  if (base === 'gemini-helium' || base === 'gemini-4-helium') return 'new';
  if (lower.startsWith('claude-fable')) return 'creative';
  if (
    /^gpt-6\.3-astra/.test(lower) ||
    base === 'claude-opus-5-6' ||
    base === 'claude-opus-5.6' ||
    /^kimi-k3\.1-pro/.test(lower) ||
    base === 'glm-5.4' ||
    base === 'qwen3.8-max' ||
    base === 'minimax-m4'
  ) {
    return 'flagship';
  }
  if (
    lower.includes('flash') ||
    lower.includes('highspeed') ||
    lower.includes('fast')
  ) {
    return 'fast';
  }
  if (
    /^gpt-6\.2-sol/.test(lower) ||
    base === 'claude-sonnet-5-6' ||
    base === 'claude-sonnet-5.6' ||
    base === 'kimi-k3' ||
    base === 'qwen3.7-plus' ||
    base === 'minimax-m3'
  ) {
    return 'balanced';
  }
  if (
    lower.includes('-pro') ||
    base === 'glm-5.3' ||
    base === 'grok-4.7' ||
    base === 'gemini-4-neon'
  ) {
    return 'deep';
  }
  return null;
}

type SlotMatcher = (lower: string, base: string) => number | null;

function exactOrPrefix(candidates: string[]): SlotMatcher {
  return (lower, base) => {
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (lower === c) return i * 2;
      if (base === c || lower.startsWith(`${c}-`)) return i * 2 + 1;
    }
    return null;
  };
}

const VENDOR_SLOTS: Record<string, { cap: number; slots?: SlotMatcher[]; orderedPool?: string[] }> = {
  deepseek: {
    cap: 2,
    slots: [
      exactOrPrefix(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214', 'deepseek-v4-1-flash', 'deepseek-v4-flash', 'deepseek-flash']),
      exactOrPrefix(['deepseek-v4.1-pro', 'deepseek-v4-1-pro', 'deepseek-v4-pro']),
    ],
  },
  openai: {
    cap: 2,
    slots: [
      (lower, base) =>
        (lower === 'gpt-6.3-astra' ? 0 : base === 'gpt-6.3-astra' && !lower.includes('mini') && !lower.includes('nano') ? 1 : null),
      exactOrPrefix(['gpt-6.2-sol']),
    ],
    orderedPool: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4'],
  },
  anthropic: {
    cap: 3,
    slots: [
      exactOrPrefix(['claude-opus-5-6', 'claude-opus-5.6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6']),
      exactOrPrefix(['claude-sonnet-5-6', 'claude-sonnet-5.6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5']),
      exactOrPrefix(['claude-fable-5-2', 'claude-fable-5.2', 'claude-fable-5-1', 'claude-fable-5.1', 'claude-fable-5']),
    ],
  },
  gemini: {
    cap: 2,
    slots: [
      exactOrPrefix(['gemini-helium', 'gemini-4-helium']),
      exactOrPrefix(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-3.5-flash', 'gemini-3.1-pro', 'gemini-2.5-pro', 'gemini-2.5-flash']),
    ],
  },
  grok: {
    cap: 2,
    slots: [
      exactOrPrefix(['grok-4.7']),
      exactOrPrefix(['grok-4.6', 'grok-4.5', 'grok-4.3']),
    ],
  },
  kimi: {
    cap: 2,
    slots: [
      exactOrPrefix(['kimi-k3.1-pro', 'kimi-k3.1', 'kimi-k3-1']),
      exactOrPrefix(['kimi-k3', 'kimi-k2.8', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5']),
    ],
  },
  zhipu: {
    cap: 2,
    orderedPool: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1', 'glm-5', 'glm-4.7', 'glm-4.6'],
  },
  qwen: {
    cap: 2,
    orderedPool: ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3.7-max', 'qwen3.7-flash', 'qwen3.6-plus'],
  },
  minimax: {
    cap: 2,
    orderedPool: ['minimax-m4', 'minimax-m4-highspeed', 'minimax-m4-flash', 'minimax-m3', 'minimax-m3.1-flash', 'minimax-m2.7', 'minimax-m2.5'],
  },
  mimo: {
    cap: 2,
    orderedPool: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.5-pro', 'mimo-v2.5'],
  },
};

function parseVersionNumbers(id: string): number[] {
  const matches = id.toLowerCase().match(/\d+(?:\.\d+)?/g);
  if (!matches) return [];
  return matches.flatMap((m) => m.split('.').map((n) => Number.parseInt(n, 10) || 0));
}

function compareVersionsDesc(a: string, b: string): number {
  const va = parseVersionNumbers(a);
  const vb = parseVersionNumbers(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff !== 0) return diff;
  }
  // Prefer bare canonical IDs over suffixed variants of the same version
  if (a.length !== b.length) return a.length - b.length;
  return a.localeCompare(b);
}

/** Picks up to the vendor's curated cap (3 for Claude, 2 for all other vendors) from an available ID list. */
export function curateVendorModels(vendorId: string, rawIds: string[]): string[] {
  if (rawIds.length === 0) return [];
  const rule = VENDOR_SLOTS[vendorId] ?? { cap: 2 };
  const cap = rule.cap;

  const picked: string[] = [];
  const usedFamilies = new Set<string>();

  const take = (id: string) => {
    const fam = baseModelFamily(id);
    if (picked.includes(id) || usedFamilies.has(fam)) return;
    picked.push(id);
    usedFamilies.add(fam);
  };

  if (rule.slots) {
    for (const matcher of rule.slots) {
      if (picked.length >= cap) break;
      let best: { id: string; score: number } | null = null;
      for (const id of rawIds) {
        const lower = id.toLowerCase().replace(/^.*\//, '');
        const fam = baseModelFamily(lower);
        if (usedFamilies.has(fam)) continue;
        const score = matcher(lower, fam);
        if (score === null) continue;
        if (
          !best ||
          score < best.score ||
          (score === best.score && id.length < best.id.length)
        ) {
          best = { id, score };
        }
      }
      if (best) take(best.id);
    }
  }

  if (picked.length < cap && rule.orderedPool) {
    for (const target of rule.orderedPool) {
      if (picked.length >= cap) break;
      const exact = rawIds.find((id) => id.toLowerCase().replace(/^.*\//, '') === target);
      if (exact) {
        take(exact);
        continue;
      }
      const byBase = rawIds
        .filter((id) => baseModelFamily(id) === target)
        .sort((a, b) => a.length - b.length)[0];
      if (byBase) take(byBase);
    }
  }

  if (picked.length < cap) {
    const remaining = [...rawIds]
      .filter((id) => {
        const lower = id.toLowerCase();
        return !usedFamilies.has(baseModelFamily(lower)) && !lower.includes('codex');
      })
      .sort((a, b) => {
        const aMini = /mini|nano|lite|haiku/i.test(a) ? 1 : 0;
        const bMini = /mini|nano|lite|haiku/i.test(b) ? 1 : 0;
        if (aMini !== bMini) return aMini - bMini;
        return compareVersionsDesc(a, b);
      });
    for (const id of remaining) {
      if (picked.length >= cap) break;
      take(id);
    }
  }

  return picked;
}

/** Curates and groups flat model IDs into ordered vendor sections for legacy curated views. */
export function groupCuratedModels(models: string[]): CuratedVendorGroup[] {
  const byVendor = new Map<string, string[]>();
  for (const id of models) {
    if (!id.trim()) continue;
    const v = vendorOf(id).id;
    const bucket = byVendor.get(v) ?? [];
    bucket.push(id);
    byVendor.set(v, bucket);
  }

  const groups: CuratedVendorGroup[] = [];
  const sortedVendors = [...byVendor.keys()].sort(
    (a, b) => (VENDOR_RANK[a] ?? 99) - (VENDOR_RANK[b] ?? 99),
  );

  for (const vendorId of sortedVendors) {
    const curated = curateVendorModels(vendorId, byVendor.get(vendorId) ?? []);
    if (curated.length === 0) continue;
    const meta = brandOf(vendorId);
    groups.push({
      vendorId,
      vendorName: meta.name || 'Models',
      logo: meta.logo,
      models: curated,
    });
  }
  return groups;
}

/**
 * Groups ALL available models by vendor without dropping non-flagship variants,
 * pinning flagship models at the top of each vendor group and supporting instant search.
 */
export function groupAllVendorModels(
  models: readonly string[],
  opts?: {
    query?: string;
    recommended?: readonly string[];
    preferredVendor?: string | null;
  },
): CuratedVendorGroup[] {
  const q = (opts?.query ?? '').trim().toLowerCase();
  const recommendedSet = new Set(opts?.recommended ?? []);
  const seen = new Set<string>();
  const byVendor = new Map<string, string[]>();

  for (const raw of models) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const v = vendorOf(id).id;
    const bucket = byVendor.get(v) ?? [];
    bucket.push(id);
    byVendor.set(v, bucket);
  }

  const preferredVendor = opts?.preferredVendor ?? null;
  const sortedVendors = [...byVendor.keys()].sort((a, b) => {
    if (preferredVendor) {
      if (a === preferredVendor && b !== preferredVendor) return -1;
      if (b === preferredVendor && a !== preferredVendor) return 1;
    }
    return (VENDOR_RANK[a] ?? 99) - (VENDOR_RANK[b] ?? 99);
  });

  const groups: CuratedVendorGroup[] = [];
  for (const vendorId of sortedVendors) {
    const rawList = byVendor.get(vendorId) ?? [];
    if (rawList.length === 0) continue;
    const meta = brandOf(vendorId);
    const vendorName = meta.name || (vendorId === 'other' ? 'Other' : vendorId);

    // Pin flagships at top of this vendor group (preserving explicit backend recommended list or local flagship curation)
    const explicitTop = rawList.filter((id) => recommendedSet.has(id));
    const localTop = explicitTop.length > 0 ? explicitTop : curateVendorModels(vendorId, rawList);
    const topSet = new Set(localTop);

    const rest = rawList
      .filter((id) => !topSet.has(id))
      .sort((a, b) => {
        const aMini = /mini|nano|lite|haiku/i.test(a) ? 1 : 0;
        const bMini = /mini|nano|lite|haiku/i.test(b) ? 1 : 0;
        if (aMini !== bMini) return aMini - bMini;
        return compareVersionsDesc(a, b);
      });

    const ordered = [...localTop, ...rest].filter((id) => {
      if (!q) return true;
      const fullLabel = canonicalModelLabel(id).toLowerCase();
      const shortLabel = canonicalModelLabel(id, { compact: true }).toLowerCase();
      return (
        id.toLowerCase().includes(q) ||
        fullLabel.includes(q) ||
        shortLabel.includes(q) ||
        vendorName.toLowerCase().includes(q) ||
        vendorId.toLowerCase().includes(q)
      );
    });

    if (ordered.length === 0) continue;
    groups.push({
      vendorId,
      vendorName,
      logo: meta.logo,
      models: ordered,
    });
  }

  return groups;
}

/** Curates a Model Plaza group's model rows so each vendor inside the group shows only its top 2 (or 3 for Claude) flagships. */
export function curatePlazaModels<T extends Pick<ModelPlazaModel, 'name'>>(
  models: T[],
  groupPlatform?: string,
): T[] {
  if (models.length <= 1) return models;
  const byName = new Map<string, T>();
  const byVendor = new Map<string, string[]>();

  for (const m of models) {
    if (!m.name) continue;
    if (!byName.has(m.name)) byName.set(m.name, m);
    const detected = vendorOf(m.name).id;
    const v = detected !== 'other' ? detected : (groupPlatform?.toLowerCase() || 'other');
    const list = byVendor.get(v) ?? [];
    list.push(m.name);
    byVendor.set(v, list);
  }

  const sortedVendors = [...byVendor.keys()].sort(
    (a, b) => (VENDOR_RANK[a] ?? 99) - (VENDOR_RANK[b] ?? 99),
  );
  const out: T[] = [];
  for (const v of sortedVendors) {
    const picked = curateVendorModels(v, byVendor.get(v) ?? []);
    for (const id of picked) {
      const item = byName.get(id);
      if (item) out.push(item);
    }
  }
  return out.length > 0 ? out : models.slice(0, 2);
}
