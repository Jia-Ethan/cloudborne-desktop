import { describe, expect, it } from 'vitest';
import type { UserMembershipInfo } from './api';
import {
  ceilGapCny,
  formatMembershipDiscount,
  getEffectiveMemberIdentity,
  getEffectiveUserPerks,
  projectMembershipAfterRecharge,
} from './membership';

const baseMembership: UserMembershipInfo = {
  enabled: true,
  shadow_mode: false,
  eligible: true,
  current_tier: { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 0 },
  next_tier: { code: 'L1', name: '烟青', name_en: 'Celadon Mist', min_recharge_cny: 500, discount_percent: 5 },
  qualified_recharge_total: 200,
  concurrency: 10,
  auto_concurrency_granted: 0,
  concurrency_step_cny: 100,
  next_concurrency_remaining_cny: 100,
  tiers: [
    { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 0 },
    { code: 'L1', name: '烟青', name_en: 'Celadon Mist', min_recharge_cny: 500, discount_percent: 5, promotion_concurrency_bonus: 2 },
    { code: 'L2', name: '黛蓝', name_en: 'Indigo Silk', min_recharge_cny: 1500, discount_percent: 10, promotion_concurrency_bonus: 5 },
    { code: 'L3', name: '墨玉', name_en: 'Obsidian Jade', min_recharge_cny: 5000, discount_percent: 15, promotion_concurrency_bonus: 10 },
  ],
  effective_group_rates: [],
};

describe('membership helpers', () => {
  it('projects tier upgrades and concurrency accurately with cent precision', () => {
    const p1 = projectMembershipAfterRecharge(baseMembership, 300);
    expect(p1.willUpgradeTier).toBe(true);
    expect(p1.projectedTier.code).toBe('L1');
    expect(p1.additionalConcurrency).toBe(5); // 3 step + 2 promo
    expect(p1.remainingToNextTier).toBe(1000);

    const p2 = projectMembershipAfterRecharge(baseMembership, 100);
    expect(p2.willUpgradeTier).toBe(false);
    expect(p2.projectedTier.code).toBe('L0');
    expect(p2.remainingToNextTier).toBe(200);
    expect(p2.basePercent).toBe(40);
    expect(p2.deltaPercent).toBe(20);
  });

  it('caps progress at 99% while remaining > 0 and ceils gap to cents', () => {
    const nearly = { ...baseMembership, qualified_recharge_total: 499.99 };
    expect(ceilGapCny(500, 499.99)).toBe(0.01);
    const p = projectMembershipAfterRecharge(nearly, 0);
    expect(p.basePercent).toBe(99);
    expect(p.willUpgradeTier).toBe(false);

    // 8dp micro-shortfall must remain non-zero (0.01 CNY) whenever willUpgradeTier is false.
    const subCent = { ...baseMembership, qualified_recharge_total: 499.99999999 };
    const pSub = projectMembershipAfterRecharge(subCent, 0);
    expect(pSub.willUpgradeTier).toBe(false);
    expect(pSub.remainingToNextTier).toBe(0.01);
    expect(pSub.basePercent).toBe(99);
  });

  it('resolves L2 presets, L3 custom seals, and strict L0 perks defaults', () => {
    expect(getEffectiveUserPerks(baseMembership).usage_history_days).toBe(7);
    expect(formatMembershipDiscount(15, true)).toBe('8.5折');
    expect(formatMembershipDiscount(15, false)).toBe('15% off');

    const l3: UserMembershipInfo = {
      ...baseMembership,
      current_tier: baseMembership.tiers[3],
      identity: {
        display_name: 'Ethan',
        preset_id: 'default',
        custom_title: '青崖居士',
        custom_seal: '崖',
        presets: [],
      },
    };
    expect(getEffectiveMemberIdentity(l3, true)).toEqual({
      displayName: '青崖居士',
      sealChar: '崖',
      isCustomized: true,
    });
    expect(getEffectiveUserPerks(l3).usage_history_days).toBe(90);
    expect(getEffectiveUserPerks(l3).monthly_statement_export).toBe(true);
  });
});
