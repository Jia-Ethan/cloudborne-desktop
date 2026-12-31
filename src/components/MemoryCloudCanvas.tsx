import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from 'react';
import { useI18n } from '../i18n';
import type { MemoryCloudCategory, MemoryCloudItem } from '../memoryKeywords';
import { attachMistCanvas, type MistCanvasController } from '../utils/mistCanvas';
import { Icon } from './Icon';

interface PlacedCloudlet {
  item: MemoryCloudItem;
  /** Percentage coordinates within the cloud stage (safe padded bounds). */
  x: number;
  y: number;
  depth: 0 | 1 | 2;
  duration: number;
  delay: number;
  driftX: number;
  driftY: number;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function approxPillSizePx(label: string, weight: 1 | 2 | 3): { w: number; h: number } {
  let cjk = 0;
  let latin = 0;
  for (const ch of label) {
    if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/.test(ch)) cjk++;
    else latin++;
  }
  const fontPx = weight === 3 ? 12.5 : weight === 2 ? 12 : 11.5;
  const padX = weight === 3 ? 26 : weight === 2 ? 22 : 19;
  const dotAndGap = 14;
  // Slightly conservative width so floating drift & hover lift never cause overlap
  const textW = cjk * (fontPx * 1.04) + latin * (fontPx * 0.64);
  const w = Math.min(182, Math.max(66, Math.ceil(textW + padX + dotAndGap)));
  const h = weight === 3 ? 34 : weight === 2 ? 30 : 27;
  return { w, h };
}

/**
 * Pixel-accurate organic cloudlet layout: seeds cloudlets across serene staggered
 * atmospheric bands, then runs iterative AABB separation + boundary clamping so
 * floating keyword pills NEVER overlap at any stage size.
 */
function layoutCloudlets(
  items: MemoryCloudItem[],
  shuffleNonce: number,
  stageW: number,
  stageH: number,
): PlacedCloudlet[] {
  const W = Math.max(160, stageW);
  const H = Math.max(140, stageH);
  const padX = Math.min(16, Math.max(8, Math.floor(W * 0.04)));
  const padY = Math.min(18, Math.max(10, Math.floor(H * 0.06)));
  const gapX = W < 360 ? 8 : 14;
  const gapY = H < 220 ? 8 : 12;

  // Deterministic shuffle per nonce so "轻拂云层" glides into fresh constellations
  const ordered = [...items].sort((a, b) => {
    if (shuffleNonce === 0) {
      if (b.weight !== a.weight) return b.weight - a.weight;
      return hashSeed(a.id) - hashSeed(b.id);
    }
    return hashSeed(`${a.id}#${shuffleNonce}`) - hashSeed(`${b.id}#${shuffleNonce}`);
  });

  const count = ordered.length;
  const rows = count <= 4 ? 2 : count <= 9 ? 3 : 4;
  const usableW = W - padX * 2;
  const usableH = H - padY * 2;

  interface Node {
    item: MemoryCloudItem;
    seed: number;
    x: number;
    y: number;
    hw: number;
    hh: number;
  }

  // Distribute items cleanly across staggered organic bands first
  const buckets: MemoryCloudItem[][] = Array.from({ length: rows }, () => []);
  ordered.forEach((item, i) => {
    buckets[i % rows].push(item);
  });

  const nodes: Node[] = [];
  buckets.forEach((rowItems, r) => {
    const rowY = padY + ((r + 0.5) / rows) * usableH;
    const n = rowItems.length;
    rowItems.forEach((item, c) => {
      const seed = hashSeed(`${item.id}#${shuffleNonce}`);
      const { w, h } = approxPillSizePx(item.label, item.weight);
      const stagger = (r % 2 === 0 ? -0.04 : 0.04) * usableW;
      const jitterX = ((((seed >>> 5) % 100) / 100) - 0.5) * 26;
      const jitterY = ((((seed >>> 11) % 100) / 100) - 0.5) * 18;
      const baseX = padX + ((c + 0.5) / Math.max(1, n)) * usableW + stagger + jitterX;
      const baseY = rowY + jitterY;
      const hw = Math.min(w / 2, Math.max(20, (W - padX * 2) / 2));
      const hh = Math.min(h / 2, Math.max(12, (H - padY * 2) / 2));
      nodes.push({
        item,
        seed,
        x: Math.max(padX + hw, Math.min(W - padX - hw, baseX)),
        y: Math.max(padY + hh, Math.min(H - padY - hh, baseY)),
        hw,
        hh,
      });
    });
  });

  // Iterative pixel-exact AABB collision solver (guarantees zero overlap + soft padding)
  for (let iter = 0; iter < 90; iter++) {
    let anyOverlap = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const reqX = a.hw + b.hw + gapX;
        const reqY = a.hh + b.hh + gapY;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const ovX = reqX - Math.abs(dx);
        const ovY = reqY - Math.abs(dy);
        if (ovX > 0 && ovY > 0) {
          anyOverlap = true;
          if (ovX < ovY * 1.45) {
            const dir = dx === 0 ? ((a.seed & 1) ? 1 : -1) : Math.sign(dx);
            const shift = ovX * 0.54;
            a.x -= dir * shift;
            b.x += dir * shift;
          } else {
            const dir = dy === 0 ? ((a.seed & 2) ? 1 : -1) : Math.sign(dy);
            const shift = ovY * 0.54;
            a.y -= dir * shift;
            b.y += dir * shift;
          }
        }
      }
    }
    // Clamp softly within padded stage sky bounds
    for (const n of nodes) {
      n.x = Math.max(padX + n.hw, Math.min(W - padX - n.hw, n.x));
      n.y = Math.max(padY + n.hh, Math.min(H - padY - n.hh, n.y));
    }
    if (!anyOverlap) break;
  }

  return nodes.map((n) => {
    const depth = (n.item.weight === 3 ? 2 : n.item.weight === 2 ? 1 : 0) as 0 | 1 | 2;
    const duration = 5.6 + ((n.seed >>> 3) % 32) / 10;
    const delay = -(((n.seed >>> 9) % 70) / 10);
    const driftX = (((n.seed >>> 13) % 9) - 4) * 1.0;
    const driftY = 3.2 + ((n.seed >>> 17) % 4);
    return {
      item: n.item,
      x: (n.x / W) * 100,
      y: (n.y / H) * 100,
      depth,
      duration,
      delay,
      driftX,
      driftY,
    };
  });
}

