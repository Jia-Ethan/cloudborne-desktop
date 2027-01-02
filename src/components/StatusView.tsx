import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  api,
  errorCode,
  errorText,
  type Monitor,
  type PublicSettings,
  type PublicStatusLevel,
  type PublicStatusSlot,
  type PublicStatusV2,
} from '../api';
import { brandOf } from '../brands';
import { useI18n } from '../i18n';
import { byProvider, duration, stateOf, uptime, worst } from '../status';
import { BrandMark } from './BrandMark';
import { Icon } from './Icon';

const DEFAULT_POLL_MS = 60_000;
const SLOT_MS = 30 * 60 * 1000;

function normalizeV2Level(value: string | null | undefined): PublicStatusLevel {
  if (value === 'disrupted') return 'disrupted';
  if (value === 'degraded') return 'degraded';
  return 'operational';
}

function v2Class(level: PublicStatusLevel): 'up' | 'slow' | 'down' {
  if (level === 'disrupted') return 'down';
  if (level === 'degraded') return 'slow';
  return 'up';
}

export function StatusView({
  publicSettings,
  embedded = false,
}: {
  publicSettings: PublicSettings | null;
  embedded?: boolean;
}) {
  const { t, lang } = useI18n();
  const preferV1 = publicSettings?.channel_monitor_mode === 'v1';
  const pollMs = Math.max(
    15_000,
    (publicSettings?.channel_monitor_default_interval_seconds || 60) * 1000,
  );

  const [mode, setMode] = useState<'v2' | 'v1'>(preferV1 ? 'v1' : 'v2');
  const [v2, setV2] = useState<PublicStatusV2 | null>(null);
  const [v1Items, setV1Items] = useState<Monitor[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setBusy(true);
    try {
      if (preferV1) {
        const r = await api.serviceStatus();
        if (!alive.current || seq !== reqSeq.current) return;
        setMode('v1');
        setV1Items(r.items ?? []);
        setV2(null);
        setError('');
      } else {
        try {
          const data = await api.serviceStatusV2();
          if (!alive.current || seq !== reqSeq.current) return;
          setMode('v2');
          setV2({
            overall: normalizeV2Level(data.overall),
            updated_at: data.updated_at || '',
            providers: (data.providers ?? []).map((p) => ({
              provider: p.provider,
              status: normalizeV2Level(p.status),
              slots: (p.slots ?? []).map((s) => ({
                bucket_start: s.bucket_start,
                status: normalizeV2Level(s.status),
              })),
            })),
          });
          setV1Items(null);
          setError('');
        } catch (err) {
          // Only fall back to legacy V1 when the relay explicitly returned HTTP 404 (NOT_FOUND)
          // and is NOT configured as a V2-privacy station. Never match arbitrary error text.
          if (errorCode(err) === 'NOT_FOUND' && publicSettings?.channel_monitor_mode !== 'v2') {
            const r = await api.serviceStatus();
            if (!alive.current || seq !== reqSeq.current) return;
            setMode('v1');
            setV1Items(r.items ?? []);
            setV2(null);
            setError('');
          } else {
            throw err;
          }
        }
      }
    } catch (e) {
      if (alive.current && seq === reqSeq.current) setError(errorText(e, t('status.v2.loadFailed')));
    } finally {
      if (alive.current && seq === reqSeq.current) setBusy(false);
    }
  }, [preferV1, publicSettings?.channel_monitor_mode, t]);

  useEffect(() => {
    alive.current = true;
    void load();
    const id = setInterval(() => {
      if (!document.hidden) void load();
    }, pollMs || DEFAULT_POLL_MS);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive.current = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [load, pollMs]);

  const v1Rows = useMemo(() => byProvider(v1Items ?? []), [v1Items]);
  const v1Overall = worst(v1Rows.map((r) => r.state));

  const updatedLabel = useMemo(() => {
    if (!v2?.updated_at) return '';
    const d = new Date(v2.updated_at);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  }, [v2?.updated_at, lang]);

  function slotTitle(slot: PublicStatusSlot): string {
    const label = t(`status.v2.state.${slot.status}`);
    if (!slot.bucket_start) return label;
    const start = new Date(slot.bucket_start);
    if (Number.isNaN(start.getTime())) return label;
    const end = new Date(start.getTime() + SLOT_MS);
    const day = new Intl.DateTimeFormat(lang, { month: '2-digit', day: '2-digit' }).format(start);
    const hm = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hour12: false });
    return `${day} ${hm.format(start)}–${hm.format(end)} · ${label}`;
  }

  const loadingInitial = busy && v2 === null && v1Items === null;

  // Distinguish partial disruption (some providers up, some disrupted) from total outage so one
  // degraded upstream doesn't paint a harsh alarm red across the entire page header.
  const v2Tone: 'up' | 'slow' | 'down' | 'unknown' = useMemo(() => {
    if (!v2 || v2.providers.length === 0) return 'unknown';
    if (v2.overall === 'operational') return 'up';
    if (v2.overall === 'degraded') return 'slow';
    const anyUp = v2.providers.some((p) => p.status === 'operational');
    return anyUp ? 'slow' : 'down';
  }, [v2]);

  const headerTone = mode === 'v2' ? v2Tone : v1Overall;

  const content = (
    <>
      <div className={`cb-status-banner s-${headerTone} rise`} style={{ '--i': 0 } as CSSProperties}>
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="cb-status-badge-icon" aria-hidden>
              <Icon name={headerTone === 'up' ? 'check' : 'pulse'} className="size-3.5" />
            </span>
            <span className="truncate text-[14px] font-semibold text-ink">
              {loadingInitial
                ? t('common.wait')
                : mode === 'v2'
                  ? v2 && v2.providers.length > 0
                    ? t(`status.v2.overall.${v2.overall}`)
                    : t('status.none')
                  : v1Rows.length === 0
                    ? t('status.none')
                    : t(`status.overall.${v1Overall}`)}
            </span>
            {mode === 'v2' && updatedLabel && (
              <span className="shrink-0 text-[12px] text-ink-3">
                · {t('status.v2.updatedAt', { time: updatedLabel })}
              </span>
            )}
          </div>
          <button
            className="usage-refresh shrink-0"
            title={t('status.refresh')}
            aria-label={t('status.refresh')}
            disabled={busy}
            onClick={() => void load()}
          >
            <Icon name="refresh" className={`size-[15px] ${busy ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {loadingInitial && (
          <section className="card status-card space-y-5 p-5" aria-busy="true">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="space-y-2.5">
                <div className="flex justify-between">
                  <div className="cb-sk-bone h-4 w-28" />
                  <div className="cb-sk-bone cb-sk-bone--soft h-4 w-16" />
                </div>
                <div className="cb-sk-bone h-6 w-full" />
              </div>
            ))}
          </section>
        )}

        {error && v2 === null && v1Items === null && (
          <section className="card p-6 text-center">
            <p className="text-[14px] font-medium text-ink">{t('status.v2.loadFailed')}</p>
            <p className="mt-1 text-[12.5px] text-ink-3">{error}</p>
            <button type="button" className="btn btn-quiet mt-4" onClick={() => void load()}>
              {t('status.v2.retry')}
            </button>
          </section>
        )}

        {error && (v2 !== null || v1Items !== null) && <div className="usage-error rise">{error}</div>}

        {/* V2 Zero-Number Privacy Mode (SG default) */}
        {mode === 'v2' && v2 && v2.providers.length > 0 && (
          <section className="card status-card rise" style={{ '--i': 1 } as CSSProperties}>
            {v2.providers.map((p) => {
              const cls = v2Class(p.status);
              return (
                <div key={p.provider} className="status-row">
                  <div className="status-row-head">
                    <span className="inline-flex min-w-0 items-center gap-3">
                      <BrandMark platform={p.provider} size="md" />
                      <b className="truncate">{brandOf(p.provider).name}</b>
                    </span>
                    <span className={`status-state s-${cls}`}>
                      <span className="status-dot" />
                      {t(`status.v2.state.${p.status}`)}
                    </span>
                  </div>
                  <div className="status-v2-bar" role="img" aria-label={brandOf(p.provider).name}>
                    {p.slots.map((slot, idx) => (
                      <i
                        key={slot.bucket_start || idx}
                        className={`s-${v2Class(slot.status)}`}
                        title={slotTitle(slot)}
                      />
                    ))}
                  </div>
                  <div className="status-meta">
                    <span>{t('status.v2.windowStart')}</span>
                    <span>{t('status.v2.now')}</span>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* V1 Legacy Mode (CN domestic providers) */}
        {mode === 'v1' && v1Rows.length > 0 && (
          <section className="card status-card rise" style={{ '--i': 1 } as CSSProperties}>
            {v1Rows.map((r) => (
              <div key={r.provider} className="status-row">
                <div className="status-row-head">
                  <span className="inline-flex min-w-0 items-center gap-3">
                    <BrandMark platform={r.provider} size="md" />
                    <b className="truncate">{brandOf(r.provider).name}</b>
                  </span>
                  <span className={`status-state s-${r.state}`}>
                    <span className="status-dot" />
                    {t(`status.state.${r.state}`)}
                  </span>
                </div>
                <div className="status-bar" aria-hidden>
                  {r.history.map((s, i) => (
                    <i key={i} className={`s-${stateOf(s === 'up' ? 'operational' : s === 'slow' ? 'degraded' : s === 'down' ? 'failed' : '')}`} />
                  ))}
                </div>
                <div className="status-meta">
                  <span>{t('status.uptime', { value: uptime(r.uptime) })}</span>
                  <span>{t('status.latency', { value: duration(r.latency) })}</span>
                </div>
              </div>
            ))}
          </section>
        )}
      </>
    );

  if (embedded) return content;

  return (
    <div className="main-scroll">
      <div className="main-column">{content}</div>
    </div>
  );
}
