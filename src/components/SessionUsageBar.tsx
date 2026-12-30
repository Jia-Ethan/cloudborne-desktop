import { memo, useMemo } from 'react';
import type { Session } from '../agent';
import { useI18n } from '../i18n';
import {
  formatCostUsd,
  formatTokenCount,
  summarizeSessionUsage,
  type ModelPricePerMillion,
} from '../turnUsage';
import { Icon } from './Icon';

export const SessionUsageBar = memo(function SessionUsageBar({
  session,
  activeModel,
  priceTable,
  compacting = false,
  canCompact = false,
  onCompact,
}: {
  session: Session | null;
  activeModel?: string | null;
  priceTable?: ReadonlyMap<string, ModelPricePerMillion> | null;
  compacting?: boolean;
  canCompact?: boolean;
  onCompact?: () => void;
}) {
  const { t } = useI18n();
  const summary = useMemo(
    () => summarizeSessionUsage(session, activeModel, priceTable),
    [session, activeModel, priceTable],
  );

  if (!summary.hasUsage) return null;

  const pct = summary.contextPercent;
  const ctxTone = pct >= 88 ? 'is-danger' : pct >= 70 ? 'is-warn' : '';
  const cachePct = summary.cacheHitRate != null ? Math.round(summary.cacheHitRate * 100) : 0;
  const showCompact = Boolean(onCompact && session && session.turns.length >= 2);

  const tooltip = t('usageBar.tooltip', {
    in: formatTokenCount(summary.inputTokens),
    out: formatTokenCount(summary.outputTokens),
    cache: formatTokenCount(summary.cacheReadTokens),
    ctx: formatTokenCount(summary.contextTokens),
    win: formatTokenCount(summary.contextWindow),
  });

  return (
    <div className="cb-usage-bar" title={tooltip}>
      <div className="cb-usage-left">
        <span className={`cb-usage-ctx ${ctxTone}`}>
          <span className="cb-usage-meter" aria-hidden>
            <span className="cb-usage-meter-fill" style={{ width: `${Math.max(4, pct)}%` }} />
          </span>
          <span>{t('usageBar.context', { pct })}</span>
        </span>

        <span className="cb-usage-sep" aria-hidden>
          ·
        </span>

        <span className="cb-usage-metric">
          {t('usageBar.tokens', { total: formatTokenCount(summary.totalTokens) })}
        </span>

        {cachePct >= 5 && (
          <>
            <span className="cb-usage-sep" aria-hidden>
              ·
            </span>
            <span className="cb-usage-cache">{t('usageBar.cache', { pct: cachePct })}</span>
          </>
        )}

        {summary.reasoningTokens > 0 && (
          <>
            <span className="cb-usage-sep" aria-hidden>
              ·
            </span>
            <span className="cb-usage-metric">
              {t('usageBar.reasoning', { n: formatTokenCount(summary.reasoningTokens) })}
            </span>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {showCompact && (
          <button
            type="button"
            className={`cb-compact-btn ${pct >= 65 ? 'is-suggested' : ''}`}
            disabled={!canCompact || compacting}
            title={t('compact.title')}
            onClick={(e) => {
              e.stopPropagation();
              onCompact?.();
            }}
          >
            <Icon name="compress" className={`size-3 ${compacting ? 'animate-spin' : ''}`} />
            <span>{t(compacting ? 'compact.running' : 'compact.btn')}</span>
          </button>
        )}

        {summary.costUsd != null && (
          <span className="cb-usage-cost">
            {summary.costExact ? '' : '~'}
            {formatCostUsd(summary.costUsd)}
          </span>
        )}
      </div>
    </div>
  );
});