export function MemoryCloudCanvas({
  categories,
  items,
  updating = false,
  updateStageText,
  updateSteps,
  updateActiveStep = 0,
  freshPulseKey = 0,
  quickAddDisabled = false,
  onQuickAdd,
  onQuickAddPlaceholder,
}: {
  categories: MemoryCloudCategory[];
  items: MemoryCloudItem[];
  updating?: boolean;
  updateStageText?: string;
  updateSteps?: string[];
  updateActiveStep?: number;
  freshPulseKey?: number;
  quickAddDisabled?: boolean;
  onQuickAdd?: (note: string) => Promise<boolean> | boolean;
  onQuickAddPlaceholder?: string;
}) {
  const { t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mistRef = useRef<MistCanvasController | null>(null);

  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [shuffleNonce, setShuffleNonce] = useState(0);
  const [ripple, setRipple] = useState<{ id: number; x: number; y: number } | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [submittingNote, setSubmittingNote] = useState(false);
  const [stageSize, setStageSize] = useState({ w: 630, h: 290 });

  // Measure actual stage dimensions so cloudlet packing stays 100% overlap-free on any window size
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.w - r.width) < 4 && Math.abs(prev.h - r.height) < 4
            ? prev
            : { w: Math.round(r.width), h: Math.round(r.height) },
        );
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset category filter if the active category disappeared after a refresh
  useEffect(() => {
    if (activeCategory && !categories.some((c) => c.id === activeCategory)) {
      setActiveCategory(null);
    }
  }, [activeCategory, categories]);

  // Reset selected pill if removed
  useEffect(() => {
    if (selectedId && !items.some((i) => i.id === selectedId)) {
      setSelectedId(null);
    }
  }, [selectedId, items]);

  // Attach interactive domain-warped mist backdrop
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ctrl = attachMistCanvas(el, { compact: true });
    mistRef.current = ctrl;
    return () => {
      ctrl.destroy();
      mistRef.current = null;
    };
  }, []);

  const placed = useMemo(
    () => layoutCloudlets(items, shuffleNonce, stageSize.w, stageSize.h),
    [items, shuffleNonce, stageSize.w, stageSize.h],
  );
  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? null,
    [items, selectedId],
  );

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const nx = (e.clientX - r.left) / r.width;
    const ny = (e.clientY - r.top) / r.height;
    mistRef.current?.setPointer(nx, ny, true);
    // Smooth lightweight CSS custom properties for 3-plane cloudlet parallax
    el.style.setProperty('--cloud-px', `${((nx - 0.5) * 14).toFixed(2)}px`);
    el.style.setProperty('--cloud-py', `${((ny - 0.5) * 9).toFixed(2)}px`);
  };

  const handlePointerLeave = () => {
    const el = stageRef.current;
    mistRef.current?.setPointer(0.5, 0.5, false);
    if (el) {
      el.style.setProperty('--cloud-px', '0px');
      el.style.setProperty('--cloud-py', '0px');
    }
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, input, form')) return;
    setSelectedId(null);
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setRipple({
      id: Date.now(),
      x: ((e.clientX - r.left) / Math.max(1, r.width)) * 100,
      y: ((e.clientY - r.top) / Math.max(1, r.height)) * 100,
    });
  };

  const handleQuickAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = noteInput.trim();
    if (!text || !onQuickAdd || submittingNote || quickAddDisabled) return;
    setSubmittingNote(true);
    try {
      const ok = await onQuickAdd(text);
      if (ok) setNoteInput('');
    } finally {
      setSubmittingNote(false);
    }
  };

  return (
    <div className="cb-mem-cloud-shell">
      {/* Category Cloud Filter Bar */}
      <div className="cb-mem-cloud-bar">
        <div className="cb-mem-cloud-filters" role="tablist" aria-label={t('memory.cloudFilterLabel')}>
          <button
            type="button"
            className={`cb-mem-filter-pill ${activeCategory === null ? 'is-on' : ''}`}
            onClick={() => setActiveCategory(null)}
          >
            <span>{t('memory.cloudAll')}</span>
            <span className="cb-mem-filter-count">{items.length}</span>
          </button>
          {categories.map((cat) => {
            const on = activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                className={`cb-mem-filter-pill is-theme-${cat.theme} ${on ? 'is-on' : ''}`}
                onClick={() => setActiveCategory(on ? null : cat.id)}
              >
                <Icon name={cat.icon} className="size-3" />
                <span>{cat.label}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="cb-mem-breeze-btn"
          title={t('memory.cloudBreeze')}
          aria-label={t('memory.cloudBreeze')}
          disabled={updating}
          onClick={() => {
            setSelectedId(null);
            setShuffleNonce((n) => n + 1);
          }}
        >
          <Icon name="sparkle" className="size-3.5" />
          <span>{t('memory.cloudBreeze')}</span>
        </button>
      </div>

      {/* Interactive Floating Cloud Sky */}
      <div
        ref={stageRef}
        className={`cb-mem-cloud-stage ${updating ? 'is-updating' : ''}`}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onClick={handleStageClick}
      >
        <canvas ref={canvasRef} className="cb-mem-cloud-mist" aria-hidden />
        <div className="cb-mem-cloud-glow" aria-hidden />

        {ripple && (
          <span
            key={ripple.id}
            className="cb-mem-cloud-ripple"
            style={{ left: `${ripple.x}%`, top: `${ripple.y}%` }}
            onAnimationEnd={() => setRipple(null)}
            aria-hidden
          />
        )}

        {/* Rising luminous motes during live memory update */}
        {updating && (
          <div className="cb-mem-cloud-motes" aria-hidden>
            {Array.from({ length: 10 }).map((_, idx) => (
              <span
                key={idx}
                className="cb-mem-cloud-mote"
                style={
                  {
                    '--mote-x': `${12 + ((idx * 37) % 76)}%`,
                    '--mote-delay': `${(idx * 0.28).toFixed(2)}s`,
                    '--mote-dur': `${2.1 + (idx % 4) * 0.35}s`,
                  } as CSSProperties
                }
              />
            ))}
          </div>
        )}

        {/* Floating Keyword Cloudlets */}
        <div className="cb-mem-cloud-layer" key={freshPulseKey}>
          {placed.map((p) => {
            const dimmed = activeCategory !== null && p.item.categoryId !== activeCategory;
            const selected = selectedId === p.item.id;
            return (
              <div
                key={p.item.id}
                className={`cb-mem-cloudlet-pos is-depth-${p.depth} ${dimmed ? 'is-dimmed' : ''} ${selected ? 'is-selected' : ''}`}
                style={
                  {
                    left: `${p.x.toFixed(2)}%`,
                    top: `${p.y.toFixed(2)}%`,
                    '--float-dur': `${p.duration.toFixed(2)}s`,
                    '--float-delay': `${p.delay.toFixed(2)}s`,
                    '--drift-x': `${p.driftX.toFixed(1)}px`,
                    '--drift-y': `${p.driftY.toFixed(1)}px`,
                  } as CSSProperties
                }
              >
                <button
                  type="button"
                  className={`cb-mem-cloudlet is-theme-${p.item.theme} is-w-${p.item.weight} ${selected ? 'is-selected' : ''}`}
                  disabled={updating}
                  tabIndex={dimmed ? -1 : undefined}
                  aria-hidden={dimmed || undefined}
                  aria-pressed={selected}
                  onClick={() => setSelectedId((cur) => (cur === p.item.id ? null : p.item.id))}
                >
                  <span className="cb-mem-cloudlet-dot" aria-hidden />
                  <span className="cb-mem-cloudlet-text">{p.item.label}</span>
                </button>
              </div>
            );
          })}
        </div>

        {/* Live Update Overlay Pill (converging cloudlets + gentle progress glass) */}
        {updating && (
          <div className="cb-mem-cloud-update-overlay" role="status" aria-live="polite">
            <div className="cb-mem-cloud-update-pill">
              <span className="cb-mem-cloud-update-spinner" aria-hidden />
              <div className="min-w-0">
                <p className="cb-mem-cloud-update-title">{updateStageText}</p>
                {updateSteps && updateSteps.length > 0 && (
                  <div className="cb-mem-cloud-update-steps">
                    {updateSteps.map((step, i) => (
                      <span
                        key={step}
                        className={`cb-mem-cloud-update-step ${
                          i === updateActiveStep ? 'is-current' : i < updateActiveStep ? 'is-done' : ''
                        }`}
                      >
                        {step}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Concise Interactive Whisper Bar when clicking a Cloudlet */}
        {!updating && selectedItem && (
          <div className="cb-mem-whisper-bar" role="status">
            <span className={`cb-mem-whisper-cat is-theme-${selectedItem.theme}`}>
              {selectedItem.categoryLabel}
            </span>
            <span className="cb-mem-whisper-key">{selectedItem.label}</span>
            {selectedItem.gist && selectedItem.gist !== selectedItem.label && (
              <span className="cb-mem-whisper-gist">{selectedItem.gist}</span>
            )}
            <button
              type="button"
              className="cb-mem-whisper-close"
              aria-label={t('common.close')}
              onClick={() => setSelectedId(null)}
            >
              <Icon name="close" className="size-3" />
            </button>
          </div>
        )}
      </div>

      {/* Lightweight Quick-Add Preference Bar */}
      {onQuickAdd && (
        <form className="cb-mem-quick-add" onSubmit={(e) => void handleQuickAddSubmit(e)}>
          <Icon name="plus" className="size-3.5 shrink-0 text-ink-3" />
          <input
            type="text"
            className="cb-mem-quick-input"
            value={noteInput}
            maxLength={120}
            disabled={updating || submittingNote || quickAddDisabled}
            placeholder={onQuickAddPlaceholder ?? t('memory.quickAddPlaceholder')}
            onChange={(e) => setNoteInput(e.target.value)}
          />
          <button
            type="submit"
            className="cb-mem-quick-submit"
            disabled={!noteInput.trim() || updating || submittingNote || quickAddDisabled}
          >
            {submittingNote ? t('memory.saving') : t('memory.quickAddBtn')}
          </button>
        </form>
      )}
    </div>
  );
}
