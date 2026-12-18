/**
 * Lightweight domain-warped interactive smoke renderer for L1 烟青 cards.
 * Pre-generates 3 wispy fBm puff sprites per tone lazily on first mount,
 * renders at ~0.55x resolution, pauses off-screen or when tab is hidden,
 * and paints a single static frame under prefers-reduced-motion.
 */

interface SmokeSpriteSet {
  lightWhite: HTMLCanvasElement[];
  lightJade: HTMLCanvasElement[];
  darkLight: HTMLCanvasElement[];
  darkDeep: HTMLCanvasElement[];
}

interface Puff {
  x: number;
  y: number;
  dx: number;
  dy: number;
  vx: number;
  vy: number;
  scale: number;
  aspect: number;
  rot: number;
  vrot: number;
  phase: number;
  alpha: number;
  spriteIdx: number;
  kind: 'main' | 'accent';
  depth: number;
}

export interface MistCanvasOptions {
  forceDark?: boolean;
  compact?: boolean;
  isDark?: () => boolean;
}

export interface MistCanvasController {
  setPointer: (nx: number, ny: number, active: boolean) => void;
  destroy: () => void;
}

const NOOP_CONTROLLER: MistCanvasController = {
  setPointer: () => {},
  destroy: () => {},
};

let cachedSprites: SmokeSpriteSet | null | undefined;

function hash2(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function vnoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed);
  const b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed);
  const d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a + (a - b - c + d) * u) * v;
}

function fbm(x: number, y: number, seed: number): number {
  let val = 0;
  let amp = 0.54;
  let freq = 1;
  for (let i = 0; i < 4; i++) {
    val += amp * vnoise(x * freq, y * freq, seed + i * 17);
    freq *= 2.04;
    amp *= 0.5;
  }
  return val;
}

