import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { api, errorText, type ModelPlazaGroup, type ModelPlazaResponse, type PublicSettings } from '../api';
import { brandOf } from '../brands';
import { canonicalModelLabel, curatePlazaModels } from '../curatedModels';
import { useI18n } from '../i18n';
import { normalizeTierCode } from '../membership';
import { BrandMark } from './BrandMark';
import { Icon } from './Icon';

function pricePerMillion(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  // Relay pricing is per-token USD when < 0.01, or already per-1M when >= 0.01; detect safely
  const perM = v > 0 && v < 0.005 ? v * 1_000_000 : v;
  if (perM === 0) return '$0';
  if (perM < 0.01) return `$${perM.toFixed(4)}`;
  if (perM < 1) return `$${perM.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`;
  return `$${perM.toFixed(2).replace(/\.00$/, '')}`;
}

export function ModelPlazaView({
  publicSettings,
  onCreateKeyForGroup,
}: {
  publicSettings?: PublicSettings | null;
  onCreateKeyForGroup: (groupId: number) => void;
}) {
  const { t } = useI18n();
  const [data, setData] = useState<ModelPlazaResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [platform, setPlatform] = useState('all');
  const [query, setQuery] = useState('');
  const [curatedOnly, setCuratedOnly] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.modelPlaza();
      setData(res);
      setError('');
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (publicSettings && !publicSettings.model_plaza_enabled) {
      setLoading(false);
      return;
    }
    void load();
  }, [load, publicSettings]);

  const platforms = useMemo(() => {
    const set = new Set<string>();
    for (const g of data?.groups ?? []) {
      if (g.platform) set.add(g.platform.toLowerCase());
    }
    return [...set];
  }, [data]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.groups ?? [])
      .filter((g) => platform === 'all' || g.platform.toLowerCase() === platform)
      .map((g) => {
        const rawModels = g.models ?? [];
        if (!q) {
          const shownModels = curatedOnly ? curatePlazaModels(rawModels, g.platform) : rawModels;
          return { ...g, models: shownModels };
        }
        const groupMatch = g.name.toLowerCase().includes(q) || (g.description ?? '').toLowerCase().includes(q);
        const matchingModels = rawModels.filter(
          (m) =>
            m.name.toLowerCase().includes(q) ||
            canonicalModelLabel(m.name).toLowerCase().includes(q),
        );
        if (matchingModels.length > 0) return { ...g, models: matchingModels };
        if (groupMatch) {
          return {
            ...g,
            models: curatedOnly ? curatePlazaModels(rawModels, g.platform) : rawModels,
          };
        }
        return null;
      })
      .filter((x): x is ModelPlazaGroup => x !== null);
  }, [data, platform, query, curatedOnly]);

  if (publicSettings && !publicSettings.model_plaza_enabled) {
    return (
      <div className="main-scroll">
        <div className="main-column">
          <p className="usage-empty">{t('plaza.disabled')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise flex-wrap gap-2" style={{ '--i': 0 } as CSSProperties}>
          <div className="min-w-0 flex-1">
            <h1 className="text-[18px] font-semibold tracking-tight">{t('plaza.title')}</h1>
            {data?.description && <p className="mt-0.5 text-[13px] text-ink-2">{data.description}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="seg" role="group" aria-label={t('plaza.title')}>
              <button
                type="button"
                className={curatedOnly ? 'on' : ''}
                onClick={() => setCuratedOnly(true)}
              >
                {t('plaza.filterCurated')}
              </button>
              <button
                type="button"
                className={!curatedOnly ? 'on' : ''}
                onClick={() => setCuratedOnly(false)}
              >
                {t('plaza.filterAll')}
              </button>
            </div>
            <input
              className="field h-9 w-48 text-xs"
              value={query}
              placeholder={t('plaza.search')}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="usage-refresh" disabled={loading} onClick={() => void load()} aria-label={t('usage.refresh')}>
              <Icon name="refresh" className={`size-[15px] ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {platforms.length > 1 && (
          <div className="mb-4 flex flex-wrap gap-1.5 rise" style={{ '--i': 1 } as CSSProperties}>
            <button
              type="button"
              className={`btn h-8 px-3 text-xs ${platform === 'all' ? 'btn-primary' : 'btn-quiet'}`}
              onClick={() => setPlatform('all')}
            >
              {t('plaza.allPlatforms')}
            </button>
            {platforms.map((p) => (
              <button
                key={p}
                type="button"
                className={`btn h-8 px-3 text-xs ${platform === p ? 'btn-primary' : 'btn-quiet'}`}
                onClick={() => setPlatform(p)}
              >
                <BrandMark platform={p} />
                {brandOf(p).name}
              </button>
            ))}
          </div>
        )}

        {error && <div className="usage-error rise">{error}</div>}

        {loading ? (
          <div className="grid gap-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="card plaza-group-card">
                <div className="cb-sk-bone h-5 w-44" />
                <div className="cb-sk-bone h-20 w-full" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <p className="usage-empty">{t('plaza.empty')}</p>
        ) : (
          <div className="grid gap-3">
            {filtered.map((g, i) => {
              const effRate = g.user_rate_multiplier && g.user_rate_multiplier > 0 ? g.user_rate_multiplier : g.rate_multiplier;
              const discounted = g.user_rate_multiplier != null && g.user_rate_multiplier > 0 && g.user_rate_multiplier < g.rate_multiplier;
              return (
                <section key={g.id} className="card plaza-group-card rise" style={{ '--i': Math.min(i + 1, 8) } as CSSProperties}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <BrandMark platform={g.platform} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="truncate text-[15px] font-semibold">{g.name}</h2>
                          {g.min_membership_tier && (
                            <span className="cb-tier-tag cb-tier-tag--compact" data-tier={g.min_membership_tier}>
                              {t('member.exclusiveTag', { tier: t(`member.tier.${normalizeTierCode(g.min_membership_tier)}`) })}
                            </span>
                          )}
                          <span className="rounded-md bg-quiet px-2 py-0.5 text-xs font-semibold tabular-nums text-ink">
                            {t('plaza.myRate', { rate: effRate })}
                          </span>
                          {discounted && (
                            <span className="text-xs tabular-nums text-ink-3 line-through">
                              {t('plaza.baseRate', { rate: g.rate_multiplier })}
                            </span>
                          )}
                          {g.peak_rate_enabled && g.peak_rate_multiplier > 0 && (
                            <span className="rounded-md bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium text-warn tabular-nums">
                              {t('groups.peakBadge', { rate: g.peak_rate_multiplier })}
                            </span>
                          )}
                        </div>
                        {g.description && <p className="mt-0.5 text-xs text-ink-3">{g.description}</p>}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-ink-3 tabular-nums">{t('plaza.modelsCount', { n: g.models?.length ?? 0 })}</span>
                      <button className="btn btn-quiet h-8 px-3 text-xs" onClick={() => onCreateKeyForGroup(g.id)}>
                        <Icon name="plus" className="size-3.5" />
                        {t('plaza.createKey')}
                      </button>
                    </div>
                  </div>

                  {g.models && g.models.length > 0 && (
                    <div className="overflow-x-auto">
                      <div className="plaza-model-row text-[11px] font-semibold uppercase tracking-wide text-ink-3">
                        <span>{t('usage.model')}</span>
                        <span>{t('plaza.inputPrice')}</span>
                        <span>{t('plaza.outputPrice')}</span>
                        <span>{t('plaza.cacheRead')}</span>
                      </div>
                      {g.models.map((m) => (
                        <div key={m.name} className="plaza-model-row tabular-nums">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-ink" title={m.name}>
                              {canonicalModelLabel(m.name)}
                            </span>
                            <code className="hidden truncate text-[11.5px] text-ink-3 sm:inline" title={m.name}>
                              {m.name}
                            </code>
                          </div>
                          <span>{pricePerMillion(m.pricing?.input_price ?? m.official_pricing?.input_price)}</span>
                          <span>{pricePerMillion(m.pricing?.output_price ?? m.official_pricing?.output_price)}</span>
                          <span className="text-ink-2">{pricePerMillion(m.pricing?.cache_read_price ?? m.official_pricing?.cache_read_price)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
