import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText, type ExportedFile, type UsageMonthlyStatement } from '../api';
import { compact, money } from '../format';
import { useI18n } from '../i18n';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

function currentYearMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function recentMonths(count = 12): string[] {
  const out: string[] = [];
  const d = new Date();
  d.setDate(1);
  for (let i = 0; i < count; i++) {
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    d.setMonth(d.getMonth() - 1);
  }
  return out;
}

export function MonthlyStatementModal({
  onClose,
  onToast,
}: {
  onClose: () => void;
  onToast?: (msg: string) => void;
}) {
  const { t } = useI18n();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [month, setMonth] = useState(currentYearMonth);
  const [data, setData] = useState<UsageMonthlyStatement | null>(null);
  const [loadedMonth, setLoadedMonth] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<ExportedFile | null>(null);
  const loadGenRef = useRef(0);
  const exportGenRef = useRef(0);

  const load = useCallback(async () => {
    const g = ++loadGenRef.current;
    const reqMonth = month;
    setLoading(true);
    setError('');
    setExported(null);
    setData(null);
    setLoadedMonth('');
    try {
      const res = await api.usageMonthlyStatement(reqMonth, tz);
      if (g !== loadGenRef.current) return;
      setData(res);
      setLoadedMonth(reqMonth);
    } catch (e) {
      if (g !== loadGenRef.current) return;
      setError(errorText(e, t('common.genericError')));
      setData(null);
      setLoadedMonth('');
    } finally {
      if (g === loadGenRef.current) setLoading(false);
    }
  }, [month, tz, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleExport() {
    if (loading || !data || loadedMonth !== month) return;
    const reqMonth = month;
    const g = ++exportGenRef.current;
    setExporting(true);
    try {
      const file = await api.usageMonthlyStatementExport(reqMonth, tz);
      if (g !== exportGenRef.current || reqMonth !== month) return;
      setExported(file);
      onToast?.(t('usage.statementSaved', { name: file.filename }));
    } catch (e) {
      if (g === exportGenRef.current) onToast?.(errorText(e, t('common.genericError')));
    } finally {
      if (g === exportGenRef.current) setExporting(false);
    }
  }

  return (
    <Dialog
      title={t('usage.statementTitle')}
      wide
      onClose={onClose}
      footer={
        <>
          {exported && (
            <button
              className="btn btn-quiet mr-auto"
              onClick={() => api.openExportedFile(exported.path).catch((e) => onToast?.(errorText(e, t('common.genericError'))))}
            >
              <Icon name="externalLink" className="size-3.5" />
              {t('usage.openFile')} ({exported.filename})
            </button>
          )}
          <button className="btn btn-quiet" onClick={onClose}>
            {t('common.close')}
          </button>
          <button className="btn btn-primary" disabled={exporting || loading || !data || loadedMonth !== month} onClick={handleExport}>
            <Icon name="download" className="size-4" />
            {exporting ? t('common.wait') : t('usage.statementExportMd')}
          </button>
        </>
      }
    >
      <div className="grid gap-4">
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-[13px] text-ink-2">
            <span>{t('usage.statementMonth')}</span>
            <select className="field h-8 w-auto px-2.5 text-xs" value={month} onChange={(e) => setMonth(e.target.value)}>
              {recentMonths(12).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          {data?.tier_name && (
            <span className="cb-tier-tag" data-tier={data.tier_code}>
              {data.tier_name}
            </span>
          )}
        </div>

        {error && <div className="usage-error">{error}</div>}
        {loading ? (
          <div className="grid gap-3">
            <div className="cb-sk-bone h-16 w-full" />
            <div className="cb-sk-bone h-32 w-full" />
          </div>
        ) : !data || data.total_requests === 0 ? (
          <p className="usage-empty">{t('usage.statementEmpty')}</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="usage-stat">
                <span>{t('usage.cost')}</span>
                <b>{money(data.total_actual_cost_usd)}</b>
              </div>
              <div className="usage-stat">
                <span>{t('usage.statementSavings')}</span>
                <b className="text-ok">{money(data.estimated_savings_usd)}</b>
              </div>
              <div className="usage-stat">
                <span>{t('usage.requests')}</span>
                <b>{compact(data.total_requests)}</b>
              </div>
              <div className="usage-stat">
                <span>{t('usage.tokens')}</span>
                <b>{compact(data.total_tokens)}</b>
              </div>
            </div>

            {data.by_model.length > 0 && (
              <div>
                <h3 className="mb-2 text-xs font-semibold text-ink-3">{t('usage.statementByModel')}</h3>
                <div className="max-h-52 overflow-auto rounded-xl border border-line">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>{t('usage.model')}</th>
                        <th>{t('usage.requests')}</th>
                        <th>{t('usage.tokens')}</th>
                        <th>{t('usage.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.by_model.map((m) => (
                        <tr key={m.model}>
                          <td className="usage-model font-mono text-xs">{m.model}</td>
                          <td>{compact(m.requests)}</td>
                          <td>{compact(m.total_tokens)}</td>
                          <td>{money(m.actual_cost_usd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {data.by_api_key.length > 0 && (
              <div>
                <h3 className="mb-2 text-xs font-semibold text-ink-3">{t('usage.statementByKey')}</h3>
                <div className="max-h-44 overflow-auto rounded-xl border border-line">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>{t('usage.apiKey')}</th>
                        <th>{t('usage.requests')}</th>
                        <th>{t('usage.tokens')}</th>
                        <th>{t('usage.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.by_api_key.map((k) => (
                        <tr key={k.api_key_id}>
                          <td className="usage-model">{k.api_key_name || `#${k.api_key_id}`}</td>
                          <td>{compact(k.requests)}</td>
                          <td>{compact(k.total_tokens)}</td>
                          <td>{money(k.actual_cost_usd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
