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
  },
};

export function getEffectiveUserPerks(m: UserMembershipInfo | null | undefined): MembershipTierPerks {
  if (!m) return DEFAULT_PERKS.L0;
  if (m.perks) return m.perks;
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
  const fallbackName = getTierDisplayName(m?.current_tier, zh);
  const fallbackSeal = getTierSealChar(code, zh);
  const id = m?.identity;
  if (!id) return { displayName: fallbackName, sealChar: fallbackSeal, isCustomized: false };

  if (code === 'L3') {
    const customTitle = id.custom_title?.trim();
    const customSeal = id.custom_seal?.trim();
    if (customTitle || customSeal) {
      return {
        displayName: customTitle || fallbackName,
        sealChar: customSeal || fallbackSeal,
        isCustomized: true,
      };
    }
  }
  if ((code === 'L2' || code === 'L3') && id.preset_id && id.preset_id !== 'default') {
    const preset = id.presets?.find((p) => p.id === id.preset_id);
    if (preset) {
      return {
        displayName: (zh ? preset.title_zh : preset.title_en) || fallbackName,
        sealChar: (zh ? preset.seal_zh : preset.seal_en) || fallbackSeal,
        isCustomized: true,
      };
    }
  }
  return { displayName: fallbackName, sealChar: fallbackSeal, isCustomized: false };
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
      '墨玉生辉，{name}，全站尊享通道、90 天账单与私印礼遇为你常驻。',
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

/** Smooth 3D card micro-tilt + pointer sheen & anisotropic foil angle tracking. */
export function useCardTilt(maxTiltDeg = 4.2) {
  const [style, setStyle] = useState<CSSProperties>({});
  const [tilting, setTilting] = useState(false);
  const raf = useRef<number | null>(null);
  const target = useRef({ rx: 0, ry: 0, mx: 78, my: 20, foil: 128, active: 0 });
  const current = useRef({ rx: 0, ry: 0, mx: 78, my: 20, foil: 128, active: 0 });

  const reduced = () =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  const tick = useCallback(() => {
    const c = current.current;
    const t = target.current;
    const ease = 0.16;
    c.rx += (t.rx - c.rx) * ease;
    c.ry += (t.ry - c.ry) * ease;
    c.mx += (t.mx - c.mx) * ease;
    c.my += (t.my - c.my) * ease;
    c.foil += (t.foil - c.foil) * ease;
    c.active += (t.active - c.active) * ease;

    setStyle({
      transform: `rotateX(${c.rx.toFixed(2)}deg) rotateY(${c.ry.toFixed(2)}deg)`,
      ['--cb-mx' as string]: `${c.mx.toFixed(1)}%`,
      ['--cb-my' as string]: `${c.my.toFixed(1)}%`,
      ['--cb-foil-angle' as string]: `${c.foil.toFixed(1)}deg`,
      ['--cb-tilt-active' as string]: c.active.toFixed(3),
    });

    const settled =
      Math.abs(t.rx - c.rx) < 0.03 &&
      Math.abs(t.ry - c.ry) < 0.03 &&
      Math.abs(t.active - c.active) < 0.01;
    if (!settled) {
      raf.current = requestAnimationFrame(tick);
    } else {
      raf.current = null;
    }
  }, []);

  const kick = useCallback(() => {
    if (raf.current === null) raf.current = requestAnimationFrame(tick);
  }, [tick]);

  useEffect(
    () => () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
    },
    [],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (reduced() || e.pointerType === 'touch') return;
      const r = e.currentTarget.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const px = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const py = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
      target.current = {
        rx: (0.5 - py) * maxTiltDeg * 2,
        ry: (px - 0.5) * maxTiltDeg * 2,
        mx: px * 100,
        my: py * 100,
        foil: 90 + px * 80 + (py - 0.5) * 35,
        active: 1,
      };
      setTilting(true);
      kick();
    },
    [kick, maxTiltDeg],
  );

  const onPointerLeave = useCallback(() => {
    target.current = { rx: 0, ry: 0, mx: 78, my: 20, foil: 128, active: 0 };
    setTilting(false);
    kick();
  }, [kick]);

  return { style, tilting, onPointerMove, onPointerLeave };
}
