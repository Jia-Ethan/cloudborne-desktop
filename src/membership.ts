import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { MembershipTierPerks, UserMembershipInfo, UserMembershipTierInfo } from './api';

export type TierCode = 'L0' | 'L1' | 'L2' | 'L3';

const TIER_RANK: Record<string, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };

export function normalizeTierCode(code?: string | null): TierCode {
  if (code === 'L1' || code === 'L2' || code === 'L3') return code;
  return 'L0';
}

export function tierRank(code?: string | null): number {
  return TIER_RANK[normalizeTierCode(code)] ?? 0;
}

export function isHighTierCode(code?: string | null): boolean {
  const c = normalizeTierCode(code);
  return c === 'L1' || c === 'L2' || c === 'L3';
}

export function isMembershipActive(m: UserMembershipInfo | null | undefined): m is UserMembershipInfo {
  return Boolean(m && m.enabled && !m.shadow_mode && m.eligible);
}

/** Strict L0 non-regression default perks matrix matching Relay v202. */
const DEFAULT_PERKS: Record<TierCode, MembershipTierPerks> = {
  L0: {
    max_notify_emails: 3,
    max_agent_pats: 10,
    max_webhook_channels: 0,
    daily_spend_alert_enabled: false,
    usage_history_days: 7,
    usage_export_csv: false,
    monthly_statement_export: false,
    custom_identity_mode: 'none',
    early_access_groups: false,
    batch_image_auto_unlock: false,
    invite_link_limit: 0,
    priority_support: 'standard',
    promotion_concurrency_bonus: 0,
    max_omni_keys: 0,
    omni_key_external_allowed: false,
  },
  L1: {
    max_notify_emails: 5,
    max_agent_pats: 15,
    max_webhook_channels: 0,
    daily_spend_alert_enabled: false,
    usage_history_days: 30,
    usage_export_csv: false,
    monthly_statement_export: false,
    custom_identity_mode: 'welcome',
    early_access_groups: true,
    batch_image_auto_unlock: false,
    invite_link_limit: 0,
    priority_support: 'standard',
    promotion_concurrency_bonus: 0,
    max_omni_keys: 0,
    omni_key_external_allowed: false,
  },
  L2: {
    max_notify_emails: 8,
    max_agent_pats: 25,
    max_webhook_channels: 1,
    daily_spend_alert_enabled: false,
    usage_history_days: 30,
    usage_export_csv: true,
    monthly_statement_export: false,
    custom_identity_mode: 'preset',
    early_access_groups: true,
    batch_image_auto_unlock: true,
    invite_link_limit: 2,
    priority_support: 'priority',
    promotion_concurrency_bonus: 0,
    max_omni_keys: 1,
    omni_key_external_allowed: false,
  },
  L3: {
    max_notify_emails: 12,
    max_agent_pats: 50,
    max_webhook_channels: 3,
    daily_spend_alert_enabled: true,
    usage_history_days: 90,
    usage_export_csv: true,
    monthly_statement_export: true,
    custom_identity_mode: 'custom',
    early_access_groups: true,
    batch_image_auto_unlock: true,
    invite_link_limit: 5,
    priority_support: 'concierge',
    promotion_concurrency_bonus: 0,
    max_omni_keys: 3,
    omni_key_external_allowed: true,
  },
};

export function getOmniKeyEntitlement(
  m: UserMembershipInfo | null | undefined,
  role?: string,
): { tier: TierCode; maxKeys: number; externalAllowed: boolean } {
  if (
    role === 'admin' ||
    m?.ineligible_reason === 'non_user_role' ||
    m?.ineligible_reason === 'high_concurrency_vip' ||
    m?.ineligible_reason === 'locked' ||
    m?.ineligible_reason === 'admin'
  ) {
    return { tier: 'L3', maxKeys: m?.perks?.max_omni_keys ?? 3, externalAllowed: m?.perks?.omni_key_external_allowed ?? true };
  }
  const tier = isMembershipActive(m) ? normalizeTierCode(m.current_tier?.code) : 'L0';
  const perks = getEffectiveUserPerks(m, role);
  const defaultMax = tier === 'L3' ? 3 : tier === 'L2' ? 1 : 0;
  const defaultExt = tier === 'L3';
  return {
    tier,
    maxKeys: perks.max_omni_keys ?? defaultMax,
    externalAllowed: perks.omni_key_external_allowed ?? defaultExt,
  };
}

