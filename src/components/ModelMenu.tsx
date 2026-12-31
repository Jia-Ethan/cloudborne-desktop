import {
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { Effort } from '../agent';
import { EFFORTS } from '../agent';
import { canonicalModelLabel } from '../curatedModels';
import { useI18n, type MessageKey } from '../i18n';
import type { Agent } from '../useAgent';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';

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

/**
 * Standalone Reasoning Depth pill + 7-tier draggable progress bar popover,
 * positioned right next to the Mira-aligned Agent+Model picker pill.
 */
export function EffortPicker({
  agent,
  disabled = false,
}: {
  agent: Agent;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { effort } = agent;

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

  const closeMenu = () => {
    draggingRef.current = false;
    setDragging(false);
    setHoverIdx(null);
    setOpen(false);
  };

  return (
    <div className="cb-picker-wrap cb-picker-effort">
      <button
        ref={triggerRef}
        type="button"
        className="model-trigger cb-effort-trigger"
        data-effort={effort}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('effort.heading')}
        title={`${t('effort.heading')} · ${t(`effort.${effort}` as MessageKey)}`}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="gauge" className="size-3.5 shrink-0 cb-effort-trigger-icon" />
        <span className="cb-effort-trigger-label truncate" data-effort={effort}>
          {t(`effort.${effort}` as MessageKey)}
        </span>
        <Icon name="chevronDown" className="size-3 shrink-0 opacity-70" />
      </button>

      <FloatingMenu
        open={open}
        anchorRef={triggerRef}
        onClose={closeMenu}
        preferredPlacement="top-start"
        topSafe={56}
        maxHeight={220}
        defaultWidth={340}
        className="model-menu cb-effort-popover"
        ariaLabel={t('effort.heading')}
      >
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
      </FloatingMenu>
    </div>
  );
}

export { EffortPicker as ModelMenu };
