import type { ToolId } from '../api';
import { Logo, type LogoId } from './Logo';

// Each tool's own harness mark on a crisp tile.
const HARNESS_LOGO: Record<ToolId, LogoId> = {
  codex: 'codex',
  claude: 'claudecode',
  antigravity: 'antigravity',
  zcode: 'zai',
  grok: 'grok',
  pi: 'pi',
  dsh: 'dsh',
};

// Primary model vendor mark paired with each coding harness.
export const VENDOR_OF_TOOL: Record<
  ToolId,
  { vendorLogo: LogoId; harnessLogo: LogoId; accent: string; cluster?: LogoId[]; statusPlatform: string }
> = {
  dsh: {
    vendorLogo: 'deepseek',
    harnessLogo: 'dsh',
    accent: '#4d6bfe',
    statusPlatform: 'deepseek',
  },
  claude: {
    vendorLogo: 'claude',
    harnessLogo: 'claudecode',
    accent: '#d97757',
    statusPlatform: 'anthropic',
  },
  codex: {
    vendorLogo: 'openai',
    harnessLogo: 'codex',
    accent: '#5b6cff',
    statusPlatform: 'openai',
  },
  antigravity: {
    vendorLogo: 'gemini',
    harnessLogo: 'antigravity',
    accent: '#7c5cff',
    statusPlatform: 'gemini',
  },
  zcode: {
    vendorLogo: 'zhipu',
    harnessLogo: 'zai',
    accent: '#3b82f6',
    cluster: ['zhipu', 'deepseek', 'kimi', 'minimax'],
    statusPlatform: 'zhipu',
  },
  grok: {
    vendorLogo: 'grok',
    harnessLogo: 'grok',
    accent: '#78716c',
    statusPlatform: 'grok',
  },
  pi: {
    vendorLogo: 'openai',
    harnessLogo: 'pi',
    accent: '#10a37f',
    cluster: ['openai', 'claude', 'gemini', 'deepseek'],
    statusPlatform: 'openai',
  },
};

const BOX = { xs: 'size-5 rounded-[6px]', sm: 'size-6 rounded-[7px]', md: 'size-12 rounded-[14px]' };

export function ToolGlyph({ id, size = 'md' }: { id: ToolId; size?: 'xs' | 'sm' | 'md' }) {
  const box = BOX[size];
  const logo = HARNESS_LOGO[id] ?? 'cloudborne';
  const mark =
    size === 'xs'
      ? 'size-[13px]'
      : size === 'sm'
        ? 'size-[15px]'
        : id === 'codex' || id === 'dsh'
          ? 'size-8'
          : 'size-[26px]';
  return (
    <div
      className={`flex ${box} shrink-0 items-center justify-center bg-white text-[#141414] shadow-[inset_0_0_0_1px_rgb(20_20_20/0.08)]`}
      aria-hidden
    >
      <Logo id={logo} className={mark} />
    </div>
  );
}

/**
 * Dual-mark Company × Coding Harness emblem for the v2 Home Bento cards,
 * with a live connection pulse bridge between the vendor and harness marks.
 */
export function VendorHarnessGlyph({
  id,
  connecting,
  connected,
  justConnected,
}: {
  id: ToolId;
  connecting?: boolean;
  connected?: boolean;
  justConnected?: boolean;
}) {
  const meta = VENDOR_OF_TOOL[id];
  return (
    <div
      className={`cb-vh-pair ${connecting ? 'is-connecting' : ''} ${connected ? 'is-connected' : ''} ${
        justConnected ? 'is-snap' : ''
      }`}
      style={{ '--vh-accent': meta.accent } as React.CSSProperties}
      aria-hidden
    >
      {/* Model Company Tile */}
      <div className="cb-vh-tile cb-vh-vendor">
        {meta.cluster && id === 'pi' ? (
          <div className="grid grid-cols-2 gap-0.5 p-1">
            {meta.cluster.map((l) => (
              <Logo key={l} id={l} className="size-3.5" />
            ))}
          </div>
        ) : (
          <Logo id={meta.vendorLogo} className="size-[22px]" />
        )}
      </div>

      {/* Animated Link Bridge */}
      <div className="cb-vh-bridge">
        <svg viewBox="0 0 28 16" className="w-7 h-4" fill="none">
          <path
            d="M2 8 H26"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            className="cb-vh-beam"
            d="M2 8 H26"
            stroke="var(--vh-accent)"
            strokeWidth="2.2"
            strokeLinecap="round"
            pathLength="100"
          />
        </svg>
      </div>

      {/* Harness Tile */}
      <div className="cb-vh-tile cb-vh-harness">
        <Logo
          id={meta.harnessLogo}
          className={id === 'codex' || id === 'dsh' ? 'size-[28px]' : 'size-[23px]'}
        />
        {connected && (
          <span className="cb-vh-check">
            <svg viewBox="0 0 12 12" className="size-2.5" fill="none">
              <path
                d="M2.4 6.2 5 8.7 9.6 3.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        )}
      </div>
    </div>
  );
}
