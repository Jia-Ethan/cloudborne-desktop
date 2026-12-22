import { useEffect, useState } from 'react';
import type { Rates } from '../api';
import { BRANDS, DISCOUNT_PLATFORMS } from '../brands';
import { useI18n } from '../i18n';
import { Logo, type LogoId } from './Logo';

const DISCOUNT_BRANDS: { platform: string; name: string; logo: LogoId; cny?: boolean }[] = DISCOUNT_PLATFORMS.flatMap(
  (p) => {
    const b = BRANDS[p];
    return b?.logo ? [{ platform: p, name: b.name, logo: b.logo, cny: b.cny }] : [];
  },
);

/**
 * Share of the official price, 0–1. Balance is topped up at ¥1 = $1. A model
 * listed at its official dollar price costs ¥rate per official dollar
 * (¥cnyPerUsd), so the share is rate / cnyPerUsd. A model listed at its
 * official yuan price costs ¥rate per official yuan, so the share is the rate.
 */
export function share(rate: number, cnyPerUsd: number, cny = false): number {
  return cny ? rate : rate / cnyPerUsd;
}

/**
 * The share in 折 (tenths), rounded up so we never claim more than the real
 * discount. Below 1折 a second decimal keeps account-specific rates apart
 * (0.25 and 0.3 on GPT are 0.35折 and 0.42折, not both 0.5折).
 */
export function zhe(s: number): number {
  const digits = s < 0.1 ? 100 : 10;
  return Math.ceil(s * 10 * digits - 1e-6) / digits;
}

/** The same share as a percentage of the official price, one decimal, rounded up. */
export function percent(s: number): number {
  return Math.ceil(s * 1000 - 1e-6) / 10;
}

export function DiscountBar({ rates }: { rates: Rates | null }) {
  const { t } = useI18n();
  const items = DISCOUNT_BRANDS.flatMap((b) => {
    const r = rates?.rates.find((x) => x.platform === b.platform);
    const s = r && rates ? share(r.rate, rates.cny_per_usd, b.cny) : 1;
    return s < 1 ? [{ ...b, value: zhe(s), pct: percent(s) }] : [];
  });
  const [i, setI] = useState(0);

  useEffect(() => {
    if (items.length < 2) return;
    const id = setInterval(() => setI((n) => n + 1), 3200);
    return () => clearInterval(id);
  }, [items.length]);

  if (items.length === 0) return null;
  const cur = items[i % items.length];
  return (
    <div className="discount">
      <div className="discount-copy">
        <span className="size-1.5 shrink-0 rounded-full bg-[#df7850]" aria-hidden />
        <span className="discount-prefix">{t('hub.discountPrefix')}</span>
        <span key={cur.platform} className="discount-text">
          {t('hub.discountItem', { name: cur.name, value: cur.value, pct: cur.pct })}
        </span>
      </div>
      <div className="discount-logos">
        {items.map((b, n) => (
          <button
            key={b.platform}
            type="button"
            className={`discount-logo ${n === i % items.length ? 'on' : ''}`}
            title={`${b.name} · ${t('hub.discountItem', { name: b.name, value: b.value, pct: b.pct })}`}
            onClick={() => setI(n)}
          >
            <Logo id={b.logo} className="size-[14px]" />
          </button>
        ))}
      </div>
    </div>
  );
}