function makeSmokeSprite(seed: number, r: number, g: number, b: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const sz = 112;
  const canvas = document.createElement('canvas');
  canvas.width = sz;
  canvas.height = sz;
  const ctx = canvas.getContext?.('2d');
  if (!ctx || typeof ctx.createImageData !== 'function') return null;
  const img = ctx.createImageData(sz, sz);
  const data = img.data;
  for (let y = 0; y < sz; y++) {
    for (let x = 0; x < sz; x++) {
      const u = (x / (sz - 1)) * 2 - 1;
      const v = (y / (sz - 1)) * 2 - 1;
      const dist = Math.sqrt(u * u + v * v);
      if (dist >= 1) continue;
      const nx = u * 2.1 + 4;
      const ny = v * 2.1 + 4;
      const wx = fbm(nx, ny, seed) - 0.5;
      const wy = fbm(nx + 5.2, ny + 1.3, seed + 31) - 0.5;
      const n = fbm(nx + wx * 1.9, ny + wy * 1.9, seed + 71);
      const falloff = Math.pow(1 - dist, 1.95);
      const wisp = Math.max(0, (n - 0.36) * 2.25);
      const alpha = Math.min(1, falloff * wisp);
      const idx = (y * sz + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = Math.round(alpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function getSprites(): SmokeSpriteSet | null {
  if (cachedSprites !== undefined) return cachedSprites;
  const specs: Array<[number, number, number, number]> = [
    [3, 255, 255, 255],
    [11, 246, 254, 251],
    [29, 255, 255, 255],
    [7, 48, 128, 114],
    [19, 68, 150, 134],
    [43, 38, 112, 98],
    [5, 168, 236, 224],
    [17, 134, 212, 198],
    [37, 194, 246, 236],
    [13, 66, 152, 136],
    [23, 84, 174, 158],
    [53, 52, 132, 118],
  ];
  const built: HTMLCanvasElement[] = [];
  for (const [seed, r, g, b] of specs) {
    const sp = makeSmokeSprite(seed, r, g, b);
    if (!sp) {
      cachedSprites = null;
      return null;
    }
    built.push(sp);
  }
  cachedSprites = {
    lightWhite: built.slice(0, 3),
    lightJade: built.slice(3, 6),
    darkLight: built.slice(6, 9),
    darkDeep: built.slice(9, 12),
  };
  return cachedSprites;
}

function defaultIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return root.getAttribute('data-theme') === 'dark' || root.classList.contains('dark');
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function attachMistCanvas(
  canvas: HTMLCanvasElement | null | undefined,
  options: MistCanvasOptions = {},
): MistCanvasController {
  if (!canvas || typeof window === 'undefined') return NOOP_CONTROLLER;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return NOOP_CONTROLLER;
  const sprites = getSprites();
  if (!sprites) return NOOP_CONTROLLER;

  const forceDark = Boolean(options.forceDark);
  const compact = Boolean(options.compact);
  const resolveDark = options.isDark ?? defaultIsDark;
  const reduceQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  let reduced = reduceQuery ? reduceQuery.matches : prefersReducedMotion();
  const count = compact ? 22 : 30;

  let w = 480;
  let h = 160;
  let raf: number | null = null;
  let destroyed = false;
  let last = 0;
  let inViewport = true;
  let tabVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';

  const ptr = { x: 0.72, y: 0.26, vx: 0, vy: 0, active: false };

  const puffs: Puff[] = [];
  for (let i = 0; i < count; i++) {
    const kind: 'main' | 'accent' = i % 5 < 2 ? 'accent' : 'main';
    const depth = 0.55 + Math.random() * 0.9;
    puffs.push({
      x: Math.random() * 1.3 - 0.15,
      y: Math.random() * 1.2 - 0.1,
      dx: (0.008 + Math.random() * 0.014) * depth * (i % 7 === 0 ? -0.45 : 1),
      dy: (Math.random() - 0.5) * 0.0045,
      vx: 0,
      vy: 0,
      scale: (compact ? 0.42 : 0.24) + Math.random() * (compact ? 0.36 : 0.24),
      aspect: 1.45 + Math.random() * 0.55,
      rot: (Math.random() - 0.5) * 0.9,
      vrot: (Math.random() - 0.5) * 0.08,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.38 + Math.random() * 0.34,
      spriteIdx: i % 3,
      kind,
      depth,
    });
  }

  function resize() {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    w = Math.max(160, Math.round(rect.width * 0.55));
    h = Math.max(90, Math.round(rect.height * 0.55));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  function renderFrame(ts: number, advance: boolean) {
    if (!ctx || !sprites) return;
    const dt = advance ? Math.min(0.05, last ? (ts - last) / 1000 : 1 / 60) : 0;
    if (advance) last = ts;
    const t = ts / 1000;
    const isDark = forceDark || resolveDark();

    ctx.clearRect(0, 0, w, h);
    const aspectRatio = w / Math.max(1, h);
    const radius = compact ? 0.62 : 0.78;
    const fadeRadius = compact ? 0.42 : 0.52;

    for (let i = 0; i < puffs.length; i++) {
      const p = puffs[i];
      if (advance) {
        p.x += (p.dx + p.vx) * dt;
        p.y += (p.dy + Math.sin(t * 0.45 + p.phase) * 0.004 + p.vy) * dt;
        p.rot += p.vrot * dt;

        if (ptr.active) {
          const rx = (p.x - ptr.x) * aspectRatio;
          const ry = p.y - ptr.y;
          const d2 = rx * rx + ry * ry;
          if (d2 < radius * radius && d2 > 0.0001) {
            const d = Math.sqrt(d2);
            const fall = 1 - d / radius;
            const push = fall * fall * 1.65 * p.depth;
            const speed = Math.min(4.5, Math.hypot(ptr.vx * aspectRatio, ptr.vy));
            p.vx += ((rx / d) * (push + speed * fall * 0.55) * dt * 5.2) / aspectRatio;
            p.vy += (ry / d) * (push + speed * fall * 0.55) * dt * 5.2;
            const cross = rx * ptr.vy - ry * ptr.vx;
            const swirl = (cross >= 0 ? 1 : -1) * fall * (0.45 + speed * 0.35) * p.depth;
            p.vx += ((-ry / d) * swirl * dt * 2.8) / aspectRatio;
            p.vy += (rx / d) * swirl * dt * 2.8;
            p.vrot += (cross >= 0 ? 0.28 : -0.28) * fall * dt;
          }
        }

        const damp = Math.exp(-2.15 * dt);
        p.vx *= damp;
        p.vy *= damp;
        p.vrot *= Math.exp(-1.4 * dt);

        if (p.x > 1.32) p.x = -0.3;
        if (p.x < -0.32) p.x = 1.3;
        if (p.y > 1.28) p.y = -0.25;
        if (p.y < -0.28) p.y = 1.25;
      }

      const breathe = advance ? 0.78 + 0.22 * Math.sin(t * 0.7 + p.phase) : 0.88;
      let fadeNear = 1;
      if (advance && ptr.active) {
        const d = Math.hypot((p.x - ptr.x) * aspectRatio, p.y - ptr.y);
        fadeNear = Math.min(1, 0.22 + (d / fadeRadius) * 0.78);
      }

      const sprite = isDark
        ? p.kind === 'main'
          ? sprites.darkLight[p.spriteIdx]
          : sprites.darkDeep[p.spriteIdx]
        : p.kind === 'main'
          ? sprites.lightWhite[p.spriteIdx]
          : sprites.lightJade[p.spriteIdx];

      ctx.globalCompositeOperation = isDark ? 'screen' : 'source-over';
      ctx.globalAlpha =
        p.alpha *
        breathe *
        fadeNear *
        (isDark ? (p.kind === 'main' ? 0.5 : 0.38) : p.kind === 'main' ? 0.96 : 0.56);

      const pw = p.scale * w * p.aspect;
      const ph = p.scale * w * 0.78;
      ctx.save();
      ctx.translate(p.x * w, p.y * h);
      ctx.rotate(p.rot);
      ctx.drawImage(sprite, -pw * 0.5, -ph * 0.5, pw, ph);
      ctx.restore();
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    if (advance) {
      ptr.vx *= 0.82;
      ptr.vy *= 0.82;
    }
  }

  function tick(ts: number) {
    if (destroyed || !inViewport || !tabVisible || reduced) {
      raf = null;
      return;
    }
    renderFrame(ts, true);
    raf = requestAnimationFrame(tick);
  }

  function ensureRunning() {
    if (destroyed || reduced || !inViewport || !tabVisible || raf !== null) return;
    if (typeof requestAnimationFrame !== 'function') return;
    last = 0;
    raf = requestAnimationFrame(tick);
  }

  canvas.width = w;
  canvas.height = h;
  resize();
  if (reduced) {
    renderFrame(0, false);
  } else {
    ensureRunning();
  }

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      resize();
      if (reduced && !destroyed) renderFrame(0, false);
    });
    ro.observe(canvas);
  }

  let io: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(
      (entries) => {
        inViewport = entries[0]?.isIntersecting !== false;
        if (inViewport) ensureRunning();
      },
      { threshold: 0.02 },
    );
    io.observe(canvas);
  }

  let mo: MutationObserver | null = null;
  if (!forceDark && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    mo = new MutationObserver(() => {
      if (reduced && !destroyed) renderFrame(0, false);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  }

  const onVisibility = () => {
    tabVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (tabVisible) ensureRunning();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  const onReduceChange = (e: MediaQueryListEvent) => {
    reduced = Boolean(e.matches);
    if (destroyed) return;
    if (reduced) {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf);
      }
      raf = null;
      ptr.active = false;
      ptr.vx = 0;
      ptr.vy = 0;
      renderFrame(0, false);
    } else {
      ensureRunning();
    }
  };
  if (reduceQuery) {
    if (typeof reduceQuery.addEventListener === 'function') {
      reduceQuery.addEventListener('change', onReduceChange);
    } else if (typeof reduceQuery.addListener === 'function') {
      reduceQuery.addListener(onReduceChange);
    }
  }

  return {
    setPointer(nx: number, ny: number, active: boolean) {
      const cx = Math.max(0, Math.min(1, nx));
      const cy = Math.max(0, Math.min(1, ny));
      if (active && ptr.active) {
        ptr.vx = Math.max(-8, Math.min(8, (cx - ptr.x) * 32));
        ptr.vy = Math.max(-8, Math.min(8, (cy - ptr.y) * 32));
      } else {
        ptr.vx = 0;
        ptr.vy = 0;
      }
      ptr.x = cx;
      ptr.y = cy;
      ptr.active = active;
    },
    destroy() {
      destroyed = true;
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf);
      }
      raf = null;
      ro?.disconnect();
      io?.disconnect();
      mo?.disconnect();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (reduceQuery) {
        if (typeof reduceQuery.removeEventListener === 'function') {
          reduceQuery.removeEventListener('change', onReduceChange);
        } else if (typeof reduceQuery.removeListener === 'function') {
          reduceQuery.removeListener(onReduceChange);
        }
      }
    },
  };
}
