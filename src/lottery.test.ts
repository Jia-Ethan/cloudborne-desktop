import { describe, expect, it } from 'vitest';
import type { LotteryBonus, LotterySettings, LotteryStatus, Prize } from './api';
import {
  activityPhase,
  balanceGained,
  batchSize,
  byRarity,
  buyMax,
  canEarnPackToday,
  costCeiling,
  dailyState,
  earnProgress,
  extraChance,
  firstOpenBadgeMode,
  fromShanghaiInput,
  nextBoundaryDelayMs,
  packHasFirstOpenBoost,
  payoutRatio,
  quotaLeft,
  shanghaiShort,
  statusCrossedBoundary,
  toShanghaiInput,
  countdown,
  fromPercent,
  headline,
  prizeMax,
  probabilities,
  revealLadder,
  settingsProblem,
  shanghaiToday,
  toPercent,
  withKind,
  dollars,
  zhe,
} from './lottery';

// The default prize table from the spec.
const DEFAULT: Prize[] = [
  { id: 'coin', name: '小额余额', rarity: 'common', kind: 'balance_fixed', weight: 34, min: 0.5, max: 2 },
  { id: 'cashback_s', name: '今日返现', rarity: 'common', kind: 'cashback', weight: 30, min: 0.05, max: 0.1, cap: 20 },
  { id: 'boost_s', name: '余额加成', rarity: 'rare', kind: 'balance_percent', weight: 8, min: 0.03, max: 0.03, cap: 20 },
  { id: 'discount', name: '限时折扣卡', rarity: 'rare', kind: 'discount', weight: 8, rate: 0.8, hours: 24, cap: 30 },
  { id: 'again', name: '再来一次', rarity: 'rare', kind: 'extra_draw', weight: 8 },
  { id: 'cashback_l', name: '今日返现', rarity: 'epic', kind: 'cashback', weight: 5, min: 0.3, max: 0.3, cap: 50 },
  { id: 'credit', name: '限时畅用额度', rarity: 'epic', kind: 'credit', weight: 5, amount: 20, hours: 24 },
  { id: 'free', name: '今日免单', rarity: 'legendary', kind: 'cashback', weight: 1, min: 1, max: 1, cap: 100 },
  { id: 'boost_l', name: '余额加成', rarity: 'legendary', kind: 'balance_percent', weight: 1, min: 0.1, max: 0.1, cap: 100 },
];
// The recommended chest table from the contract.
const RECOMMENDED: Prize[] = [
  { id: 'coin_s', name: '小额余额', rarity: 'common', kind: 'balance_fixed', weight: 55, min: 0.5, max: 2.5 },
  { id: 'discount', name: '9折卡', rarity: 'rare', kind: 'discount', weight: 15, rate: 0.9, hours: 24, cap: 5 },
  { id: 'coin_m', name: '余额', rarity: 'rare', kind: 'balance_fixed', weight: 20, min: 4, max: 7 },
  { id: 'coin_l', name: '大额余额', rarity: 'epic', kind: 'balance_fixed', weight: 8, min: 10, max: 15 },
  { id: 'jackpot', name: '头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 2, min: 50, max: 50 },
];
const settings = (prizes: Prize[] = DEFAULT, more: Partial<LotterySettings> = {}): LotterySettings => ({
  enabled: true,
  starts_at: null,
  ends_at: null,
  earn_enabled: true,
  earn_spend: 50,
  earn_daily_cap: 0,
  earn_quota: 100,
  daily_budget: 300,
  buy_enabled: false,
  buy_price: 5,
  buy_daily_cap: 5,
  buy_quota: 100,
  pool_reserve: 0,
  hold_cap: 100,
  daily_enabled: true,
  daily_threshold: 20,
  daily_per_user: 1,
  daily_quota: 50,
  prizes,
  ...more,
});

describe('lottery', () => {
  it('turns weights into probabilities', () => {
    const p = probabilities(DEFAULT);
    expect(p[0]).toBeCloseTo(0.34);
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(probabilities([{ weight: 0 }, { weight: 0 }])).toEqual([0, 0]);
    expect(probabilities([{ weight: -3 }, { weight: 1 }])).toEqual([0, 1]);
  });

  it('counts fixed balance at its mean and the rest at their cap', () => {
    expect(prizeMax(DEFAULT[0])).toBe(1.25);
    expect(prizeMax(DEFAULT[1])).toBe(20);
    expect(prizeMax(DEFAULT[3])).toBe(30);
    expect(prizeMax(DEFAULT[4])).toBe(0);
    expect(prizeMax(DEFAULT[6])).toBe(20);
    expect(prizeMax({ ...DEFAULT[1], cap: 0 })).toBe(Infinity);
  });

  it('puts the recommended table at 93.5% of a $5 chest', () => {
    // 0.55×1.5 + 0.15×5 + 0.20×5.5 + 0.08×12.5 + 0.02×50
    expect(costCeiling(RECOMMENDED)).toBeCloseTo(4.675, 9);
    expect(payoutRatio(costCeiling(RECOMMENDED), 5)).toBeCloseTo(0.935, 9);
    expect(settingsProblem(settings(RECOMMENDED, { buy_enabled: true }))).toBeNull();
  });

  it('counts pity and the batch guarantee like the relay', () => {
    // The relay's v0.9.3 recommended table: 4.7321 plain, 4.8451 with pity 30 and batch 5.
    const v3: Prize[] = [
      { id: 'coin_s', name: '零钱', rarity: 'common', kind: 'balance_fixed', weight: 33, min: 0.5, max: 2 },
      { id: 'discount_9', name: '9折卡', rarity: 'common', kind: 'discount', weight: 12, rate: 0.9, hours: 24, cap: 3 },
      { id: 'again', name: '再开一箱', rarity: 'rare', kind: 'extra_draw', weight: 10 },
      { id: 'coin_m', name: '钱袋', rarity: 'rare', kind: 'balance_fixed', weight: 17, min: 3, max: 6 },
      { id: 'cashback', name: '今日返现', rarity: 'rare', kind: 'cashback', weight: 8, min: 0.1, max: 0.2, cap: 6 },
      { id: 'discount_8', name: '8折卡', rarity: 'epic', kind: 'discount', weight: 3, rate: 0.8, hours: 48, cap: 10 },
      { id: 'credit', name: '畅用额度', rarity: 'epic', kind: 'credit', weight: 2, amount: 15, hours: 24 },
      { id: 'coin_l', name: '金币箱', rarity: 'epic', kind: 'balance_fixed', weight: 3, min: 10, max: 18 },
      { id: 'boost', name: '余额加成', rarity: 'epic', kind: 'balance_percent', weight: 1, min: 0.05, max: 0.1, cap: 15 },
      { id: 'jackpot', name: '头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.6, min: 66, max: 66 },
      { id: 'mega', name: '超级头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.1, min: 188, max: 188 },
    ];
    expect(costCeiling(v3)).toBeCloseTo(4.7321, 4);
    expect(costCeiling(v3, 30, 5)).toBeCloseTo(4.8451, 4);
    expect(settingsProblem(settings(v3, { buy_enabled: true, pity_epic: 30, batch_rare: 5, first_open_boost: 2 }))).toBeNull();
    // A short pity on the old table sells at a loss.
    expect(settingsProblem(settings(RECOMMENDED, { buy_enabled: true, pity_epic: 3 }))?.problem).toBe('buyLoss');
  });

  it('checks the guarantee settings', () => {
    expect(settingsProblem(settings(DEFAULT, { pity_epic: 1 }))?.problem).toBe('pity');
    expect(settingsProblem(settings(DEFAULT, { batch_rare: 11 }))?.problem).toBe('batch');
    expect(settingsProblem(settings(DEFAULT, { first_open_boost: 0.5 }))?.problem).toBe('boost');
    expect(settingsProblem(settings(DEFAULT, { pity_epic: 0, batch_rare: 0, first_open_boost: 1 }))).toBeNull();
  });

  it('spreads an extra chest over the chests it chains into', () => {
    // 0.08 of picks are another chest: the rest is divided by 0.92.
    expect(extraChance(DEFAULT)).toBeCloseTo(0.08);
    const rest = 0.34 * 1.25 + 0.3 * 20 + 0.08 * 20 + 0.08 * 30 + 0.05 * 50 + 0.05 * 20 + 0.01 * 100 + 0.01 * 100;
    expect(costCeiling(DEFAULT)).toBeCloseTo(rest / 0.92, 9);
    const half: Prize[] = [
      { id: 'a', name: 'a', rarity: 'common', kind: 'balance_fixed', weight: 1, min: 2, max: 2 },
      { id: 'b', name: 'b', rarity: 'rare', kind: 'extra_draw', weight: 1 },
    ];
    // 0.5×2 / 0.5: a chest pays 2 on average however long the chain.
    expect(costCeiling(half)).toBeCloseTo(2, 9);
    expect(costCeiling([half[1]])).toBe(Infinity);
  });

  it('is unbounded only when an uncapped prize can be picked', () => {
    expect(costCeiling([{ ...DEFAULT[1], cap: 0 }, DEFAULT[0]])).toBe(Infinity);
    expect(costCeiling([{ ...DEFAULT[1], cap: 0, weight: 0 }, DEFAULT[0]])).toBe(1.25);
    expect(payoutRatio(Infinity, 5)).toBe(Infinity);
    expect(payoutRatio(1, 0)).toBe(Infinity);
  });

  it('converts percents both ways without float noise', () => {
    expect(toPercent(0.05)).toBe('5');
    expect(toPercent(0.125)).toBe('12.5');
    expect(toPercent(0.07)).toBe('7');
    expect(fromPercent('7')).toBe(0.07);
    expect(fromPercent('12.5')).toBe(0.125);
    expect(fromPercent('')).toBe(0);
  });

  it('validates like the relay', () => {
    expect(settingsProblem(settings())).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { earn_spend: 0 }))?.problem).toBe('earnSpend');
    expect(settingsProblem(settings(DEFAULT, { earn_daily_cap: 1.5 }))?.problem).toBe('earnCap');
    expect(settingsProblem(settings(DEFAULT, { buy_price: 0 }))?.problem).toBe('price');
    expect(settingsProblem(settings(DEFAULT, { buy_daily_cap: 0 }))?.problem).toBe('buyCap');
    expect(settingsProblem(settings(DEFAULT, { buy_daily_cap: 101 }))?.problem).toBe('buyCap');
    expect(settingsProblem(settings(DEFAULT, { pool_reserve: -1 }))?.problem).toBe('reserve');
    expect(settingsProblem(settings(DEFAULT, { hold_cap: 0 }))?.problem).toBe('holdCap');
    expect(settingsProblem(settings(DEFAULT, { hold_cap: 1001 }))?.problem).toBe('holdCap');
    expect(settingsProblem(settings(DEFAULT, { hold_cap: 2.5 }))?.problem).toBe('holdCap');
    expect(settingsProblem(settings(DEFAULT, { hold_cap: 1 }))).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { hold_cap: 1000 }))).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { earn_quota: -1 }))?.problem).toBe('earnQuota');
    expect(settingsProblem(settings(DEFAULT, { earn_quota: 0.5 }))?.problem).toBe('earnQuota');
    expect(settingsProblem(settings(DEFAULT, { buy_quota: -1 }))?.problem).toBe('buyQuota');
    expect(settingsProblem(settings(DEFAULT, { buy_quota: 1.5 }))?.problem).toBe('buyQuota');
    expect(settingsProblem(settings(DEFAULT, { earn_quota: 0, buy_quota: 0 }))).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { daily_threshold: 0 }))?.problem).toBe('dailyThreshold');
    expect(settingsProblem(settings(DEFAULT, { daily_per_user: 0 }))?.problem).toBe('dailyPerUser');
    expect(settingsProblem(settings(DEFAULT, { daily_per_user: 11 }))?.problem).toBe('dailyPerUser');
    expect(settingsProblem(settings(DEFAULT, { daily_per_user: 10 }))).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { daily_quota: -1 }))?.problem).toBe('dailyQuota');
    expect(settingsProblem(settings(DEFAULT, { daily_quota: 2.5 }))?.problem).toBe('dailyQuota');
    expect(settingsProblem(settings(DEFAULT, { daily_quota: 0 }))).toBeNull();
    expect(
      settingsProblem(settings(DEFAULT, { starts_at: '2026-10-02T00:00:00+08:00', ends_at: '2026-10-01T00:00:00+08:00' }))?.problem,
    ).toBe('window');
    expect(settingsProblem(settings(DEFAULT, { starts_at: '2026-10-01T00:00:00+08:00', ends_at: null }))).toBeNull();
    expect(settingsProblem(settings([]))?.problem).toBe('count');
    expect(settingsProblem(settings([DEFAULT[0], { ...DEFAULT[1], id: 'coin' }]))).toEqual({ problem: 'duplicate', index: 1 });
    expect(settingsProblem(settings([{ ...DEFAULT[0], min: 3 }]))?.problem).toBe('range');
    expect(settingsProblem(settings([{ ...DEFAULT[2], max: 1.5 }]))?.problem).toBe('percent');
    expect(settingsProblem(settings([{ ...DEFAULT[3], rate: 1 }]))?.problem).toBe('rate');
    expect(settingsProblem(settings([{ ...DEFAULT[3], cap: 0 }]))?.problem).toBe('discountCap');
    // The relay leaves out params that do not apply; missing reads as 0.
    expect(settingsProblem(settings([{ id: 'a', name: '再来', rarity: 'rare', kind: 'extra_draw', weight: 1 }]))).toBeNull();
    expect(prizeMax({ id: 'c', name: '返现', rarity: 'common', kind: 'cashback', weight: 1, min: 0.1, max: 0.1 })).toBe(Infinity);
    expect(settingsProblem(settings([{ ...DEFAULT[6], hours: 200 }]))?.problem).toBe('hours');
    expect(settingsProblem(settings([{ ...DEFAULT[6], amount: 0 }]))?.problem).toBe('amount');
    expect(settingsProblem(settings([{ ...DEFAULT[0], weight: 0 }]))?.problem).toBe('totalWeight');
    expect(settingsProblem(settings([{ ...DEFAULT[0], name: '一二三四五六七八九十一二三四五六七八九十' }]))).toBeNull();
    expect(settingsProblem(settings([{ ...DEFAULT[0], name: ' ' }]))?.problem).toBe('name');
  });

  it('refuses to sell chests that lose money', () => {
    // The v1 table is fine for earned chests only.
    expect(settingsProblem(settings(DEFAULT))).toBeNull();
    expect(settingsProblem(settings(DEFAULT, { buy_enabled: true, buy_price: 10 }))?.problem).toBe('buyLoss');
    expect(settingsProblem(settings(RECOMMENDED, { buy_enabled: true, buy_price: 4.6 }))?.problem).toBe('buyLoss');
    expect(settingsProblem(settings(RECOMMENDED, { buy_enabled: true, buy_price: 4.675 }))).toBeNull();
    const uncapped = [...RECOMMENDED, { ...DEFAULT[1], cap: 0, weight: 1 }];
    expect(settingsProblem(settings(uncapped, { buy_enabled: true, buy_price: 1000 }))).toEqual({ problem: 'buyUncapped', index: 5 });
    // Weight 0 cannot be picked, so it does not count.
    expect(settingsProblem(settings([...RECOMMENDED, { ...DEFAULT[1], cap: 0, weight: 0 }], { buy_enabled: true }))).toBeNull();
    const allExtra: Prize[] = [{ id: 'a', name: '再来', rarity: 'rare', kind: 'extra_draw', weight: 1 }];
    expect(settingsProblem(settings(allExtra, { buy_enabled: true }))?.problem).toBe('buyAllExtra');
  });

  it('gives a switched prize valid params', () => {
    for (const k of ['balance_fixed', 'cashback', 'balance_percent', 'discount', 'credit', 'extra_draw'] as const) {
      expect(settingsProblem(settings([withKind(DEFAULT[0], k)]))).toBeNull();
    }
  });

  it('walks the reveal up to the rarity won', () => {
    expect(revealLadder('common')).toEqual(['common']);
    expect(revealLadder('legendary')).toEqual(['common', 'rare', 'epic', 'legendary']);
  });

  it('formats amounts, 折 and countdowns', () => {
    expect(dollars(12.5)).toBe('$12.50');
    expect(zhe(0.8)).toBe('8');
    expect(zhe(0.85)).toBe('8.5');
    expect(countdown(26 * 3600e3 + 61e3)).toEqual({ days: 1, clock: '02:01:01' });
    expect(countdown(-5)).toEqual({ days: 0, clock: '00:00:00' });
  });

  it('dates the admin views in Shanghai time', () => {
    // 2026-10-13 17:30 UTC is already the 14th in Shanghai.
    expect(shanghaiToday(new Date('2026-10-13T17:30:00Z'))).toBe('2026-10-14');
    expect(shanghaiToday(new Date('2026-10-13T15:30:00Z'))).toBe('2026-10-13');
  });

  it('measures spend toward the next chest', () => {
    const e = { spend_per_chest: 50, daily_cap: 0, today_spend: 120, earned_today: 2 };
    expect(earnProgress(e)).toEqual({ ratio: 0.4, toNext: 30, capped: false });
    expect(earnProgress({ ...e, today_spend: 100 })).toEqual({ ratio: 0, toNext: 50, capped: false });
    expect(earnProgress({ ...e, today_spend: 0.3, spend_per_chest: 0.1 }).ratio).toBe(0);
    expect(earnProgress({ ...e, daily_cap: 2 })).toEqual({ ratio: 1, toNext: 0, capped: true });
    expect(earnProgress({ ...e, spend_per_chest: 0 }).ratio).toBe(0);
    // Site-wide quota used up: spend earns nothing more today.
    expect(earnProgress({ ...e, left_today: 0 })).toEqual({ ratio: 0, toNext: 0, capped: true });
    expect(earnProgress({ ...e, left_today: 3 }).capped).toBe(false);
    expect(earnProgress({ ...e, left_today: null }).capped).toBe(false);
  });

  it('reads what is left of a site-wide quota', () => {
    expect(quotaLeft(7)).toBe(7);
    expect(quotaLeft(0)).toBe('out');
    expect(quotaLeft(null)).toBeNull();
    expect(quotaLeft(undefined)).toBeNull();
  });

  it('tracks the low-spend chest', () => {
    const d = { enabled: true, threshold: 20, per_user: 1, left_today: 12, mine_today: 0 };
    expect(dailyState(d, 5)).toEqual({ kind: 'progress', ratio: 0.25, toNext: 15 });
    expect(dailyState({ ...d, mine_today: 1 }, 25)).toEqual({ kind: 'done' });
    // Two a day: the second comes at $40.
    expect(dailyState({ ...d, per_user: 2, mine_today: 1 }, 30)).toEqual({ kind: 'progress', ratio: 0.5, toNext: 10 });
    expect(dailyState({ ...d, left_today: 0 }, 5)).toEqual({ kind: 'soldOut' });
    // Having got today's, a sold-out quota does not matter.
    expect(dailyState({ ...d, left_today: 0, mine_today: 1 }, 25)).toEqual({ kind: 'done' });
    // null = unlimited quota.
    expect(dailyState({ ...d, left_today: null }, 0).kind).toBe('progress');
    expect(dailyState({ ...d, enabled: false }, 50)).toEqual({ kind: 'off' });
  });

  it('places now against the activity window', () => {
    const w = { enabled: true, starts_at: '2026-10-01T00:00:00+08:00', ends_at: '2026-10-08T00:00:00+08:00' };
    expect(activityPhase(w, Date.parse('2026-09-30T15:59:00Z'))).toBe('upcoming');
    expect(activityPhase(w, Date.parse('2026-09-30T16:00:00Z'))).toBe('running');
    expect(activityPhase(w, Date.parse('2026-10-07T16:00:00Z'))).toBe('ended');
    expect(activityPhase({ ...w, starts_at: null, ends_at: null }, 0)).toBe('running');
    expect(activityPhase({ ...w, enabled: false }, Date.parse('2026-10-02T00:00:00Z'))).toBe('off');
  });

  it('shows and edits times in Shanghai', () => {
    expect(shanghaiShort('2026-09-30T16:00:00Z')).toBe('10/1 00:00');
    expect(shanghaiShort('2026-10-07T22:05:00+08:00')).toBe('10/7 22:05');
    expect(toShanghaiInput('2026-09-30T16:30:00Z')).toBe('2026-10-01T00:30');
    expect(toShanghaiInput(null)).toBe('');
    expect(fromShanghaiInput('2026-10-01T00:30')).toBe('2026-10-01T00:30:00+08:00');
    expect(fromShanghaiInput('')).toBeNull();
    expect(Date.parse(fromShanghaiInput(toShanghaiInput('2026-09-30T16:30:00Z'))!)).toBe(Date.parse('2026-09-30T16:30:00Z'));
  });

  it('sizes the batch button and sums a batch', () => {
    expect(batchSize(0)).toBeNull();
    expect(batchSize(1)).toBeNull();
    expect(batchSize(2)).toBe(2);
    expect(batchSize(10)).toBe(10);
    expect(batchSize(57)).toBe(10);
    expect(balanceGained([{ amount: 1.1 }, { amount: 2.2 }, { amount: 0 }])).toBe(3.3);
    expect(balanceGained([])).toBe(0);
    const ds = [
      { id: 1, rarity: 'common', kind: 'balance_fixed' },
      { id: 2, rarity: 'legendary', kind: 'balance_fixed' },
      { id: 3, rarity: 'common', kind: 'none' },
      { id: 4, rarity: 'rare', kind: 'discount' },
      { id: 5, rarity: 'common', kind: 'balance_fixed' },
    ] as const;
    expect(byRarity([...ds]).map((d) => d.id)).toEqual([2, 4, 1, 5, 3]);
  });

  it('caps a purchase by allowance and balance', () => {
    const b = { enabled: true, price: 5, left_today: 4 };
    expect(buyMax(b, 100)).toBe(4);
    expect(buyMax(b, 14.99)).toBe(2);
    expect(buyMax(b, 15)).toBe(3);
    expect(buyMax(b, 4)).toBe(0);
    expect(buyMax({ ...b, left_today: 0 }, 100)).toBe(0);
    expect(buyMax({ ...b, enabled: false }, 100)).toBe(0);
  });

  it('counts token packs at their booked value and mirrors their validation', () => {
    // 2026-10-27 table, relay TestLotteryTokenPackPrizesPassBuyRule: 4.8414 with pity 30 and batch 5
    const packs: Prize[] = [
      { id: 'coin_s', name: '零钱', rarity: 'common', kind: 'balance_fixed', weight: 52, min: 1, max: 3 },
      { id: 'gpt_s', name: 'GPT 体验包', rarity: 'common', kind: 'token_pack', weight: 14, group_id: 57, tokens: 0.5, hours: 72, amount: 2.5 },
      { id: 'again', name: '再开一箱', rarity: 'rare', kind: 'extra_draw', weight: 10 },
      { id: 'coin_m', name: '钱袋', rarity: 'rare', kind: 'balance_fixed', weight: 15, min: 4, max: 7 },
      { id: 'gpt_m', name: 'GPT 畅聊包', rarity: 'rare', kind: 'token_pack', weight: 4, group_id: 57, tokens: 2, hours: 168, amount: 9.5 },
      { id: 'coin_l', name: '金币箱', rarity: 'epic', kind: 'balance_fixed', weight: 3, min: 10, max: 16 },
      { id: 'claude_l', name: 'Claude 包', rarity: 'epic', kind: 'token_pack', weight: 1.5, group_id: 79, tokens: 1, hours: 168, amount: 25 },
      { id: 'jackpot', name: '头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.5, min: 66, max: 66 },
      { id: 'mega', name: '超级头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.1, min: 188, max: 188 },
    ];
    expect(prizeMax(packs[1])).toBe(2.5);
    expect(costCeiling(packs, 30, 5)).toBeCloseTo(4.8414, 4);
    const ok = settings(packs, { buy_enabled: true, pity_epic: 30, batch_rare: 5, first_open_boost: 2 });
    expect(settingsProblem(ok)).toBeNull();
    const withPack = (patch: Partial<Prize>) => ({ ...ok, prizes: packs.map((p) => (p.id === 'gpt_s' ? { ...p, ...patch } : p)) });
    expect(settingsProblem(withPack({ group_id: 0 }))).toEqual({ problem: 'packGroup', index: 1 });
    expect(settingsProblem(withPack({ tokens: 0.05 }))?.problem).toBe('packTokens');
    expect(settingsProblem(withPack({ tokens: 0.15 }))?.problem).toBe('packTokens');
    expect(settingsProblem(withPack({ tokens: 100.1 }))?.problem).toBe('packTokens');
    expect(settingsProblem(withPack({ tokens: 0.1 }))).toBeNull();
    expect(settingsProblem(withPack({ hours: 721 }))?.problem).toBe('packHours');
    expect(settingsProblem(withPack({ hours: 720 }))).toBeNull();
    expect(settingsProblem(withPack({ amount: 0 }))?.problem).toBe('packAmount');
    // Booked at twice the value, buying would lose money
    expect(settingsProblem({ ...ok, prizes: packs.map((p) => (p.kind === 'token_pack' ? { ...p, amount: (p.amount ?? 0) * 2 } : p)) })?.problem).toBe('buyLoss');
    expect(withKind(packs[0], 'token_pack')).toEqual({ id: 'coin_s', name: '零钱', rarity: 'common', weight: 52, kind: 'token_pack', group_id: 0, tokens: 1, hours: 168, amount: 5 });
  });

  it('picks the headline for each kind', () => {
    expect(headline({ kind: 'cashback', amount: 3.2, detail: {} })).toEqual({ kind: 'money', value: 3.2 });
    expect(headline({ kind: 'discount', amount: 0, detail: { rate: 0.8, hours: 24 } })).toEqual({ kind: 'discount', zhe: '8', hours: 24 });
    expect(headline({ kind: 'credit', amount: 20, detail: { amount: 20, hours: 24 } })).toEqual({ kind: 'credit', value: 20, hours: 24 });
    expect(headline({ kind: 'token_pack', amount: 0, detail: { group_id: 79, group_name: 'Claude', tokens: 1_000_000, hours: 168 } })).toEqual({
      kind: 'pack',
      tokens: '1M',
      group: 'Claude',
      hours: 168,
    });
    // Older relays send no group name
    expect(headline({ kind: 'token_pack', amount: 0, detail: { tokens: 500_000, hours: 72 } })).toEqual({ kind: 'pack', tokens: '500K', group: '', hours: 72 });
    expect(headline({ kind: 'extra_draw', amount: 0, detail: {} })).toEqual({ kind: 'again' });
    expect(headline({ kind: 'none', amount: 0, detail: {} })).toEqual({ kind: 'none' });
  });
});