export const CANONICAL_TIERS: UserMembershipTierInfo[] = [
  { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 100, perks: DEFAULT_PERKS.L0 },
  { code: 'L1', name: '烟青', name_en: 'Celadon Mist', min_recharge_cny: 500, discount_percent: 95, perks: DEFAULT_PERKS.L1 },
  { code: 'L2', name: '黛蓝', name_en: 'Indigo Silk', min_recharge_cny: 2000, discount_percent: 90, perks: DEFAULT_PERKS.L2 },
  { code: 'L3', name: '墨玉', name_en: 'Obsidian Jade', min_recharge_cny: 10000, discount_percent: 85, perks: DEFAULT_PERKS.L3 },
];

export type SpecialMemberBadgeKind = 'admin' | 'vip' | 'partner' | null;

/**
 * True whenever the Song-Dynasty 3D Membership Card should be displayed — including
 * regular L0–L3 users as well as Admin (`non_user_role`), High-Concurrency VIP (`locked`), and Partner accounts.
 */
export function canDisplayMembershipCard(
  m: UserMembershipInfo | null | undefined,
  role?: string,
): m is UserMembershipInfo {
  if (!m || !m.enabled || m.shadow_mode) return false;
  if (m.eligible) return true;
  if (role === 'admin') return true;
  return (
    m.ineligible_reason === 'non_user_role' ||
    m.ineligible_reason === 'high_concurrency_vip' ||
    m.ineligible_reason === 'locked' ||
    m.ineligible_reason === 'partner' ||
    m.ineligible_reason === 'admin'
  );
}

export function resolveDisplayMembership(
  m: UserMembershipInfo | null | undefined,
  role?: string,
): {
  effectiveCode: TierCode;
  tiers: UserMembershipTierInfo[];
  specialBadge: SpecialMemberBadgeKind;
  unlockAllPreviews: boolean;
} {
  if (!m) {
    return { effectiveCode: 'L0', tiers: CANONICAL_TIERS, specialBadge: null, unlockAllPreviews: false };
  }
  const rawTiers =
    m.tiers && m.tiers.length > 0
      ? [...m.tiers].sort((a, b) => a.min_recharge_cny - b.min_recharge_cny)
      : CANONICAL_TIERS;
  const fullPreviewTiers = CANONICAL_TIERS.map(
    (canon) => rawTiers.find((t) => normalizeTierCode(t.code) === canon.code) ?? canon,
  );

  if (m.eligible) {
    return {
      effectiveCode: normalizeTierCode(m.current_tier?.code),
      tiers: rawTiers,
      specialBadge: null,
      unlockAllPreviews: false,
    };
  }

  const rawCode = normalizeTierCode(m.current_tier?.code);
  if (role === 'admin' || m.ineligible_reason === 'non_user_role' || m.ineligible_reason === 'admin') {
    return {
      effectiveCode: tierRank(rawCode) > 0 ? rawCode : 'L3',
      tiers: fullPreviewTiers,
      specialBadge: 'admin',
      unlockAllPreviews: true,
    };
  }
  if (m.ineligible_reason === 'high_concurrency_vip' || m.ineligible_reason === 'locked') {
    return {
      effectiveCode: tierRank(rawCode) > 0 ? rawCode : 'L3',
      tiers: fullPreviewTiers,
      specialBadge: 'vip',
      unlockAllPreviews: true,
    };
  }
  if (m.ineligible_reason === 'partner') {
    return {
      effectiveCode: tierRank(rawCode) > 0 ? rawCode : 'L2',
      tiers: fullPreviewTiers,
      specialBadge: 'partner',
      unlockAllPreviews: true,
    };
  }
  return {
    effectiveCode: rawCode,
    tiers: rawTiers,
    specialBadge: null,
    unlockAllPreviews: false,
  };
}

