import type { ModelUsage, TokenCounts, TrendPoint } from './api';
import { vendorOf, type Vendor } from './brands';
import { compact, money, percent } from './format';

export { compact, money, percent, vendorOf };
export type { Vendor };

export type Range = 'today' | 'week' | 'month' | 'quarter';

/** Default ranges for L0 / non-member accounts (never regresses L0). */
export const USER_RANGES: Range[] = ['today', 'week'];
/** Full user ranges gated by membership usage_history_days (7 / 30 / 30 / 90). */
export const ALL_USER_RANGES: Range[] = ['today', 'week', 'month', 'quarter'];
/** Admin views keep the 30-day range. */
export const ADMIN_RANGES: Range[] = ['today', 'week', 'month'];

export function rangeRequiredDays(r: Range): number {
  switch (r) {
    case 'today':
      return 1;
    case 'week':
      return 7;
    case 'month':
      return 30;
    case 'quarter':
      return 90;
  }
}

export function rangeUnlockedForDays(r: Range, maxDays: number): boolean {
  return rangeRequiredDays(r) <= Math.max(7, maxDays);
}

/** Share of prompt tokens served from cache. Input excludes cached tokens. */
export function hitRate(t: TokenCounts): number | null {
  const prompt = t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens;
  return prompt > 0 ? t.cache_read_tokens / prompt : null;
}

export function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Inclusive start and end dates for a range, in the user's local time. */
export function rangeDates(r: Range, now = new Date()): { start: string; end: string } {
  const start = new Date(now);
  if (r === 'week') start.setDate(start.getDate() - 6);
  if (r === 'month') start.setDate(start.getDate() - 29);
  if (r === 'quarter') start.setDate(start.getDate() - 89);
  return { start: ymd(start), end: ymd(now) };
}

/**
 * Every bucket in the range, filled from the relay's points (which skip
 * empty hours and days), so the chart's x-axis is continuous.
 */
export function fillTrend(points: TrendPoint[], r: Range, now = new Date()): TrendPoint[] {
  const by = new Map(points.map((p) => [p.date, p]));
  const empty = (date: string): TrendPoint => ({
    date,
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
    actual_cost: 0,
  });
  const keys: string[] = [];
  if (r === 'today') {
    const day = ymd(now);
    for (let h = 0; h <= now.getHours(); h++) keys.push(`${day} ${String(h).padStart(2, '0')}:00`);
  } else {
    const d = new Date(now);
    const offset = r === 'week' ? 6 : r === 'month' ? 29 : 89;
    d.setDate(d.getDate() - offset);
    while (ymd(d) <= ymd(now)) {
      keys.push(ymd(d));
      d.setDate(d.getDate() + 1);
    }
  }
  return keys.map((k) => by.get(k) ?? empty(k));
}

export interface VendorUsage extends ModelUsage {
  vendor: Vendor;
  models: string[];
  modelRows: ModelUsage[];
}

/** Per-model rows summed per vendor, most expensive first. */
export function byVendor(rows: ModelUsage[]): VendorUsage[] {
  const out = new Map<string, VendorUsage>();
  for (const r of rows) {
    const v = vendorOf(r.model);
    const cur = out.get(v.id);
    if (!cur) {
      out.set(v.id, { ...r, vendor: v, models: [r.model], modelRows: [r] });
      continue;
    }
    cur.requests += r.requests;
    cur.input_tokens += r.input_tokens;
    cur.output_tokens += r.output_tokens;
    cur.cache_creation_tokens += r.cache_creation_tokens;
    cur.cache_read_tokens += r.cache_read_tokens;
    cur.total_tokens += r.total_tokens;
    cur.actual_cost += r.actual_cost;
    cur.models.push(r.model);
    cur.modelRows.push(r);
  }
  for (const v of out.values()) {
    v.modelRows.sort((a, b) => b.actual_cost - a.actual_cost || b.total_tokens - a.total_tokens);
  }
  return [...out.values()].sort((a, b) => b.actual_cost - a.actual_cost || b.total_tokens - a.total_tokens);
}
