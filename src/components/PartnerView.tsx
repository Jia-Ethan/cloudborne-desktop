import { openUrl } from '@tauri-apps/plugin-opener';
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  api,
  errorText,
  type PartnerCommissionSummary,
  type PartnerOverview,
  type PartnerSettlementItem,
  type PartnerShowcase,
} from '../api';
import { dollars } from '../format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

export function PartnerView({ onToast }: { onToast: (msg: string) => void }) {
  const { t } = useI18n();
  const [origin, setOrigin] = useState('https://api.cloudborne.cn');
  const [overview, setOverview] = useState<PartnerOverview | null>(null);
  const [summary, setSummary] = useState<PartnerCommissionSummary | null>(null);
  const [settlements, setSettlements] = useState<PartnerSettlementItem[]>([]);
  const [showcase, setShowcase] = useState<PartnerShowcase | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    const [origRes, ovRes, sumRes, setRes, showRes] = await Promise.allSettled([
      api.relayOrigin(),
      api.partnerOverview(),
      api.partnerCommissionSummary(),
      api.partnerCommissionSettlements(1, 15),
      api.partnerShowcase(),
    ]);
    if (origRes.status === 'fulfilled' && origRes.value) setOrigin(origRes.value.replace(/\/+$/, ''));
    if (ovRes.status === 'fulfilled') {
      setOverview(ovRes.value);
      setError('');
    } else {
      setError(errorText(ovRes.reason, t('common.genericError')));
    }
    if (sumRes.status === 'fulfilled') setSummary(sumRes.value);
    if (setRes.status === 'fulfilled') setSettlements(setRes.value.items ?? []);
    if (showRes.status === 'fulfilled') setShowcase(showRes.value);
    setLoading(false);
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const inviteUrl = overview?.invite_path
    ? `${origin}${overview.invite_path.startsWith('/') ? '' : '/'}${overview.invite_path}`
    : overview?.invite_code
      ? `${origin}/register?ref=${overview.invite_code}`
      : '';

  const showcaseUrl = showcase?.public_path
    ? `${origin}${showcase.public_path.startsWith('/') ? '' : '/'}${showcase.public_path}`
    : showcase?.showcase_slug
      ? `${origin}/p/${showcase.showcase_slug}`
      : '';

  const settledTotal = summary?.settled_total ?? overview?.commission_settled_total ?? 0;
  const settled7d = summary?.commission_7d ?? overview?.commission_7d ?? 0;
  const settled30d = summary?.commission_30d ?? overview?.commission_30d ?? 0;

  async function copy(val: string) {
    if (!val) return;
    await navigator.clipboard.writeText(val).catch(() => {});
    onToast(t('common.copied'));
  }

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise flex-wrap gap-2" style={{ '--i': 0 } as CSSProperties}>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-[18px] font-semibold tracking-tight">{overview?.display_name || t('partner.title')}</h1>
              <span className="rounded-full bg-ok/15 px-2.5 py-0.5 text-[11px] font-semibold text-ok">
                {t('partner.modeGp')}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              className="btn btn-primary"
              onClick={() => openUrl(`${origin}/partner`).catch((e) => onToast(errorText(e, t('common.genericError'))))}
            >
              <Icon name="externalLink" className="size-4" />
              {t('partner.openWeb')}
            </button>
            <button className="usage-refresh" disabled={loading} onClick={() => void load()} aria-label={t('usage.refresh')}>
              <Icon name="refresh" className={`size-[15px] ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {error && <div className="usage-error rise">{error}</div>}

        <div className="usage-stats rise" style={{ '--i': 1 } as CSSProperties}>
          <div className="usage-stat">
            <span>{t('partner.settledTotal')}</span>
            <b>{dollars(settledTotal)}</b>
          </div>
          <div className="usage-stat">
            <span>{t('partner.settled7d')}</span>
            <b>{dollars(settled7d)}</b>
          </div>
          <div className="usage-stat">
            <span>{t('partner.settled30d')}</span>
            <b>{dollars(settled30d)}</b>
          </div>
          <div className="usage-stat">
            <span>{t('partner.managedUsers')}</span>
            <b>{overview?.total_managed_users ?? '—'}</b>
          </div>
        </div>

        {(inviteUrl || showcaseUrl) && (
          <section className="card settings-section rise mb-4" style={{ '--i': 2 } as CSSProperties}>
            <h2 className="text-[14px] font-semibold">{t('partner.linksTitle')}</h2>
            {inviteUrl && (
              <div className="form-row">
                <span>{t('partner.inviteLink')}</span>
                <div className="copy-field">
                  <code>{inviteUrl}</code>
                  <button title={t('keys.copy')} onClick={() => void copy(inviteUrl)}>
                    <Icon name="copy" className="size-3.5" />
                  </button>
                </div>
              </div>
            )}
            {showcaseUrl && (
              <div className="form-row">
                <span>{t('partner.showcaseLink')}</span>
                <div className="copy-field">
                  <code>{showcaseUrl}</code>
                  <button title={t('keys.copy')} onClick={() => void copy(showcaseUrl)}>
                    <Icon name="copy" className="size-3.5" />
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        <section className="card usage-card rise" style={{ '--i': 3 } as CSSProperties}>
          <div className="usage-card-head">
            <h2>{t('partner.settlementsTitle')}</h2>
          </div>
          {loading ? (
            <p className="usage-empty">{t('common.wait')}</p>
          ) : settlements.length === 0 ? (
            <p className="usage-empty">{t('partner.settlementsEmpty')}</p>
          ) : (
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('partner.colDate')}</th>
                  <th>{t('partner.colCommission')}</th>
                  <th>{t('partner.colStatus')}</th>
                </tr>
              </thead>
              <tbody>
                {settlements.map((s) => (
                  <tr key={s.id}>
                    <td>{s.settlement_date || s.settled_date || s.created_at || '—'}</td>
                    <td className="font-semibold text-ok">{dollars(s.commission_usd ?? s.amount ?? 0)}</td>
                    <td>{s.status || 'settled'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