export function getActiveCardDiscountPercent(m: UserMembershipInfo | null | undefined): number {
  return m?.current_tier?.discount_percent ?? 100;
}

export function getEffectiveUserPerks(m: UserMembershipInfo | null | undefined, role?: string): MembershipTierPerks {
  if (!m) return role === 'admin' ? DEFAULT_PERKS.L3 : DEFAULT_PERKS.L0;
  if (m.perks) return m.perks;
  if (
    role === 'admin' ||
    m.ineligible_reason === 'non_user_role' ||
    m.ineligible_reason === 'high_concurrency_vip' ||
    m.ineligible_reason === 'locked'
  ) {
    return DEFAULT_PERKS.L3;
  }
  if (!isMembershipActive(m)) return DEFAULT_PERKS.L0;
  const code = normalizeTierCode(m.current_tier?.code);
  return m.current_tier?.perks ?? DEFAULT_PERKS[code];
}

export function getTierPerks(tier: UserMembershipTierInfo | undefined): MembershipTierPerks {
  const code = normalizeTierCode(tier?.code);
  return tier?.perks ?? DEFAULT_PERKS[code];
}

export function getTierDisplayName(tier: { code?: string; name?: string; name_en?: string } | undefined, zh: boolean): string {
  const code = normalizeTierCode(tier?.code);
  if (zh) {
    if (tier?.name?.trim()) return tier.name.trim();
    return { L0: '云白', L1: '烟青', L2: '黛蓝', L3: '墨玉' }[code];
  }
  if (tier?.name_en?.trim()) return tier.name_en.trim();
  return { L0: 'Cloud White', L1: 'Celadon Mist', L2: 'Indigo Silk', L3: 'Obsidian Jade' }[code];
}

export function getTierSealChar(code?: string | null, zh = true): string {
  const c = normalizeTierCode(code);
  if (zh) return { L0: '云', L1: '烟', L2: '黛', L3: '墨' }[c];
  return c;
}

function parseNonNegativeDecimal(value: number): { digits: bigint; scale: number } | null {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value === 0) return { digits: 0n, scale: 0 };
  const [mantissa, expPart] = value.toString().toLowerCase().split('e');
  const exponent = expPart ? parseInt(expPart, 10) : 0;
  const [intPart, fracPart = ''] = mantissa.split('.');
  const rawDigits = `${intPart}${fracPart}`.replace(/^0+/, '') || '0';
  const scale = fracPart.length - exponent;
  if (scale >= 0) return { digits: BigInt(rawDigits), scale };
  return { digits: BigInt(rawDigits) * 10n ** BigInt(-scale), scale: 0 };
}

function roundDecimalToScale(digits: bigint, scale: number, targetScale: number): number {
  if (digits === 0n) return 0;
  if (scale <= targetScale) {
    const padded = digits * 10n ** BigInt(targetScale - scale);
    return Number(padded) / 10 ** targetScale;
  }
  const drop = scale - targetScale;
  const divisor = 10n ** BigInt(drop);
  const quotient = digits / divisor;
  const remainder = digits % divisor;
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;
  return Number(rounded) / 10 ** targetScale;
}

/**
 * Formats Relay's payable `discount_percent` (100 = full price / no discount;
 * e.g. 95 -> "95折" / "5% off", 90 -> "9折" / "10% off", 85 -> "85折" / "15% off",
 * 5 -> "0.5折" / "95% off", 92.25 -> "9.225折" / "7.75% off").
 */
export function formatMembershipDiscount(discountPercent: number, zh: boolean): string {
  if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent >= 100) return '';
  if (zh) {
    if (discountPercent >= 10 && discountPercent % 10 === 0) {
      return `${discountPercent / 10}折`;
    }
    if (discountPercent >= 10 && Number.isInteger(discountPercent)) {
      return `${discountPercent}折`;
    }
    const parsed = parseNonNegativeDecimal(discountPercent);
    if (!parsed) return '';
    const scaled = roundDecimalToScale(parsed.digits, parsed.scale + 1, 6);
    return `${Number(scaled.toFixed(6))}折`;
  }
  const parsed = parseNonNegativeDecimal(discountPercent);
  if (!parsed) return '';
  const hundred = 100n * 10n ** BigInt(parsed.scale);
  const offDigits = hundred - parsed.digits;
  if (offDigits <= 0n) return '';
  const off = roundDecimalToScale(offDigits, parsed.scale, 4);
  return `${Number(off.toFixed(4))}% off`;
}

