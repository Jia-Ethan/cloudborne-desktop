import { describe, expect, it } from 'vitest';
import type { UserMembershipInfo } from './api';
import {
  canDisplayMembershipCard,
  ceilGapCny,
  formatMembershipDiscount,
  getActiveCardDiscountPercent,
  getEffectiveMemberIdentity,
  getEffectiveUserPerks,
  getOmniKeyEntitlement,
  projectMembershipAfterRecharge,
  resolveDisplayMembership,
} from './membership';
import { resolveActiveTierTheme } from './theme';

const baseMembership: UserMembershipInfo = {
  enabled: true,
  shadow_mode: false,
  eligible: true,
  current_tier: { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 100 },
  next_tier: { code: 'L1', name: '烟青', name_en: 'Celadon Mist', min_recharge_cny: 500, discount_percent: 95 },
  qualified_recharge_total: 200,
  concurrency: 10,
  auto_concurrency_granted: 0,
  concurrency_step_cny: 100,
  next_concurrency_remaining_cny: 100,
  tiers: [
    { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 100 },
    { code: 'L1', name: '烟青', name_en: 'Celadon Mist', min_recharge_cny: 500, discount_percent: 95, promotion_concurrency_bonus: 2 },
    { code: 'L2', name: '黛蓝', name_en: 'Indigo Silk', min_recharge_cny: 1500, discount_percent: 90, promotion_concurrency_bonus: 5 },
    { code: 'L3', name: '墨玉', name_en: 'Obsidian Jade', min_recharge_cny: 5000, discount_percent: 85, promotion_concurrency_bonus: 10 },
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

  it('ignores legacy custom titles/seals/presets and resolves strict L0 perks defaults', () => {
    expect(getEffectiveUserPerks(baseMembership).usage_history_days).toBe(7);
    expect(formatMembershipDiscount(100, true)).toBe('');
    expect(formatMembershipDiscount(100, false)).toBe('');
    expect(formatMembershipDiscount(95, true)).toBe('95折');
    expect(formatMembershipDiscount(90, true)).toBe('9折');
    expect(formatMembershipDiscount(85, true)).toBe('85折');
    expect(formatMembershipDiscount(10, true)).toBe('1折');
    expect(formatMembershipDiscount(5, true)).toBe('0.5折');
    expect(formatMembershipDiscount(92.5, true)).toBe('9.25折');
    expect(formatMembershipDiscount(92.25, true)).toBe('9.225折');
    expect(formatMembershipDiscount(95, false)).toBe('5% off');
    expect(formatMembershipDiscount(90, false)).toBe('10% off');
    expect(formatMembershipDiscount(85, false)).toBe('15% off');
    expect(formatMembershipDiscount(92.25, false)).toBe('7.75% off');
    expect(formatMembershipDiscount(99.9, false)).toBe('0.1% off');
    expect(formatMembershipDiscount(5, false)).toBe('95% off');
    expect(formatMembershipDiscount(0, true)).toBe('');
    expect(formatMembershipDiscount(101, false)).toBe('');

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
      displayName: '墨玉',
      sealChar: '墨',
      isCustomized: false,
    });
    expect(getEffectiveMemberIdentity(l3, false)).toEqual({
      displayName: 'Obsidian Jade',
      sealChar: 'L3',
      isCustomized: false,
    });
    expect(getEffectiveUserPerks(l3).usage_history_days).toBe(90);
    expect(getEffectiveUserPerks(l3).monthly_statement_export).toBe(true);
  });

  it('enforces Omni Key tier entitlements (L0/L1 locked, L2=1 desktop-only, L3/VIP=3 external allowed)', () => {
    expect(getOmniKeyEntitlement(baseMembership)).toEqual({
      tier: 'L0',
      maxKeys: 0,
      externalAllowed: false,
    });

    const l1: UserMembershipInfo = { ...baseMembership, current_tier: baseMembership.tiers[1] };
    expect(getOmniKeyEntitlement(l1)).toEqual({
      tier: 'L1',
      maxKeys: 0,
      externalAllowed: false,
    });

    const l2: UserMembershipInfo = { ...baseMembership, current_tier: baseMembership.tiers[2] };
    expect(getOmniKeyEntitlement(l2)).toEqual({
      tier: 'L2',
      maxKeys: 1,
      externalAllowed: false,
    });

    const l3: UserMembershipInfo = { ...baseMembership, current_tier: baseMembership.tiers[3] };
    expect(getOmniKeyEntitlement(l3)).toEqual({
      tier: 'L3',
      maxKeys: 3,
      externalAllowed: true,
    });

    expect(getOmniKeyEntitlement(baseMembership, 'admin')).toEqual({
      tier: 'L3',
      maxKeys: 3,
      externalAllowed: true,
    });

    // Admin / VIP accounts with Relay `eligible: false` & `tiers: []` still display the L3 3D Membership Card
    const adminMembership: UserMembershipInfo = {
      ...baseMembership,
      eligible: false,
      ineligible_reason: 'non_user_role',
      tiers: [],
    };
    expect(canDisplayMembershipCard(adminMembership, 'admin')).toBe(true);
    const resolvedAdmin = resolveDisplayMembership(adminMembership, 'admin');
    expect(resolvedAdmin.effectiveCode).toBe('L3');
    expect(resolvedAdmin.specialBadge).toBe('admin');
    expect(resolvedAdmin.tiers).toHaveLength(4);
    expect(resolvedAdmin.unlockAllPreviews).toBe(true);

    const vipMembership: UserMembershipInfo = {
      ...baseMembership,
      eligible: false,
      ineligible_reason: 'locked',
      tiers: [],
    };
    expect(canDisplayMembershipCard(vipMembership, 'user')).toBe(true);
    expect(resolveDisplayMembership(vipMembership, 'user').specialBadge).toBe('vip');

    // Partner account displays L2 Indigo Silk card material with all previews unlocked,
    // without fabricating a 10% retail tier discount or L2 retail perks when server sets L0/100%.
    const partnerMembership: UserMembershipInfo = {
      ...baseMembership,
      eligible: false,
      ineligible_reason: 'partner',
      tiers: [],
      current_tier: { code: 'L0', name: '云白', name_en: 'Cloud White', min_recharge_cny: 0, discount_percent: 100 },
    };
    expect(canDisplayMembershipCard(partnerMembership, 'user')).toBe(true);
    const resolvedPartner = resolveDisplayMembership(partnerMembership, 'user');
    expect(resolvedPartner.effectiveCode).toBe('L2');
    expect(resolvedPartner.specialBadge).toBe('partner');
    expect(resolvedPartner.unlockAllPreviews).toBe(true);
    expect(getActiveCardDiscountPercent(partnerMembership)).toBe(100);
    expect(formatMembershipDiscount(getActiveCardDiscountPercent(partnerMembership), true)).toBe('');
    expect(getEffectiveUserPerks(partnerMembership, 'user').usage_history_days).toBe(7);

    // Eligible user with sparse/empty tiers preserves server current_tier discount rather than canonical fallback
    const customRateUser: UserMembershipInfo = {
      ...baseMembership,
      tiers: [],
      current_tier: { code: 'L2', name: '黛蓝', name_en: 'Indigo Silk', min_recharge_cny: 2000, discount_percent: 88 },
    };
    expect(getActiveCardDiscountPercent(customRateUser)).toBe(88);
    expect(formatMembershipDiscount(getActiveCardDiscountPercent(customRateUser), true)).toBe('88折');

    const managedSub: UserMembershipInfo = {
      ...baseMembership,
      eligible: false,
      ineligible_reason: 'partner_managed',
    };
    expect(canDisplayMembershipCard(managedSub, 'user')).toBe(false);
  });

  it('resolves active member tier palette by entitlement and clamps locked higher tiers', () => {
    expect(resolveActiveTierTheme('auto', 'L2', false)).toBe('L2');
    expect(resolveActiveTierTheme('L1', 'L2', false)).toBe('L1');
    expect(resolveActiveTierTheme('L0', 'L2', false)).toBe('L0');
    expect(resolveActiveTierTheme('L3', 'L2', false)).toBe('L2');
    expect(resolveActiveTierTheme('L3', 'L2', true)).toBe('L3');
  });
});
