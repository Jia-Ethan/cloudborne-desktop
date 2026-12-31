import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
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

/**
 * Relative column weights for the 7 effort tiers inside the pill bar.
 * Kept strictly in sync with `.cb-effort-bar-stops` grid-template-columns so
 * the fill edge always lands cleanly between labels and pointer hit-testing
 * matches each visible label 1:1.
 */
export const EFFORT_BAR_WEIGHTS: readonly number[] = [1.12, 1, 1, 1, 1, 1, 2.58];
const EFFORT_BAR_TOTAL_WEIGHT = EFFORT_BAR_WEIGHTS.reduce((sum, w) => sum + w, 0);

/** Cumulative right-edge percentages (0–100) for the 7 effort tiers. */
export const EFFORT_FILL_PCT: readonly number[] = EFFORT_BAR_WEIGHTS.reduce<number[]>((acc, w, i) => {
  const prev = i > 0 ? acc[i - 1]! : 0;
  acc.push(i === EFFORT_BAR_WEIGHTS.length - 1 ? 100 : prev + (w / EFFORT_BAR_TOTAL_WEIGHT) * 100);
  return acc;
}, []);

/** Maps a normalized horizontal position [0, 1] across the effort bar to its matching Effort tier. */
export function effortFromBarRatio(ratio: number): Effort {
  const pct = Math.max(0, Math.min(1, ratio)) * 100;
  for (let i = 0; i < EFFORT_FILL_PCT.length; i += 1) {
    if (pct <= EFFORT_FILL_PCT[i]!) return EFFORTS[i]!;
  }
  return EFFORTS[EFFORTS.length - 1]!;
}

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
  const [dragging, setDragging] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const models = modelsOverride !== undefined ? modelsOverride : agent.models;
  const model = modelOverride !== undefined ? modelOverride : agent.model;
  const selectModel = onModelChange ?? agent.setModel;
  const { effort } = agent;
  const activeVendor = vendorOf(model);

  const effortIdx = Math.max(0, EFFORTS.indexOf(effort));
  const effortFillPct = EFFORT_FILL_PCT[effortIdx] ?? EFFORT_FILL_PCT[2]!;
  const isHighCompute = effort === 'max' || effort === 'ultra';

  const effortAtPointer = (clientX: number, el: HTMLElement): Effort => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return effort;
    return effortFromBarRatio((clientX - rect.left) / rect.width);
  };

  const handleBarPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic / unsupported pointer capture */
    }
    draggingRef.current = true;
    setDragging(true);
    const next = effortAtPointer(e.clientX, e.currentTarget);
    setHoverIdx(EFFORTS.indexOf(next));
    if (next !== effort) agent.setEffort(next);
  };

  const handleBarPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const next = effortAtPointer(e.clientX, e.currentTarget);
    const idx = EFFORTS.indexOf(next);
    setHoverIdx(idx >= 0 ? idx : null);
    if (draggingRef.current && next !== effort) {
      agent.setEffort(next);
    }
  };

  const endBarDrag = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
  };

  const handleBarPointerLeave = () => {
    if (!draggingRef.current) setHoverIdx(null);
  };

  const handleBarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let nextIdx = effortIdx;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      nextIdx = Math.max(0, effortIdx - 1);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      nextIdx = Math.min(EFFORTS.length - 1, effortIdx + 1);
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = EFFORTS.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const next = EFFORTS[nextIdx];
    if (next && next !== effort) agent.setEffort(next);
  };

  const vendorGroups = useMemo(
    () => groupCuratedModels(models?.models ?? []),
    [models?.models],
  );
  const multiVendor = vendorGroups.length > 1;

  useLayoutEffect(() => {
    if (!open) {
      draggingRef.current = false;
      setDragging(false);
      setHoverIdx(null);
      return;
    }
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
        defaultWidth={340}
        className="model-menu cb-curated-model-menu"
        ariaLabel={t('agent.modelMenu')}
      >
        <div className="cb-model-menu-head">
          <div className="cb-effort-slider-card" data-effort={effort}>
            <div
              className="cb-effort-slider-wrap"
              data-effort={effort}
              data-dragging={dragging ? 'true' : undefined}
              role="slider"
              tabIndex={0}
              aria-label={t('effort.heading')}
              aria-valuemin={0}
              aria-valuemax={EFFORTS.length - 1}
              aria-valuenow={effortIdx}
              aria-valuetext={t(`effort.${effort}` as MessageKey)}
              style={{ '--effort-fill': `${effortFillPct.toFixed(4)}%` } as CSSProperties}
              onPointerDown={handleBarPointerDown}
              onPointerMove={handleBarPointerMove}
              onPointerUp={endBarDrag}
              onPointerCancel={endBarDrag}
              onLostPointerCapture={endBarDrag}
              onPointerLeave={handleBarPointerLeave}
              onKeyDown={handleBarKeyDown}
            >
              <div className="cb-effort-track" aria-hidden>
                <div className="cb-effort-track-fill">
                  {(effort === 'max' || effort === 'ultra') && (
                    <span className="cb-effort-track-ribbon" />
                  )}
                  {effort === 'ultra' && <span className="cb-effort-track-sheen" />}
                </div>

                {/* Dual-layer tier labels inside the bar: muted ink on track + crisp white clipped to fill */}
                <div className="cb-effort-bar-stops cb-effort-bar-stops--base">
                  {EFFORTS.map((tier, i) => (
                    <span
                      key={tier}
                      className={`cb-effort-stop-label ${i === effortIdx ? 'is-current' : ''} ${hoverIdx === i ? 'is-hovered' : ''}`}
                      data-effort={tier}
                    >
                      {t(`effort.bar.${tier}` as MessageKey)}
                    </span>
                  ))}
                </div>
                <div className="cb-effort-bar-stops cb-effort-bar-stops--fill">
                  {EFFORTS.map((tier, i) => (
                    <span
                      key={tier}
                      className={`cb-effort-stop-label ${i === effortIdx ? 'is-current' : ''} ${i < effortIdx ? 'is-passed' : ''} ${hoverIdx === i ? 'is-hovered' : ''}`}
                      data-effort={tier}
                    >
                      {t(`effort.bar.${tier}` as MessageKey)}
                    </span>
                  ))}
                </div>
              </div>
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
