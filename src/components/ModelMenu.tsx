import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { AgentModels, Effort } from '../agent';
import { EFFORTS } from '../agent';
import { vendorOf } from '../brands';
import { canonicalModelLabel, groupCuratedModels, modelTagOf } from '../curatedModels';
import { useI18n, type MessageKey } from '../i18n';
import type { Agent } from '../useAgent';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';
import { Logo } from './Logo';

/** Human-friendly display label for any relay model id (DeepSeek, Claude, GPT, Gemini, Grok, etc.). */
export function modelName(id: string): string {
  return canonicalModelLabel(id);
}

const ANCHOR_STOPS: readonly { effort: Effort; idx: number }[] = [
  { effort: 'minimal', idx: 0 },
  { effort: 'medium', idx: 2 },
  { effort: 'high', idx: 3 },
  { effort: 'max', idx: 5 },
  { effort: 'ultra', idx: 6 },
];

export function ModelMenu({
  agent,
  modelsOverride,
  modelOverride,
  onModelChange,
}: {
  agent: Agent;
  modelsOverride?: AgentModels | null;
  modelOverride?: string;
  onModelChange?: (m: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const models = modelsOverride !== undefined ? modelsOverride : agent.models;
  const model = modelOverride !== undefined ? modelOverride : agent.model;
  const selectModel = onModelChange ?? agent.setModel;
  const { effort } = agent;
  const activeVendor = vendorOf(model);

  const effortIdx = Math.max(0, EFFORTS.indexOf(effort));
  const effortPct = (effortIdx / Math.max(1, EFFORTS.length - 1)) * 100;
  const isHighCompute = effort === 'max' || effort === 'ultra';

  const vendorGroups = useMemo(
    () => groupCuratedModels(models?.models ?? []),
    [models?.models],
  );
  const multiVendor = vendorGroups.length > 1;

  useLayoutEffect(() => {
    if (!open) return;
    const selectedEl = listRef.current?.querySelector<HTMLElement>('.cb-model-option.is-selected');
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }, [open, model]);

  return (
    <div className="cb-picker-wrap cb-picker-model">
      <button
        ref={triggerRef}
        type="button"
        className="model-trigger"
        data-effort={effort}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('agent.modelMenu')}
        title={model ? `${canonicalModelLabel(model)} · ${t(`effort.${effort}` as MessageKey)}` : undefined}
        disabled={!vendorGroups.length}
        onClick={() => setOpen((o) => !o)}
      >
        {activeVendor.logo ? (
          <Logo id={activeVendor.logo} className="size-3.5 shrink-0" />
        ) : (
          <Icon name="bolt" className="size-[14px] shrink-0" />
        )}
        <span className="min-w-0 max-w-[152px] truncate">
          {model ? canonicalModelLabel(model) : '—'}
        </span>
        <span className="cb-effort-tag shrink-0" data-effort={effort}>
          · {t(`effort.${effort}` as MessageKey)}
        </span>
        <Icon name="chevronDown" className="size-3 shrink-0" />
      </button>

      <FloatingMenu
        open={open && vendorGroups.length > 0}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        preferredPlacement="top-start"
        topSafe={56}
        maxHeight={468}
        defaultWidth={302}
        className="model-menu cb-curated-model-menu"
        ariaLabel={t('agent.modelMenu')}
      >
        <div className="cb-model-menu-head">
          <div className="cb-effort-slider-card" data-effort={effort}>
            <div className="cb-effort-head-row">
              <span className="cb-effort-heading">{t('effort.heading')}</span>
              <div className="flex items-center gap-1.5">
                {effort === 'ultra' && (
                  <span className="cb-effort-exclusive-chip">{t('effort.badge.ultra')}</span>
                )}
                <span className="cb-effort-value-badge" data-effort={effort}>
                  {t(`effort.${effort}` as MessageKey)}
                </span>
              </div>
            </div>

            <div
              className="cb-effort-slider-wrap"
              data-effort={effort}
              style={{ '--effort-pct': `${effortPct}%` } as CSSProperties}
            >
              <div className="cb-effort-track" aria-hidden>
                <div className="cb-effort-track-fill" />
              </div>
              <div className="cb-effort-stops" aria-hidden>
                {EFFORTS.map((level, i) => (
                  <span
                    key={level}
                    className={`cb-effort-stop-dot ${i <= effortIdx ? 'is-passed' : ''} ${i === effortIdx ? 'is-current' : ''}`}
                    style={{ left: `${(i / (EFFORTS.length - 1)) * 100}%` }}
                  />
                ))}
              </div>
              <span className="cb-effort-thumb" aria-hidden />
              <input
                type="range"
                className="cb-effort-range-input"
                min={0}
                max={EFFORTS.length - 1}
                step={1}
                value={effortIdx}
                aria-label={t('effort.heading')}
                aria-valuetext={t(`effort.${effort}` as MessageKey)}
                onChange={(e) => {
                  const next = EFFORTS[Number(e.target.value)];
                  if (next) agent.setEffort(next);
                }}
              />
            </div>

            <div className="cb-effort-anchors">
              {ANCHOR_STOPS.map((stop) => {
                const active = stop.effort === effort;
                return (
                  <button
                    key={stop.effort}
                    type="button"
                    className={`cb-effort-anchor-btn ${active ? 'is-active' : ''}`}
                    data-effort={stop.effort}
                    onClick={() => agent.setEffort(stop.effort)}
                  >
                    {t(`effort.${stop.effort}` as MessageKey)}
                  </button>
                );
              })}
            </div>

            <p className="cb-effort-desc">{t(`effort.desc.${effort}` as MessageKey)}</p>
            {isHighCompute && (
              <p className="cb-effort-cost-note">{t('effort.ultraCostNote')}</p>
            )}
          </div>
          <div className="menu-sep" />
        </div>

        <div ref={listRef} className="cb-model-groups">
          {vendorGroups.map((group, gi) => (
            <div key={group.vendorId} className="cb-model-group">
              {gi > 0 && <div className="menu-sep" />}
              {multiVendor ? (
                <div className="cb-model-vendor-head">
                  {group.logo ? (
                    <Logo id={group.logo} className="size-3 shrink-0" />
                  ) : (
                    <Icon name="sparkle" className="size-3 shrink-0" />
                  )}
                  <span>{group.vendorName}</span>
                </div>
              ) : (
                <div className="menu-label">{t('agent.model')}</div>
              )}
              {group.models.map((m) => {
                const selected = m === model;
                const tag = modelTagOf(m);
                return (
                  <button
                    key={m}
                    type="button"
                    className={`menu-item cb-model-option ${selected ? 'is-selected' : ''}`}
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      selectModel(m);
                      setOpen(false);
                    }}
                  >
                    {!multiVendor &&
                      (group.logo ? (
                        <Logo id={group.logo} className="size-3.5 shrink-0" />
                      ) : (
                        <Icon name="sparkle" className="size-3.5 shrink-0" />
                      ))}
                    <span className="min-w-0 flex-1 truncate">
                      {canonicalModelLabel(m, { compact: multiVendor })}
                    </span>
                    {tag && (
                      <span className={`cb-model-tag cb-model-tag--${tag}`}>
                        {t(`model.tag.${tag}` as MessageKey)}
                      </span>
                    )}
                    <span className="cb-model-check" aria-hidden>
                      {selected && <Icon name="check" className="size-3.5" />}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </FloatingMenu>
    </div>
  );
}
