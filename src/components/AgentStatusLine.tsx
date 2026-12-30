import { useEffect, useMemo, useRef, useState } from 'react';
import { isTurnAwaitingInput, type ActivityPhase, type Turn } from '../agent';
import { useI18n } from '../i18n';

const MOD_KEY = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

const VERBS_BY_PHASE: Record<ActivityPhase, readonly string[]> = {
  thinking: [
    'Pondering',
    'Architecting',
    'Synthesizing',
    'Ruminating',
    'Percolating',
    'Connecting dots',
    'Crystallizing',
    'Contemplating',
  ],
  exploring: [
    'Spelunking',
    'Scouting',
    'Tracing',
    'Surveying',
    'Unraveling',
    'Indexing',
  ],
  editing: [
    'Sculpting',
    'Forging',
    'Weaving',
    'Crafting',
    'Polishing',
    'Inscribing',
  ],
  command: [
    'Executing',
    'Verifying',
    'Tinkering',
    'Hammering',
    'Probing',
  ],
  asking: [
    'Checking in',
    'Pausing',
    'Awaiting you',
  ],
  responding: [
    'Composing',
    'Articulating',
    'Distilling',
    'Drafting',
  ],
};

const PLAYFUL_VERBS: readonly string[] = [
  'Combobulating',
  'Marinating',
  'Simmering',
  'Brewing',
  'Untangling',
  'Moonwalking',
  'Photosynthesizing',
  'Daydreaming',
];

