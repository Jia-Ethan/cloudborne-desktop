import { describe, expect, it } from 'vitest';
import { cny, compact, computeRechargeFee, dollars, dollarsGrouped, money, percent, signedDollars } from './format';

describe('format', () => {
  it('preserves trailing integer zeros in compact()', () => {
    expect(compact(0)).toBe('0');
    expect(compact(950)).toBe('950');
    expect(compact(999.6)).toBe('1K');
    expect(compact(1000)).toBe('1K');
    expect(compact(1234)).toBe('1.23K');
    expect(compact(12_500)).toBe('12.5K');
    expect(compact(100_000)).toBe('100K');
    expect(compact(200_000)).toBe('200K');
    expect(compact(999_500)).toBe('1M');
    expect(compact(999_999)).toBe('1M');
    expect(compact(3_000_000)).toBe('3M');
    expect(compact(13_400_000)).toBe('13.4M');
    expect(compact(100_000_000)).toBe('100M');
    expect(compact(200_000_000)).toBe('200M');
    expect(compact(270_000_000)).toBe('270M');
    expect(compact(269_800_000)).toBe('270M');
    expect(compact(456_000_000)).toBe('456M');
    expect(compact(500_000_000)).toBe('500M');
    expect(compact(999_600_000)).toBe('1B');
    expect(compact(2_100_000_000)).toBe('2.1B');
    expect(compact(100_000_000_000)).toBe('100B');
    expect(compact(1_000_000_000_000)).toBe('1T');
    expect(compact(-270_000_000)).toBe('-270M');
  });

  it('formats positive and negative USD amounts cleanly', () => {
    expect(money(0)).toBe('$0');
    expect(money(0.00001)).toBe('<$0.0001');
    expect(money(-0.00001)).toBe('>-$0.0001');
    expect(money(0.00042)).toBe('$0.0004');
    expect(money(0.5)).toBe('$0.500');
    expect(money(12.3456)).toBe('$12.35');
    expect(money(-5)).toBe('-$5.00');
    expect(money(-0.25)).toBe('-$0.250');
    expect(dollars(0)).toBe('$0.00');
    expect(dollars(-0)).toBe('$0.00');
    expect(dollars(-5.5)).toBe('-$5.50');
    expect(dollarsGrouped(0)).toBe('$0.00');
    expect(dollarsGrouped(-0)).toBe('$0.00');
    expect(dollarsGrouped(-0.001)).toBe('$0.00');
    expect(dollarsGrouped(48.2)).toBe('$48.20');
    expect(dollarsGrouped(-5.5)).toBe('-$5.50');
    expect(dollarsGrouped(99989610.45)).toBe('$99,989,610.45');
    expect(dollarsGrouped(-1234567.89)).toBe('-$1,234,567.89');
    expect(signedDollars(2.5)).toBe('+$2.50');
    expect(signedDollars(-2.5)).toBe('−$2.50');
    expect(cny(500, true)).toBe('¥500');
    expect(cny(500, false)).toBe('¥500.00');
    expect(cny(12.5, true)).toBe('¥12.5');
    expect(percent(0.948)).toBe('94.8%');
    expect(percent(null)).toBe('—');
  });

  it('computes recharge fees in exact integer cents without float ceiling drift', () => {
    expect(computeRechargeFee(14, 1)).toBe(0.14);
    expect(computeRechargeFee(185, 0.6)).toBe(1.11);
    expect(computeRechargeFee(74, 1.5)).toBe(1.11);
    expect(computeRechargeFee(100, 0)).toBe(0);
    expect(computeRechargeFee(100, 0.33)).toBe(0.33);
    expect(computeRechargeFee(1, 0.6)).toBe(0.01);
  });
});