describe('concurrency and pity boost prizes', () => {
  // 2026-11-23 table, same as the relay's lotteryPrizes20261123(3, 5): ceiling 4.515580 with pity 30, batch 5.
  const T20261123: Prize[] = [
    { id: 'coin_s', name: '零钱', rarity: 'common', kind: 'balance_fixed', weight: 47, min: 1, max: 3 },
    { id: 'gpt_s', name: 'GPT 体验包', rarity: 'common', kind: 'token_pack', weight: 14, group_id: 57, tokens: 0.5, hours: 72, amount: 2.5 },
    { id: 'again', name: '再开一包', rarity: 'rare', kind: 'extra_draw', weight: 10 },
    { id: 'coin_m', name: '钱袋', rarity: 'rare', kind: 'balance_fixed', weight: 15, min: 4, max: 7 },
    { id: 'gpt_m', name: 'GPT 畅聊包', rarity: 'rare', kind: 'token_pack', weight: 4, group_id: 57, tokens: 2, hours: 168, amount: 9.5 },
    { id: 'coin_l', name: '金币包', rarity: 'epic', kind: 'balance_fixed', weight: 3, min: 10, max: 16 },
    { id: 'claude_l', name: 'Claude 包', rarity: 'epic', kind: 'token_pack', weight: 1.5, group_id: 79, tokens: 1, hours: 168, amount: 25 },
    { id: 'jackpot', name: '头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.5, min: 66, max: 66 },
    { id: 'mega', name: '超级头奖', rarity: 'legendary', kind: 'balance_fixed', weight: 0.1, min: 188, max: 188 },
    { id: 'conc', name: '并发 +1', rarity: 'epic', kind: 'concurrency', weight: 2, amount: 1 },
    { id: 'pity', name: '保底加速', rarity: 'rare', kind: 'pity_boost', weight: 3, amount: 5 },
  ];

  it('costs nothing themselves but pity boost raises the ceiling like the relay', () => {
    expect(prizeMax(T20261123[9])).toBe(0);
    expect(prizeMax(T20261123[10])).toBe(0);
    expect(costCeiling(T20261123, 30, 5)).toBeCloseTo(4.51558, 5);
    const flat = T20261123.map((p) => (p.kind === 'pity_boost' ? { ...p, amount: 0 } : p));
    expect(costCeiling(T20261123, 30, 5)).toBeGreaterThan(costCeiling(flat, 30, 5));
  });

  it('validates amounts and pity boost rarity', () => {
    const base = withKind({ id: 'x', name: 'x', rarity: 'epic', kind: 'concurrency', weight: 1 }, 'concurrency');
    expect(base.amount).toBe(1);
    const one = (p: Prize) => settings([p]);
    expect(settingsProblem(one(base))).toBeNull();
    expect(settingsProblem(one({ ...base, amount: 11 }))?.problem).toBe('concurrency');
    expect(settingsProblem(one({ ...base, amount: 1.5 }))?.problem).toBe('concurrency');
    const pity = withKind({ id: 'p', name: 'p', rarity: 'rare', kind: 'pity_boost', weight: 1 }, 'pity_boost');
    expect(pity.amount).toBe(5);
    expect(settingsProblem(one(pity))).toBeNull();
    expect(settingsProblem(one({ ...pity, amount: 0 }))?.problem).toBe('pityBoost');
    expect(settingsProblem(one({ ...pity, rarity: 'epic' }))?.problem).toBe('pityBoostRarity');
    // The 2026-11-23 table sells without loss at $5
    expect(settingsProblem(settings(T20261123, { buy_enabled: true, pity_epic: 30, batch_rare: 5, first_open_boost: 2 }))).toBeNull();
  });

  it('reads the headline from the draw detail', () => {
    expect(headline({ kind: 'concurrency', amount: 0, detail: { concurrency: 1 } })).toEqual({ kind: 'concurrency', n: 1 });
    expect(headline({ kind: 'pity_boost', amount: 0, detail: { skip: 5 } })).toEqual({ kind: 'pity', n: 5 });
  });

  it('supports transferable gift_card prizes with face-value cost ceiling and 30d default validity', () => {
    const gc = withKind({ id: 'gc', name: '螺钿礼卡', rarity: 'epic', kind: 'gift_card', weight: 2 }, 'gift_card');
    expect(gc).toEqual({
      id: 'gc',
      name: '螺钿礼卡',
      rarity: 'epic',
      kind: 'gift_card',
      weight: 2,
      amount: 20,
      gift_theme: 'pearl',
      validity_days: 30,
    });
    expect(prizeMax(gc)).toBe(20);
    expect(settingsProblem(settings([gc]))).toBeNull();
    expect(settingsProblem(settings([{ ...gc, amount: 0 }]))?.problem).toBe('giftCardAmount');
    expect(settingsProblem(settings([{ ...gc, validity_days: -1 }]))?.problem).toBe('giftCardValidityDays');
    expect(settingsProblem(settings([{ ...gc, validity_days: 3651 }]))?.problem).toBe('giftCardValidityDays');
    expect(settingsProblem(settings([{ ...gc, validity_days: 0 }]))).toBeNull();
    expect(
      headline({
        kind: 'gift_card',
        amount: 0,
        detail: {
          gift_card_id: 88,
          gift_card_code: 'CBP-AAAA-BBBB-CCCC',
          share_token: 'tok_abc',
          gift_theme: 'pearl',
          gift_value: 20,
          validity_days: 30,
          expires_at: '2027-01-29T00:00:00Z',
        },
      }),
    ).toEqual({
      kind: 'gift_card',
      value: 20,
      theme: 'pearl',
      code: 'CBP-AAAA-BBBB-CCCC',
      shareToken: 'tok_abc',
      giftCardId: 88,
      validityDays: 30,
      expiresAt: '2027-01-29T00:00:00Z',
    });
  });
});

describe('first-open boost visibility and pack sticker', () => {
  const baseStatus = (
    overrides: Partial<Pick<LotteryStatus, 'active' | 'chests' | 'earn' | 'buy' | 'daily' | 'bonus'>> = {},
  ): Pick<LotteryStatus, 'active' | 'chests' | 'earn' | 'buy' | 'daily' | 'bonus'> => ({
    active: true,
    chests: 0,
    earn: {
      enabled: false,
      spend_per_chest: 50,
      daily_cap: 0,
      today_spend: 8.32,
      earned_today: 0,
      quota: 0,
      left_today: null,
    },
    buy: {
      enabled: true,
      price: 5,
      daily_cap: 5,
      bought_today: 0,
      left_today: 5,
    },
    daily: {
      enabled: true,
      threshold: 20,
      per_user: 1,
      quota: 0,
      given_today: 0,
      left_today: null,
      mine_today: 0,
      unopened: 0,
      expires_at: '2026-12-17T00:00:00+08:00',
    },
    bonus: {
      pity_epic: 30,
      pity_left: 2,
      batch_rare: 5,
      first_open_boost: 2,
      first_open_ready: true,
      earn_chests: 0,
      first_earn_pos: 0,
      next_open_boosted: false,
    },
    ...overrides,
  });

  const makeBonus = (overrides: Partial<LotteryBonus> = {}): LotteryBonus => ({
    pity_epic: 30,
    pity_left: 2,
    batch_rare: 5,
    first_open_boost: 2,
    first_open_ready: true,
    earn_chests: 0,
    first_earn_pos: 0,
    next_open_boosted: false,
    ...overrides,
  });

  it('never stamps bought-only or empty queues with the first-open sticker', () => {
    // Satone case: holding bought pack / buy-pool bonus pack only (first_earn_pos = 0).
    expect(packHasFirstOpenBoost(makeBonus(), 1, 0)).toBe(false);
    expect(packHasFirstOpenBoost(makeBonus(), 5, 0)).toBe(false);
    // Already used today's earn-pool first open.
    expect(packHasFirstOpenBoost(makeBonus({ first_open_ready: false, earn_chests: 1, first_earn_pos: 1, next_open_boosted: false }), 1, 1)).toBe(false);
    // Boost turned off.
    expect(packHasFirstOpenBoost(makeBonus({ first_open_boost: 1, earn_chests: 1, first_earn_pos: 1, next_open_boosted: false }), 1, 1)).toBe(false);
  });

  it('matches exact single and batch tear eligibility using first_earn_pos', () => {
    // Daily or earn pack is first in queue.
    const earnFirst = makeBonus({ earn_chests: 1, first_earn_pos: 1, next_open_boosted: true });
    expect(packHasFirstOpenBoost(earnFirst, 1, 1)).toBe(true);
    expect(packHasFirstOpenBoost(earnFirst, 5, 1)).toBe(true);

    // Bought pack is #1, earn pack is #2: single tear hits buy (no boost), batch tear of >=2 reaches earn (boosted).
    const buyThenEarn = makeBonus({ earn_chests: 1, first_earn_pos: 2, next_open_boosted: false });
    expect(packHasFirstOpenBoost(buyThenEarn, 1, 0)).toBe(false);
    expect(packHasFirstOpenBoost(buyThenEarn, 2, 0)).toBe(true);
    expect(packHasFirstOpenBoost(buyThenEarn, 5, 0)).toBe(true);

    // 12 bought packs ahead of earn pack: even max batch 10 does not reach position 13.
    const deepEarn = makeBonus({ earn_chests: 1, first_earn_pos: 13, next_open_boosted: false });
    expect(packHasFirstOpenBoost(deepEarn, 10, 0)).toBe(false);
  });

  it('falls back safely on older relays without pool queue metadata', () => {
    const legacyReady: LotteryBonus = {
      pity_epic: 30,
      pity_left: 2,
      batch_rare: 5,
      first_open_boost: 2,
      first_open_ready: true,
    };
    expect(packHasFirstOpenBoost(legacyReady, 1, 0)).toBe(false);
    expect(packHasFirstOpenBoost(legacyReady, 1, 1)).toBe(true);

    const legacyNextOnly: LotteryBonus = { ...legacyReady, next_open_boosted: true };
    expect(packHasFirstOpenBoost(legacyNextOnly, 1, 0)).toBe(true);
  });

  it('computes whether an earn-pool pack can still be earned today', () => {
    expect(canEarnPackToday(baseStatus())).toBe(true);
    expect(canEarnPackToday(baseStatus({ active: false }))).toBe(false);
    expect(
      canEarnPackToday(
        baseStatus({
          daily: { ...baseStatus().daily!, mine_today: 1 },
        }),
      ),
    ).toBe(false);
    expect(
      canEarnPackToday(
        baseStatus({
          daily: { ...baseStatus().daily!, left_today: 0 },
        }),
      ),
    ).toBe(false);
    expect(
      canEarnPackToday(
        baseStatus({
          daily: { ...baseStatus().daily!, enabled: false },
          earn: { ...baseStatus().earn, enabled: true, daily_cap: 3, earned_today: 1 },
        }),
      ),
    ).toBe(true);
    expect(
      canEarnPackToday(
        baseStatus({
          daily: { ...baseStatus().daily!, enabled: false },
          earn: { ...baseStatus().earn, enabled: true, daily_cap: 3, earned_today: 3 },
        }),
      ),
    ).toBe(false);
    // Forfeited at hold_cap: today_spend already met the daily threshold for all per_user slots, mine_today stayed 0.
    expect(
      canEarnPackToday(
        baseStatus({
          earn: { ...baseStatus().earn, today_spend: 25 },
          daily: { ...baseStatus().daily!, threshold: 20, per_user: 1, mine_today: 0 },
        }),
      ),
    ).toBe(false);
    // With per_user = 2 and spend $25, slot 1 may have forfeited at $20, but slot 2 ($40) is still earnable.
    expect(
      canEarnPackToday(
        baseStatus({
          earn: { ...baseStatus().earn, today_spend: 25 },
          daily: { ...baseStatus().daily!, threshold: 20, per_user: 2, mine_today: 0 },
        }),
      ),
    ).toBe(true);
    // Forfeited earn cap: spend already passed daily_cap * spend_per_chest while earned_today < daily_cap.
    expect(
      canEarnPackToday(
        baseStatus({
          daily: { ...baseStatus().daily!, enabled: false },
          earn: { ...baseStatus().earn, enabled: true, spend_per_chest: 50, daily_cap: 2, earned_today: 1, today_spend: 120 },
        }),
      ),
    ).toBe(false);
  });

  it('detects midnight and activity boundaries across Shanghai day rollovers', () => {
    const snap = {
      now: '2026-12-16T23:59:30+08:00',
      starts_at: null,
      ends_at: null,
      daily: undefined,
    };
    expect(nextBoundaryDelayMs(snap, Date.parse('2026-12-16T23:59:45+08:00'))).toBe(15_000);
    expect(statusCrossedBoundary(snap, Date.parse('2026-12-16T23:59:59+08:00'))).toBe(false);
    expect(statusCrossedBoundary(snap, Date.parse('2026-12-17T00:00:00+08:00'))).toBe(true);
    expect(nextBoundaryDelayMs(snap, Date.parse('2026-12-17T00:01:00+08:00'))).toBe(0);

    const withEnd = {
      now: '2026-12-16T12:00:00+08:00',
      starts_at: null,
      ends_at: '2026-12-16T12:05:00+08:00',
      daily: undefined,
    };
    expect(nextBoundaryDelayMs(withEnd, Date.parse('2026-12-16T12:02:00+08:00'))).toBe(180_000);
    expect(statusCrossedBoundary(withEnd, Date.parse('2026-12-16T12:05:00+08:00'))).toBe(true);
  });

  it('selects hot, muted, or hidden header badge mode accurately', () => {
    // Satone screenshot state: 0 chests, daily pack still earnable -> muted (not hot!).
    expect(firstOpenBadgeMode(baseStatus({ chests: 0 }), 1)).toBe('muted');
    // Holding only bought pack while daily is earnable -> muted.
    expect(firstOpenBadgeMode(baseStatus({ chests: 2 }), 1)).toBe('muted');
    // Holding daily/earn pack at front -> hot!
    expect(
      firstOpenBadgeMode(
        baseStatus({
          chests: 1,
          daily: { ...baseStatus().daily!, mine_today: 1, unopened: 1 },
          bonus: makeBonus({ earn_chests: 1, first_earn_pos: 1, next_open_boosted: true }),
        }),
        1,
      ),
    ).toBe('hot');
    // Holding [buy, earn]: muted for ×1, hot when user switches to ×2.
    const mixed = baseStatus({
      chests: 2,
      daily: { ...baseStatus().daily!, enabled: false },
      bonus: makeBonus({ earn_chests: 1, first_earn_pos: 2, next_open_boosted: false }),
    });
    expect(firstOpenBadgeMode(mixed, 1)).toBe('muted');
    expect(firstOpenBadgeMode(mixed, 2)).toBe('hot');
    // 0 earn chests AND cannot earn today (daily sold out, earn off) -> hidden.
    expect(
      firstOpenBadgeMode(
        baseStatus({
          chests: 2,
          daily: { ...baseStatus().daily!, left_today: 0 },
        }),
        1,
      ),
    ).toBe('hidden');
    // Activity ended and 0 earn chests -> hidden.
    expect(firstOpenBadgeMode(baseStatus({ active: false, chests: 1 }), 1)).toBe('hidden');
    // Already opened earn pack today -> hidden.
    expect(
      firstOpenBadgeMode(
        baseStatus({
          chests: 1,
          bonus: makeBonus({ first_open_ready: false, earn_chests: 1, first_earn_pos: 1, next_open_boosted: false }),
        }),
        1,
      ),
    ).toBe('hidden');
    // Older relay without earn_chests/first_earn_pos/next_open_boosted.
    const legacyBonus: LotteryBonus = {
      pity_epic: 30,
      pity_left: 2,
      batch_rare: 5,
      first_open_boost: 2,
      first_open_ready: true,
    };
    expect(firstOpenBadgeMode(baseStatus({ chests: 0, bonus: legacyBonus }), 1)).toBe('muted');
    expect(
      firstOpenBadgeMode(
        baseStatus({
          chests: 1,
          daily: { ...baseStatus().daily!, unopened: 1 },
          bonus: legacyBonus,
        }),
        1,
      ),
    ).toBe('hot');
    expect(
      firstOpenBadgeMode(
        baseStatus({
          chests: 1,
          daily: { ...baseStatus().daily!, enabled: false },
          bonus: legacyBonus,
        }),
        1,
      ),
    ).toBe('hidden');
  });
});