export interface EffectiveMemberIdentity {
  displayName: string;
  sealChar: string;
  isCustomized: boolean;
}

export function getEffectiveMemberIdentity(
  m: UserMembershipInfo | null | undefined,
  zh: boolean,
): EffectiveMemberIdentity {
  const code = normalizeTierCode(m?.current_tier?.code);
  return {
    displayName: getTierDisplayName(m?.current_tier, zh),
    sealChar: getTierSealChar(code, zh),
    isCustomized: false,
  };
}

/** Exact cent-ceiling gap computed purely in 8dp BigInt units (matches Go shopspring/decimal). */
export function ceilGapCny(targetCny: number, currentCny: number): number {
  return ceilGapFromMicro8(toMicro8(targetCny), toMicro8(currentCny));
}

function ceilGapFromMicro8(target8: bigint, current8: bigint): number {
  if (target8 <= current8) return 0;
  const diff8 = target8 - current8;
  // 1 cent = 10^6 micro8 units; exact ceiling division ensures any strictly positive diff >= 0.01 CNY.
  const diffCents = (diff8 + 999_999n) / 1_000_000n;
  return Number(diffCents) / 100;
}

/** Scale to 8 decimal places as BigInt (matching Go shopspring/decimal exact comparison). */
function toMicro8(n: number): bigint {
  if (!Number.isFinite(n) || n <= 0) return 0n;
  return BigInt(Math.round(n * 1e8));
}

export interface RechargeMembershipProjection {
  currentTier: UserMembershipTierInfo;
  projectedTier: UserMembershipTierInfo;
  willUpgradeTier: boolean;
  projectedRecharge: number;
  nextTierAfterRecharge: UserMembershipTierInfo | null;
  remainingToNextTier: number | null;
  additionalConcurrency: number;
  basePercent: number;
  deltaPercent: number;
}

export function projectMembershipAfterRecharge(
  m: UserMembershipInfo,
  addCny: number,
): RechargeMembershipProjection {
  const tiers = [...(m.tiers ?? [])].sort((a, b) => a.min_recharge_cny - b.min_recharge_cny);
  const current = m.current_tier;
  const safeAdd = Number.isFinite(addCny) && addCny > 0 ? addCny : 0;
  const current8 = toMicro8(m.qualified_recharge_total);
  const projected8 = current8 + toMicro8(safeAdd);
  const projectedRecharge = Number(projected8) / 1e8;

  let projectedTier = current;
  for (const t of tiers) {
    if (projected8 >= toMicro8(t.min_recharge_cny) && tierRank(t.code) >= tierRank(projectedTier.code)) {
      projectedTier = t;
    }
  }

  const willUpgradeTier = tierRank(projectedTier.code) > tierRank(current.code);
  const nextTierAfterRecharge = tiers.find((t) => tierRank(t.code) > tierRank(projectedTier.code)) ?? null;
  const remainingToNextTier = nextTierAfterRecharge
    ? ceilGapFromMicro8(toMicro8(nextTierAfterRecharge.min_recharge_cny), projected8)
    : null;

  // Step concurrency + promotion concurrency bonus across newly crossed tiers
  let additionalConcurrency = 0;
  if (m.concurrency_step_cny > 0 && safeAdd > 0) {
    const step8 = toMicro8(m.concurrency_step_cny);
    if (step8 > 0n) {
      additionalConcurrency += Number(projected8 / step8 - current8 / step8);
    }
  }
  if (willUpgradeTier) {
    for (const t of tiers) {
      if (tierRank(t.code) > tierRank(current.code) && tierRank(t.code) <= tierRank(projectedTier.code)) {
        additionalConcurrency += t.promotion_concurrency_bonus ?? t.perks?.promotion_concurrency_bonus ?? 0;
      }
    }
  }

  let basePercent = 100;
  let deltaPercent = 0;
  if (m.next_tier) {
    const denom = Math.max(1, willUpgradeTier ? projectedTier.min_recharge_cny : m.next_tier.min_recharge_cny);
    const baseCap = m.qualified_recharge_total < denom ? 99 : 100;
    const rawBase = Math.max(0, Math.min(baseCap, Math.floor((m.qualified_recharge_total / denom) * 100)));
    const projCap = willUpgradeTier ? 100 : remainingToNextTier && remainingToNextTier > 0 ? 99 : 100;
    const rawProj = willUpgradeTier
      ? 100
      : Math.max(rawBase, Math.min(projCap, Math.floor((projectedRecharge / denom) * 100)));
    basePercent = rawBase;
    deltaPercent = Math.max(0, rawProj - rawBase);
  }

  return {
    currentTier: current,
    projectedTier,
    willUpgradeTier,
    projectedRecharge,
    nextTierAfterRecharge,
    remainingToNextTier,
    additionalConcurrency: Math.max(0, additionalConcurrency),
    basePercent,
    deltaPercent,
  };
}

