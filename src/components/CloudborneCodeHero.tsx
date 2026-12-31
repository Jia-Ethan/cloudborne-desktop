import { useId, useMemo, type CSSProperties } from 'react';
import { getDailyWorkbenchGreeting } from '../greetings';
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
 * Claude Desktop–inspired calm editorial greeting for Cloudborne Code's empty workbench.
 * Adapts daily and by time-of-day with a refined inline Cloudborne dawn emblem and serif greeting.
 */
export function CloudborneCodeHero({
  userName,
  projectName,
  style,
}: {
  userName?: string | null;
  projectName?: string | null;
  style?: CSSProperties;
}) {
  const { lang } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const cloudGrad = `cb-greet-cloud-${uid}`;

  const greeting = useMemo(
    () =>
      getDailyWorkbenchGreeting({
        name: userName,
        lang,
        projectName,
      }),
    [userName, lang, projectName],
  );

  return (
    <div className="cb-wb-hero cb-greet-hero rise" style={style}>
      <div className="cb-greet-row">
        <span className="cb-greet-mark" aria-hidden>
          <span className="cb-greet-mark-aura" />
          <svg viewBox="0 0 24 24" className="cb-greet-mark-svg">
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
        </span>

        <h1 className="cb-greet-heading">{greeting.headline}</h1>
      </div>

      <p className="cb-greet-sub">{greeting.subtitle}</p>
    </div>
  );
}