function shortTargetLabel(raw: string | null | undefined, maxLen = 28): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // If it looks like a file path without spaces, prefer its basename (or last 2 segments if very short)
  if (!/\s/.test(trimmed) && /[\\/]/.test(trimmed)) {
    const clean = trimmed.replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/);
    const base = parts[parts.length - 1] || clean;
    return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base;
  }
  const singleLine = trimmed.split('\n')[0].trim();
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 1)}…` : singleLine;
}

export function formatElapsed(secs: number): string {
  if (secs < 60) return `${Math.max(0, secs)}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}m ${s < 10 ? `0${s}` : s}s`;
}

export function formatStreamedVolume(chars: number): string | null {
  // Approximate tokens (~3.6 chars/token across mixed CJK/code) so telemetry feels familiar like Claude Code's ↓ 1.4k
  const approxTokens = Math.round(chars / 3.6);
  if (approxTokens < 12) return null;
  if (approxTokens < 1000) return `↓ ${approxTokens}`;
  return `↓ ${(approxTokens / 1000).toFixed(1)}k`;
}

export function resolveEffectivePhase(turn: Turn): {
  phase: ActivityPhase;
  tool: string | null;
  target: string | null;
  streamedChars: number;
} {
  const streamedChars = turn.activity?.streamed_chars ?? 0;
  if (isTurnAwaitingInput(turn)) {
    return { phase: 'asking', tool: 'request_user_input', target: null, streamedChars };
  }
  if (turn.activity) {
    return {
      phase: turn.activity.phase,
      tool: turn.activity.tool ?? null,
      target: turn.activity.target ?? null,
      streamedChars,
    };
  }
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i];
    if (item.type === 'command_execution' && item.status === 'in_progress') {
      return { phase: 'command', tool: 'exec', target: item.command, streamedChars };
    }
    if (item.type === 'file_change' && item.status === 'in_progress') {
      return { phase: 'editing', tool: 'edit_file', target: item.changes[0]?.path ?? null, streamedChars };
    }
    if (item.type === 'explore' && item.status === 'in_progress') {
      return { phase: 'exploring', tool: item.kind, target: item.target, streamedChars };
    }
    if (item.type === 'agent_message' && item.status === 'in_progress') {
      return { phase: 'responding', tool: null, target: null, streamedChars: Math.max(streamedChars, item.text.length) };
    }
  }
  return { phase: 'thinking', tool: null, target: null, streamedChars };
}

function LivingBeacon({ phase }: { phase: ActivityPhase }) {
  if (phase === 'asking') {
    return (
      <span className="cb-beacon cb-beacon--ask" aria-hidden>
        <svg viewBox="0 0 16 16" className="size-4">
          <circle cx="8" cy="8" r="6" className="cb-beacon-halo" />
          <circle cx="8" cy="8" r="2.8" fill="currentColor" />
        </svg>
      </span>
    );
  }
  if (phase === 'exploring') {
    return (
      <span className="cb-beacon cb-beacon--explore" aria-hidden>
        <svg viewBox="0 0 16 16" className="size-4">
          <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.35" strokeDasharray="9 6" className="cb-beacon-ring" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </svg>
      </span>
    );
  }
  if (phase === 'editing') {
    return (
      <span className="cb-beacon cb-beacon--edit" aria-hidden>
        <svg viewBox="0 0 16 16" className="size-4">
          <path
            d="M8 1.8L10.1 5.9L14.2 8L10.1 10.1L8 14.2L5.9 10.1L1.8 8L5.9 5.9L8 1.8Z"
            fill="currentColor"
            className="cb-beacon-nib"
          />
        </svg>
      </span>
    );
  }
  if (phase === 'command') {
    return (
      <span className="cb-beacon cb-beacon--cmd" aria-hidden>
        <svg viewBox="0 0 16 16" className="size-4">
          <path
            d="M3.5 5L7 8L3.5 11M8.5 11H12.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }
  return (
    <span className="cb-beacon cb-beacon--think" aria-hidden>
      <svg viewBox="0 0 16 16" className="size-4">
        <path
          d="M8 1.4C8.5 4.8 11.2 7.5 14.6 8C11.2 8.5 8.5 11.2 8 14.6C7.5 11.2 4.8 8.5 1.4 8C4.8 7.5 7.5 4.8 8 1.4Z"
          fill="currentColor"
          className="cb-beacon-star"
        />
        <circle cx="13" cy="3.2" r="1.1" fill="currentColor" className="cb-beacon-spark" />
      </svg>
    </span>
  );
}

export function AgentStatusLine({
  turn,
  hasFolds,
  foldsExpanded,
  onToggleFolds,
  onStop,
}: {
  turn: Turn;
  hasFolds: boolean;
  foldsExpanded: boolean;
  onToggleFolds: () => void;
  onStop?: () => void;
}) {
  const { t } = useI18n();
  const baseStartedAt = useRef<number>(turn.started_at ?? Date.now());
  useEffect(() => {
    if (turn.started_at) baseStartedAt.current = turn.started_at;
  }, [turn.started_at]);

  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - baseStartedAt.current) / 1000)),
  );
  const [autoTick, setAutoTick] = useState(0);
  const [pokeTick, setPokeTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const cycle = window.setInterval(() => {
      setAutoTick((n) => n + 1);
    }, 6500);
    return () => window.clearInterval(cycle);
  }, []);

  const { phase, tool, target, streamedChars } = useMemo(
    () => resolveEffectivePhase(turn),
    [turn],
  );

  const verbPool = useMemo(() => {
    const base = VERBS_BY_PHASE[phase] ?? VERBS_BY_PHASE.thinking;
    if (phase === 'thinking' && (elapsedSec >= 14 || pokeTick > 0)) {
      return [...base, ...PLAYFUL_VERBS];
    }
    if (pokeTick > 0 && phase !== 'asking') {
      return [...base, ...PLAYFUL_VERBS.slice(0, 4)];
    }
    return base;
  }, [phase, elapsedSec, pokeTick]);

  const verbIndex = (autoTick + pokeTick * 3) % verbPool.length;
  const activeVerb = verbPool[verbIndex] ?? 'Thinking';

  const subLabel = useMemo(() => {
    const short = shortTargetLabel(target);
    switch (phase) {
      case 'asking':
        return t('status.subAsking');
      case 'editing':
        if (tool === 'delete_file') {
          return short ? t('status.subDeleting', { target: short }) : t('status.subEditingGeneric');
        }
        if (tool === 'move_file') {
          return short ? t('status.subMoving', { target: short }) : t('status.subEditingGeneric');
        }
        return short ? t('status.subEditing', { target: short }) : t('status.subEditingGeneric');
      case 'exploring':
        if (tool === 'subagent') {
          return short ? `${t('subagent.explore')} · ${short}` : t('subagent.running');
        }
        if (tool === 'web_search') {
          return short ? t('status.subSearching', { target: short }) : t('status.subExploring');
        }
        if (tool === 'web_fetch') {
          return short ? t('status.subFetching', { target: short }) : t('status.subExploring');
        }
        if (tool === 'read_file' || tool === 'read' || tool === 'read_skill' || tool === 'memory_read') {
          return short ? t('status.subReading', { target: short }) : t('status.subExploring');
        }
        if (tool === 'grep') {
          return short ? t('status.subSearching', { target: short }) : t('status.subExploring');
        }
        if (tool === 'glob' || tool === 'list_files' || tool === 'list') {
          return short ? t('status.subScanning', { target: short }) : t('status.subExploring');
        }
        return short ? t('status.subReading', { target: short }) : t('status.subExploring');
      case 'command':
        return short ? t('status.subCommand', { target: short }) : t('status.subCommandGeneric');
      case 'responding':
        return t('status.subResponding');
      case 'thinking':
      default:
        if (tool === 'todo_write') {
          return t('status.subPlanning');
        }
        return elapsedSec >= 25 ? t('status.subDeepThinking') : t('status.subThinking');
    }
  }, [phase, tool, target, elapsedSec, t]);

  const volumeText = formatStreamedVolume(streamedChars);

  return (
    <div className={`cb-status-line ${phase === 'asking' ? 'is-asking' : ''}`} role="status" aria-live="polite">
      <div className="cb-status-main">
        <LivingBeacon phase={phase} />
        <button
          type="button"
          className="cb-status-verb-btn"
          title={t('status.pokeHint')}
          onClick={() => setPokeTick((n) => n + 1)}
        >
          <span key={`${phase}-${activeVerb}-${pokeTick}`} className="cb-status-verb shimmer">
            {activeVerb}…
          </span>
        </button>
        <span className="cb-status-sep" aria-hidden>
          ·
        </span>
        <span className="cb-status-sub">{subLabel}</span>
      </div>

      <div className="cb-status-telemetry">
        <span className="cb-status-metric">{formatElapsed(elapsedSec)}</span>
        {volumeText && (
          <>
            <span className="cb-status-dot" aria-hidden>
              ·
            </span>
            <span className="cb-status-metric">{volumeText}</span>
          </>
        )}
        {hasFolds && (
          <button
            type="button"
            className="cb-status-chip"
            title={`${t(foldsExpanded ? 'status.collapseAll' : 'status.expandAll')} (${MOD_KEY}O)`}
            onClick={onToggleFolds}
          >
            <span>{t(foldsExpanded ? 'status.collapseAll' : 'status.expandAll')}</span>
            <kbd>{MOD_KEY}O</kbd>
          </button>
        )}
        {onStop && (
          <button
            type="button"
            className="cb-status-chip cb-status-chip--stop"
            onClick={onStop}
          >
            <span>{t('status.escStop')}</span>
          </button>
        )}
      </div>
    </div>
  );
}