export function tenureDays(memberSince?: string | null, now = new Date()): number | null {
  if (!memberSince) return null;
  const d = new Date(memberSince);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(1, Math.floor((now.getTime() - d.getTime()) / 86_400_000) + 1);
}

const WELCOME_LINES: Record<'L1' | 'L2' | 'L3', { zh: string[]; en: string[] }> = {
  L1: {
    zh: [
      '烟青初霁，{name}，今日专属通道与优惠费率已就绪。',
      '清风入案，{name}，愿你今天的每一次调用都顺手流畅。',
      '瓷釉温润，{name}，欢迎回到栖云桌面工作台。',
    ],
    en: [
      'Celadon Mist shines today, {name} — your member rates and channels are active.',
      'Welcome back, {name}. Everything is tuned and ready for your session.',
    ],
  },
  L2: {
    zh: [
      '黛蓝如墨，{name}，专属高速通道与 CSV 账单导出已为你开启。',
      '云深不知处，{name}，今日继续从容创作。',
      '青靛生辉，{name}，你的黛蓝礼遇已全线生效。',
    ],
    en: [
      'Indigo Silk welcomes you back, {name} — exclusive channels and CSV exports are ready.',
      'Good to see you, {name}. Your Indigo tier perks are live across all endpoints.',
    ],
  },
  L3: {
    zh: [
      '墨玉生辉，{name}，全站尊享通道、90 天账单与签账额度为你常驻。',
      '玄墨鎏金，{name}，欢迎归案，愿今日灵感与算力皆丰沛。',
      '玉润无声，{name}，尊享并发与全线专属模型已为你就位。',
    ],
    en: [
      'Obsidian Jade greets you, {name} — all exclusive channels and 90-day statements are ready.',
      'Welcome back, {name}. Your top-tier concierge privileges are active.',
    ],
  },
};

export function getDailyWelcomeText(code: TierCode, name: string, zh: boolean, dayStamp: string): string {
  if (code === 'L0') return '';
  const pool = WELCOME_LINES[code][zh ? 'zh' : 'en'];
  let hash = 0;
  for (let i = 0; i < dayStamp.length; i++) hash = (hash * 31 + dayStamp.charCodeAt(i)) | 0;
  const line = pool[Math.abs(hash) % pool.length];
  return line.replace('{name}', name);
}

export interface TierTiltProfile {
  maxTiltDeg: number;
  maxTiltXDeg: number;
  maxTiltYDeg: number;
  parallaxPx: number;
  shadowPx: number;
  stiffness: number;
  damping: number;
  ease: number;
}

