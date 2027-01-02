/**
 * Canonical number, token, currency, and percentage formatters for Cloudborne Desktop.
 *
 * Fixes the v0.9 compact() regex bug where `/\.?0+(?=[KMB])/` stripped
 * significant trailing zeros on integer values >= 100 (e.g. 270M -> 27M, 100K -> 1K).
 */

const COMPACT_UNITS: readonly [number, string][] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

/** Strip trailing fractional zeros only (never integer trailing zeros). */
function trimFraction(s: string): string {
  return s.includes('.') ? s.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1') : s;
}

/**
 * Compact count with unit rollover:
 * 950 -> "950", 1234 -> "1.23K", 100_000 -> "100K",
 * 270_000_000 -> "270M", 999_999 -> "1M", 1_000_000_000_000 -> "1T".
 */
export function compact(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs === 0) return '0';

  for (let i = 0; i < COMPACT_UNITS.length; i++) {
    const [unitValue, suffix] = COMPACT_UNITS[i];
    if (abs >= unitValue) {
      const scaled = abs / unitValue;
      const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
      const rounded = Number(scaled.toFixed(digits));
      if (rounded >= 1000 && i > 0) {
        const [nextValue, nextSuffix] = COMPACT_UNITS[i - 1];
        const nextScaled = abs / nextValue;
        const nextDigits = nextScaled >= 100 ? 0 : nextScaled >= 10 ? 1 : 2;
        return `${sign}${trimFraction(nextScaled.toFixed(nextDigits))}${nextSuffix}`;
      }
      return `${sign}${trimFraction(scaled.toFixed(digits))}${suffix}`;
    }
  }
  const whole = Math.round(abs);
  if (whole >= 1000) return `${sign}1K`;
  return `${whole === 0 ? '' : sign}${whole}`;
}

/**
 * Adaptive USD formatter so small per-request costs never truncate to $0.00.
 * Handles negative amounts cleanly (-$5.00, not $-5.0000).
 */
export function money(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 0.0001) return sign ? '>-$0.0001' : '<$0.0001';
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`;
  if (abs < 1) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * Exact integer-cent ceiling fee calculation so floating-point products like
 * 14 * 1% or 185 * 0.6% never drift upward by an extra cent.
 */
export function computeRechargeFee(amountCny: number, feeRatePercent: number): number {
  if (!Number.isFinite(amountCny) || !Number.isFinite(feeRatePercent) || amountCny <= 0 || feeRatePercent <= 0) {
    return 0;
  }
  const amountCents = BigInt(Math.round(amountCny * 100));
  // Scale percentage (e.g. 0.6%, 1.5%, 1%) by 10,000 -> micro-percent; divide by 1,000,000 with exact integer ceiling.
  const rateMicro = BigInt(Math.round(feeRatePercent * 10_000));
  const feeCents = (amountCents * rateMicro + 999_999n) / 1_000_000n;
  return Number(feeCents) / 100;
}

/** Fixed 2-decimal USD amount with clean negative sign placement. */
export function dollars(n: number): string {
  if (!Number.isFinite(n) || Object.is(n, -0) || n === 0) return '$0.00';
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

/** Fixed 2-decimal USD amount with thousands grouping (e.g. $99,989,610.45). */
export function dollarsGrouped(n: number): string {
  if (!Number.isFinite(n) || Object.is(n, -0) || n === 0) return '$0.00';
  const fixed = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (fixed === '0.00') return '$0.00';
  return `${n < 0 ? '-' : ''}$${fixed}`;
}

/** Signed USD delta (+$1.25 / -$1.25 / $0.00). */
export function signedDollars(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0.00';
  return n > 0 ? `+${dollars(n)}` : `−${dollars(Math.abs(n))}`;
}

/** CNY formatter with trimmed or fixed 2 decimals. */
export function cny(n: number, trim = false): string {
  if (!Number.isFinite(n) || n === 0) return trim ? '¥0' : '¥0.00';
  const sign = n < 0 ? '-' : '';
  const body = Math.abs(n).toFixed(2);
  return `${sign}¥${trim ? trimFraction(body) : body}`;
}

export function percent(x: number | null): string {
  return x === null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(1)}%`;
}

export function formatInt(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString() : '0';
}
