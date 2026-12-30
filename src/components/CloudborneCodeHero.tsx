import { useId, useState, type CSSProperties, type MouseEvent } from 'react';
import { useI18n } from '../i18n';

/**
 * Animated Cloudborne Code emblem used inside the Composer harness trigger pill.
 */
export function CloudborneCodeGlyph({
  running = false,
  className = 'size-4',
}: {
  running?: boolean;
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `cb-glyph-grad-${uid}`;
  return (
    <span className={`cb-code-glyph ${running ? 'is-running' : ''}`} aria-hidden>
      <svg viewBox="0 0 24 24" className={`${className} shrink-0`}>
        <defs>
          <linearGradient id={gradId} x1="2" y1="3" x2="22" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#7A9DFF" />
            <stop offset="48%" stopColor="#D78EF7" />
            <stop offset="100%" stopColor="#FF8D5C" />
          </linearGradient>
        </defs>
        <circle
          cx="12"
          cy="12"
          r="10.2"
          fill="none"
          stroke={`url(#${gradId})`}
          strokeWidth="1.2"
          strokeDasharray="18 46"
          strokeLinecap="round"
          className="cb-code-glyph-ring"
        />
        <path
          d="M8.1 17.6h7.9a3.7 3.7 0 0 0 .44-7.38 5.05 5.05 0 0 0-9.66-1.26A4.22 4.22 0 0 0 8.1 17.6Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    </span>
  );
}

/**
 * Bespoke animated Hero stage for Cloudborne Code's empty workbench.
 * GPU-composited orbital light rings, aurora breath, twinkling micro-sparks,
 * pointer-reactive 3D micro-tilt, and prismatic wordmark shimmer.
 */
export function CloudborneCodeHero({ style }: { style?: CSSProperties }) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const cloudGrad = `cb-hero-cloud-${uid}`;
  const ringGradA = `cb-hero-ring-a-${uid}`;
  const ringGradB = `cb-hero-ring-b-${uid}`;
  const [tilt, setTilt] = useState({ rx: 0, ry: 0, hovered: false });

  const handleMove = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height) - 0.5;
    setTilt({
      rx: Math.max(-9, Math.min(9, -ny * 18)),
      ry: Math.max(-9, Math.min(9, nx * 18)),
      hovered: true,
    });
  };

  const handleLeave = () => {
    setTilt({ rx: 0, ry: 0, hovered: false });
  };

  return (
    <div className="cb-wb-hero cb-code-hero rise" style={style}>
      <div
        className={`cb-code-stage ${tilt.hovered ? 'is-hovered' : ''}`}
        onMouseMove={handleMove}
        onMouseLeave={handleLeave}
        aria-hidden
      >
        <div className="cb-code-aura" />

        {/* Dual counter-rotating SVG light orbits */}
        <svg viewBox="0 0 120 120" className="cb-code-orbits">
          <defs>
            <linearGradient id={ringGradA} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#7A9DFF" stopOpacity="0.95" />
              <stop offset="50%" stopColor="#E68DF2" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#FF8D5C" stopOpacity="0.08" />
            </linearGradient>
            <linearGradient id={ringGradB} x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#FF8D5C" stopOpacity="0.8" />
              <stop offset="55%" stopColor="#7A9DFF" stopOpacity="0.55" />
              <stop offset="100%" stopColor="#7A9DFF" stopOpacity="0" />
            </linearGradient>
          </defs>

          <circle
            cx="60"
            cy="60"
            r="51"
            fill="none"
            stroke="currentColor"
            strokeWidth="0.75"
            strokeOpacity="0.12"
            strokeDasharray="2 5"
          />
          <circle
            cx="60"
            cy="60"
            r="51"
            fill="none"
            stroke={`url(#${ringGradA})`}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray="78 245"
            className="cb-code-orbit-outer"
          />
          <circle
            cx="60"
            cy="60"
            r="41"
            fill="none"
            stroke={`url(#${ringGradB})`}
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeDasharray="48 212"
            className="cb-code-orbit-inner"
          />
        </svg>

        {/* Subtle twinkling four-point sparks */}
        <svg viewBox="0 0 16 16" className="cb-code-spark cb-code-spark--a">
          <path d="M8 1c.4 3.4 2.6 5.6 6 6-3.4.4-5.6 2.6-6 6-.4-3.4-2.6-5.6-6-6 3.4-.4 5.6-2.6 6-6Z" fill="currentColor" />
        </svg>
        <svg viewBox="0 0 16 16" className="cb-code-spark cb-code-spark--b">
          <path d="M8 1c.4 3.4 2.6 5.6 6 6-3.4.4-5.6 2.6-6 6-.4-3.4-2.6-5.6-6-6 3.4-.4 5.6-2.6 6-6Z" fill="currentColor" />
        </svg>

        {/* Center porcelain/obsidian glass medallion */}
        <div
          className="cb-code-medallion"
          style={{
            transform: `perspective(420px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) translateZ(0)`,
          }}
        >
          <span className="cb-code-medallion-sheen" />
          <svg viewBox="0 0 24 24" className="cb-code-cloud-mark">
            <defs>
              <linearGradient id={cloudGrad} x1="2" y1="3" x2="22" y2="21" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#6D95FF" />
                <stop offset="48%" stopColor="#E48EF2" />
                <stop offset="100%" stopColor="#FF8956" />
              </linearGradient>
            </defs>
            <path
              d="M7.6 18.5h9.1a4.3 4.3 0 0 0 .5-8.57A5.8 5.8 0 0 0 6.1 8.4a4.9 4.9 0 0 0 1.5 10.1Z"
              fill={`url(#${cloudGrad})`}
            />
          </svg>
        </div>
      </div>

      <h1 className="cb-code-wordmark">{t('wb.heroTitle')}</h1>
    </div>
  );
}