export const TIER_TILT_PROFILES: Record<TierCode, TierTiltProfile> = {
  L0: { maxTiltDeg: 2.2, maxTiltXDeg: 2.2, maxTiltYDeg: 1.5, parallaxPx: 3.5, shadowPx: 7, stiffness: 95, damping: 24, ease: 0.1 },
  L1: { maxTiltDeg: 4.6, maxTiltXDeg: 4.6, maxTiltYDeg: 3.1, parallaxPx: 13, shadowPx: 14, stiffness: 112, damping: 15, ease: 0.13 },
  L2: { maxTiltDeg: 4.4, maxTiltXDeg: 4.4, maxTiltYDeg: 3.0, parallaxPx: 8, shadowPx: 13, stiffness: 142, damping: 20, ease: 0.15 },
  L3: { maxTiltDeg: 5.0, maxTiltXDeg: 5.0, maxTiltYDeg: 3.4, parallaxPx: 19, shadowPx: 18, stiffness: 116, damping: 19, ease: 0.12 },
};

const REST_MX = 72;
const REST_MY = 26;

/** Smooth 240Hz sub-stepped spring 3D card tilt + pointer optical & parallax driver. */
export function useCardTilt(
  options:
    | number
    | {
        maxTiltDeg?: number;
        maxTiltXDeg?: number;
        maxTiltYDeg?: number;
        parallaxPx?: number;
        shadowPx?: number;
        stiffness?: number;
        damping?: number;
        ease?: number;
        suppressTilt?: boolean;
        disabled?: boolean;
      } = 4.2,
) {
  const maxTiltXDeg =
    typeof options === 'number' ? options : (options.maxTiltXDeg ?? options.maxTiltDeg ?? 3.2);
  const maxTiltYDeg =
    typeof options === 'number' ? options : (options.maxTiltYDeg ?? options.maxTiltDeg ?? 3.2);
  const parallaxPx = typeof options === 'number' ? 4.5 : (options.parallaxPx ?? 4.5);
  const shadowPx = typeof options === 'number' ? 12 : (options.shadowPx ?? 12);
  const stiffness = typeof options === 'number' ? 135 : (options.stiffness ?? 135);
  const damping = typeof options === 'number' ? 20 : (options.damping ?? 20);
  const suppressTilt = typeof options === 'number' ? false : Boolean(options.suppressTilt);
  const disabled = typeof options === 'number' ? false : Boolean(options.disabled);

  const [style, setStyle] = useState<CSSProperties>({});
  const [tilting, setTilting] = useState(false);
  const raf = useRef<number | null>(null);
  const lastTs = useRef<number>(0);
  const target = useRef({ rx: 0, ry: 0, mx: REST_MX, my: REST_MY, foil: 128, active: 0 });
  const current = useRef({ rx: 0, vrx: 0, ry: 0, vry: 0, mx: REST_MX, my: REST_MY, foil: 128, active: 0 });
  const params = useRef({ maxTiltXDeg, maxTiltYDeg, parallaxPx, shadowPx, stiffness, damping, suppressTilt });
  params.current = { maxTiltXDeg, maxTiltYDeg, parallaxPx, shadowPx, stiffness, damping, suppressTilt };

  const reduced = () =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  const tick = useCallback((ts: number) => {
    const c = current.current;
    const t = target.current;
    const p = params.current;
    const dt = Math.min(0.05, lastTs.current ? (ts - lastTs.current) / 1000 : 1 / 60);
    lastTs.current = ts;

    const sub = Math.max(1, Math.ceil(dt * 240));
    const h = dt / sub;
    const tgtRx = p.suppressTilt ? 0 : t.rx;
    const tgtRy = p.suppressTilt ? 0 : t.ry;
    for (let i = 0; i < sub; i++) {
      c.vrx += ((tgtRx - c.rx) * p.stiffness - c.vrx * p.damping) * h;
      c.rx += c.vrx * h;
      c.vry += ((tgtRy - c.ry) * p.stiffness - c.vry * p.damping) * h;
      c.ry += c.vry * h;
    }

    const follow = 1 - Math.exp(-12 * dt);
    const fade = 1 - Math.exp(-9 * dt);
    c.mx += (t.mx - c.mx) * follow;
    c.my += (t.my - c.my) * follow;
    c.foil += (t.foil - c.foil) * follow;
    c.active += (t.active - c.active) * fade;

    const nx = c.mx / 100;
    const ny = c.my / 100;
    const normX = (nx - 0.5) * 2;
    const normY = (ny - 0.5) * 2;
    const pxOff = -normX * p.parallaxPx * (0.2 + c.active * 0.8);
    const pyOff = -normY * p.parallaxPx * (0.2 + c.active * 0.8);
    const sxOff = p.suppressTilt ? 0 : -normX * p.shadowPx * c.active;
    const syOff = p.suppressTilt ? 0 : -normY * p.shadowPx * 0.7 * c.active;
    const lightAngle = (Math.atan2(0.5 - ny, 0.5 - nx) * 180) / Math.PI + 90;

    setStyle({
      ['--cb-tilt-rx' as string]: `${(p.suppressTilt ? 0 : c.rx).toFixed(3)}deg`,
      ['--cb-tilt-ry' as string]: `${(p.suppressTilt ? 0 : c.ry).toFixed(3)}deg`,
      ['--cb-mx' as string]: `${c.mx.toFixed(2)}%`,
      ['--cb-my' as string]: `${c.my.toFixed(2)}%`,
      ['--cb-nx' as string]: nx.toFixed(3),
      ['--cb-ny' as string]: ny.toFixed(3),
      ['--cb-px' as string]: `${(p.suppressTilt ? pxOff * 0.25 : pxOff).toFixed(2)}px`,
      ['--cb-py' as string]: `${(p.suppressTilt ? pyOff * 0.25 : pyOff).toFixed(2)}px`,
      ['--cb-sx' as string]: `${sxOff.toFixed(2)}px`,
      ['--cb-sy' as string]: `${syOff.toFixed(2)}px`,
      ['--cb-tilt-active' as string]: c.active.toFixed(3),
      ['--cb-light-angle' as string]: `${lightAngle.toFixed(1)}deg`,
      ['--cb-foil-angle' as string]: `${c.foil.toFixed(1)}deg`,
    });

    const settled =
      Math.abs(tgtRx - c.rx) < 0.01 &&
      Math.abs(tgtRy - c.ry) < 0.01 &&
      Math.abs(c.vrx) < 0.02 &&
      Math.abs(c.vry) < 0.02 &&
      Math.abs(t.mx - c.mx) < 0.05 &&
      Math.abs(t.my - c.my) < 0.05 &&
      Math.abs(t.active - c.active) < 0.006;
    if (!settled) {
      raf.current = requestAnimationFrame(tick);
    } else {
      raf.current = null;
      lastTs.current = 0;
    }
  }, []);

  const kick = useCallback(() => {
    if (raf.current === null && typeof requestAnimationFrame === 'function') {
      raf.current = requestAnimationFrame(tick);
    }
  }, [tick]);

  useEffect(
    () => () => {
      if (raf.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf.current);
      }
    },
    [],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (disabled || reduced() || e.pointerType === 'touch') return;
      const r = e.currentTarget.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const px = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const py = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
      const p = params.current;
      target.current = {
        rx: p.suppressTilt ? 0 : (0.5 - py) * p.maxTiltXDeg * 2,
        ry: p.suppressTilt ? 0 : (px - 0.5) * p.maxTiltYDeg * 2,
        mx: px * 100,
        my: py * 100,
        foil: 90 + px * 80 + (py - 0.5) * 35,
        active: 1,
      };
      setTilting(true);
      kick();
    },
    [disabled, kick],
  );

  const onPointerLeave = useCallback(() => {
    target.current = { rx: 0, ry: 0, mx: REST_MX, my: REST_MY, foil: 128, active: 0 };
    setTilting(false);
    kick();
  }, [kick]);

  useEffect(() => {
    if (disabled) onPointerLeave();
  }, [disabled, onPointerLeave]);

  useEffect(() => {
    if (suppressTilt) {
      target.current.rx = 0;
      target.current.ry = 0;
      kick();
    }
  }, [suppressTilt, kick]);

  return { style, tilting, onPointerEnter: onPointerMove, onPointerMove, onPointerLeave };
}
