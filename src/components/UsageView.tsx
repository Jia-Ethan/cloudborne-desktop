import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  api,
  errorText,
  type ExportedFile,
  type PublicSettings,
  type ToolId,
  type UsageKey,
  type UsageQuery,
  type UsageSnapshot,
  type UsageStats,
  type UserMembershipInfo,
} from '../api';
import { useI18n } from '../i18n';
import { getEffectiveUserPerks, getTierDisplayName, normalizeTierCode } from '../membership';
import {
  ALL_USER_RANGES,
  byVendor,
  compact,
  fillTrend,
  hitRate,
  money,
  percent,
  rangeDates,
  rangeUnlockedForDays,
  type Range,
  type Vendor,
} from '../usage';
import { Icon } from './Icon';
import { Logo } from './Logo';
import { MonthlyStatementModal } from './MonthlyStatementModal';
import { ToolGlyph } from './ToolGlyph';
import { UsageChart, type Metric } from './UsageChart';
import { UsageRecordsView } from './UsageRecordsView';

export function UsageView({
  membership,
  publicSettings,
  onOpenMembership,
  onToast,
}: {
  membership?: UserMembershipInfo | null;
  publicSettings?: PublicSettings | null;
  onOpenMembership?: () => void;
  onToast?: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');
  const perks = useMemo(() => getEffectiveUserPerks(membership), [membership]);

  const [tab, setTab] = useState<'summary' | 'records'>('summary');
  const [range, setRange] = useState<Range>('week');
  const [tool, setTool] = useState<ToolId | 'all'>('all');
  const [metric, setMetric] = useState<Metric>('tokens');
  const [keys, setKeys] = useState<UsageKey[]>([]);
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [snap, setSnap] = useState<UsageSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expandedVendors, setExpandedVendors] = useState<Record<string, boolean>>({});
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvFile, setCsvFile] = useState<ExportedFile | null>(null);
  const [statementOpen, setStatementOpen] = useState(false);
  // Drops responses from a filter the user has already moved away from.
  const generation = useRef(0);

  useEffect(() => {
    api.usageKeys().then(setKeys, () => {});
  }, []);

  // If account switches to a lower tier where current range is locked, snap back to 'week'.
  useEffect(() => {
    if (!rangeUnlockedForDays(range, perks.usage_history_days)) {
      setRange('week');
    }
  }, [range, perks.usage_history_days]);

  const toolKey = keys.find((k) => k.tool === tool);
  const query = useMemo((): UsageQuery | null => {
    if (tool !== 'all' && !toolKey) return null;
    const { start, end } = rangeDates(range);
    return {
      start_date: start,
      end_date: end,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(toolKey ? { api_key_id: toolKey.id } : {}),
    };
  }, [range, tool, toolKey]);

  const load = useCallback(async () => {
    const g = ++generation.current;
    setBusy(true);
    setError('');
    if (!query) {
      setStats(null);
      setSnap(null);
      setBusy(false);
      return;
    }
    try {
      const [s, sn] = await Promise.all([
        api.usageStats(query),
        api.usageSnapshot({ ...query, granularity: range === 'today' ? 'hour' : 'day' }),
      ]);
      if (g !== generation.current) return;
      setStats(s);
      setSnap(sn);
    } catch (e) {
      if (g === generation.current) setError(errorText(e, t('common.genericError')));
    } finally {
      if (g === generation.current) setBusy(false);
    }
  }, [query, range, t]);

  useEffect(() => {
    if (tab === 'summary') void load();
  }, [load, tab]);

  const trend = useMemo(() => fillTrend(snap?.trend ?? [], range), [snap, range]);
  const vendors = useMemo(() => byVendor(snap?.models ?? []), [snap]);
  const totalVendorCost = useMemo(() => vendors.reduce((sum, v) => sum + v.actual_cost, 0), [vendors]);
  const tools = useMemo(
    () => keys.flatMap((k) => (k.tool ? [k.tool] : [])).filter((x, i, a) => a.indexOf(x) === i),
    [keys],
  );

  const hit = stats
    ? hitRate({
        input_tokens: stats.total_input_tokens,
        output_tokens: stats.total_output_tokens,
        cache_creation_tokens: stats.total_cache_creation_tokens,
        cache_read_tokens: stats.total_cache_read_tokens,
      })
    : null;

  async function handleExportCsv() {
    if (!perks.usage_export_csv) {
      onToast?.(t('usage.csvLockedHint'));
      onOpenMembership?.();
      return;
    }
    const { start, end } = rangeDates(range);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setCsvBusy(true);
    try {
      const file = await api.usageExportCsv(start, end, tz, toolKey?.id ?? null);
      setCsvFile(file);
      onToast?.(t('usage.csvSaved', { name: file.filename }));
    } catch (e) {
      onToast?.(errorText(e, t('common.genericError')));
    } finally {
      setCsvBusy(false);
    }
  }

  function handleSelectRange(r: Range) {
    if (!rangeUnlockedForDays(r, perks.usage_history_days)) {
      const needTier = r === 'quarter' ? t('member.tier.L3') : t('member.tier.L1');
      onToast?.(t('usage.rangeLockedHint', { tier: needTier }));
      onOpenMembership?.();
      return;
    }
    setRange(r);
  }

  const savingsTotal = membership?.member_savings_total_usd ?? 0;
  const savings30d = membership?.member_savings_30d_usd ?? 0;
  const tierCode = normalizeTierCode(membership?.current_tier?.code);

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise flex-wrap gap-2" style={{ '--i': 0 } as CSSProperties}>
          <div className="usage-tabs seg" role="tablist">
            <button role="tab" aria-selected={tab === 'summary'} className={tab === 'summary' ? 'on' : ''} onClick={() => setTab('summary')}>
              {t('usage.summary')}
            </button>
            <button role="tab" aria-selected={tab === 'records'} className={tab === 'records' ? 'on' : ''} onClick={() => setTab('records')}>
              {t('usage.records')}
            </button>
          </div>

          {tab === 'summary' && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="seg" role="tablist">
                {ALL_USER_RANGES.map((r) => {
                  const unlocked = rangeUnlockedForDays(r, perks.usage_history_days);
                  return (
                    <button
                      key={r}
                      role="tab"
                      aria-selected={range === r}
                      className={`${range === r ? 'on' : ''} ${unlocked ? '' : 'opacity-60'}`}
                      onClick={() => handleSelectRange(r)}
                    >
                      {!unlocked && <Icon name="lock" className="mr-1 inline size-3" />}
                      {t(`usage.range.${r}`)}
                    </button>
                  );
                })}
              </div>

              {tools.length > 0 && (
                <div className="seg" role="tablist">
                  <button role="tab" aria-selected={tool === 'all'} className={tool === 'all' ? 'on' : ''} onClick={() => setTool('all')}>
                    {t('usage.allTools')}
                  </button>
                  {tools.map((id) => (
                    <button
                      key={id}
                      role="tab"
                      aria-selected={tool === id}
                      className={tool === id ? 'on' : ''}
                      title={keys.find((k) => k.tool === id)?.name}
                      onClick={() => setTool(id)}
                    >
                      <ToolGlyph id={id} size="xs" />
                    </button>
                  ))}
                </div>
              )}

              <button
                className="btn btn-quiet h-8 px-2.5 text-xs"
                disabled={csvBusy}
                title={perks.usage_export_csv ? t('usage.exportCsv') : t('usage.csvLockedHint')}
                onClick={handleExportCsv}
              >
                <Icon name={perks.usage_export_csv ? 'download' : 'lock'} className="size-3.5" />
                {csvBusy ? t('usage.exportingCsv') : t('usage.exportCsv')}
              </button>

              <button
                className="btn btn-quiet h-8 px-2.5 text-xs"
                title={perks.monthly_statement_export ? t('usage.monthlyStatement') : t('usage.statementLockedHint')}
                onClick={() => {
                  if (!perks.monthly_statement_export) {
                    onToast?.(t('usage.statementLockedHint'));
                    onOpenMembership?.();
                    return;
                  }
                  setStatementOpen(true);
                }}
              >
                <Icon name={perks.monthly_statement_export ? 'receipt' : 'lock'} className="size-3.5" />
                {t('usage.monthlyStatement')}
              </button>

              <button className="usage-refresh" title={t('usage.refresh')} aria-label={t('usage.refresh')} disabled={busy} onClick={() => void load()}>
                <Icon name="refresh" className={`size-[15px] ${busy ? 'animate-spin' : ''}`} />
              </button>
            </div>
          )}
        </div>

        {tab === 'records' ? (
          <UsageRecordsView
            embedded
            usageHistoryDays={perks.usage_history_days}
            allowErrors={Boolean(publicSettings?.allow_user_view_error_requests)}
            onUpgrade={onOpenMembership}
          />
        ) : (
          <>
            {csvFile && (
              <div className="usage-savings-strip rise">
                <span className="text-[13px] text-ink-2">{t('usage.csvSaved', { name: csvFile.filename })}</span>
                <button
                  className="btn btn-quiet h-7 px-2.5 text-xs"
                  onClick={() => api.openExportedFile(csvFile.path).catch((e) => onToast?.(errorText(e, t('common.genericError'))))}
                >
                  <Icon name="externalLink" className="size-3.5" />
                  {t('usage.openFile')}
                </button>
              </div>
            )}

            {membership?.eligible && savingsTotal >= 0.01 && (
              <div className="usage-savings-strip rise" style={{ '--i': 0 } as CSSProperties}>
                <div className="flex items-center gap-2.5">
                  <span className="cb-tier-tag cb-tier-tag--compact" data-tier={tierCode}>
                    {isZh ? getTierDisplayName(membership.current_tier, true) : tierCode}
                  </span>
                  <div className="text-[13px]">
                    <span className="text-ink-2">{t('member.savingsStripTitle')}</span>{' '}
                    <strong className="font-bold tabular-nums text-ok">{money(savingsTotal)}</strong>
                    {savings30d >= 0.01 && (
                      <span className="ml-2 text-xs text-ink-3 tabular-nums">· {t('member.savings30d', { amount: money(savings30d) })}</span>
                    )}
                  </div>
                </div>
                {onOpenMembership && (
                  <button className="btn btn-quiet h-7 px-2.5 text-xs" onClick={onOpenMembership}>
                    {t('member.viewPerks')}
                  </button>
                )}
              </div>
            )}

            {error && <div className="usage-error rise">{error}</div>}

            <div className="usage-stats rise" style={{ '--i': 1 } as CSSProperties}>
              <Stat label={t('usage.cost')} value={stats ? money(stats.total_actual_cost) : '—'} />
              <Stat label={t('usage.requests')} value={stats ? compact(stats.total_requests) : '—'} />
              <Stat label={t('usage.tokens')} value={stats ? compact(stats.total_tokens) : '—'} />
              <Stat label={t('usage.hitRate')} value={percent(hit)} />
            </div>

            <section className="card usage-card rise" style={{ '--i': 2 } as CSSProperties}>
              <div className="usage-card-head">
                <h2>{t('usage.trend')}</h2>
                <div className="seg seg-sm" role="tablist">
                  {(['tokens', 'cost'] as Metric[]).map((m) => (
                    <button key={m} role="tab" aria-selected={metric === m} className={metric === m ? 'on' : ''} onClick={() => setMetric(m)}>
                      {t(`usage.metric.${m}`)}
                    </button>
                  ))}
                </div>
              </div>
              <UsageChart points={trend} metric={metric} hourly={range === 'today'} />
            </section>

            <section className="card usage-card rise" style={{ '--i': 3 } as CSSProperties}>
              <div className="usage-card-head">
                <h2>{t('usage.models')}</h2>
              </div>
              {vendors.length === 0 ? (
                <p className="usage-empty">{busy ? t('common.wait') : t('usage.none')}</p>
              ) : (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t('usage.vendor')}</th>
                      <th>{t('usage.requests')}</th>
                      <th>{t('usage.tokens')}</th>
                      <th>{t('usage.hitRate')}</th>
                      <th>{t('usage.cost')}</th>
                      <th>{t('usage.share')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {vendors.map((v) => {
                      const open = Boolean(expandedVendors[v.vendor.id]);
                      const hasChildren = v.modelRows.length > 0;
                      const share = totalVendorCost > 0 ? v.actual_cost / totalVendorCost : null;
                      return (
                        <Fragment key={v.vendor.id}>
                          <tr
                            className={hasChildren ? 'usage-vendor-row' : undefined}
                            onClick={() =>
                              hasChildren && setExpandedVendors((prev) => ({ ...prev, [v.vendor.id]: !prev[v.vendor.id] }))
                            }
                          >
                            <td className="usage-model" title={v.models.join('\n')}>
                              <span className="inline-flex items-center gap-1.5">
                                {hasChildren && (
                                  <Icon
                                    name="chevronRight"
                                    className={`size-3 text-ink-3 transition-transform ${open ? 'rotate-90' : ''}`}
                                  />
                                )}
                                <VendorName vendor={v.vendor} fallback={t('usage.otherVendor')} />
                              </span>
                            </td>
                            <td>{compact(v.requests)}</td>
                            <td>{compact(v.total_tokens)}</td>
                            <td>{percent(hitRate(v))}</td>
                            <td>{money(v.actual_cost)}</td>
                            <td>{percent(share)}</td>
                          </tr>
                          {open &&
                            v.modelRows.map((m) => {
                              const mShare = totalVendorCost > 0 ? m.actual_cost / totalVendorCost : null;
                              return (
                                <tr key={`${v.vendor.id}:${m.model}`} className="usage-child-row">
                                  <td title={m.model}>{m.model}</td>
                                  <td>{compact(m.requests)}</td>
                                  <td>{compact(m.total_tokens)}</td>
                                  <td>{percent(hitRate(m))}</td>
                                  <td>{money(m.actual_cost)}</td>
                                  <td>{percent(mShare)}</td>
                                </tr>
                              );
                            })}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}
      </div>

      {statementOpen && <MonthlyStatementModal onClose={() => setStatementOpen(false)} onToast={onToast} />}
    </div>
  );
}

function VendorMark({ vendor }: { vendor: Vendor }) {
  return (
    <span className="usage-vendor-mark" aria-hidden>
      {vendor.logo && <Logo id={vendor.logo} className="size-[13px]" />}
    </span>
  );
}

function VendorName({ vendor, fallback }: { vendor: Vendor; fallback: string }) {
  return (
    <span className="inline-flex items-center gap-2">
      <VendorMark vendor={vendor} />
      {vendor.name || fallback}
    </span>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="usage-stat">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}
