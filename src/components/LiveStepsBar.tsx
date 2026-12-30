import { memo, useMemo, useState } from 'react';
import type { Session } from '../agent';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

interface StepEntry {
  text: string;
  completed: boolean;
}

/**
 * Extracts the most recent active `todo_list` from a session so users always see
 * live multi-step execution progress pinned above the composer (Mira / Antigravity style).
 */
export function latestStepsOf(session: Session | null): StepEntry[] {
  if (!session || session.turns.length === 0) return [];
  for (let ti = session.turns.length - 1; ti >= 0; ti--) {
    const turn = session.turns[ti];
    for (let ii = turn.items.length - 1; ii >= 0; ii--) {
      const item = turn.items[ii];
      if (item.type === 'todo_list' && item.items.length > 0) {
        return item.items;
      }
    }
    // Only look back into the latest turn once a new turn has started without a plan yet
    if (ti === session.turns.length - 1 && turn.status === 'running') continue;
    break;
  }
  return [];
}

export const LiveStepsBar = memo(function LiveStepsBar({
  session,
  running,
}: {
  session: Session | null;
  running: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const steps = useMemo(() => latestStepsOf(session), [session]);

  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.completed).length;
  const allDone = doneCount === steps.length;
  const currentStep = steps.find((s) => !s.completed);
  const pct = Math.round((doneCount / steps.length) * 100);

  return (
    <div className={`cb-steps-bar ${allDone ? 'is-all-done' : ''} ${expanded ? 'is-open' : ''}`}>
      <button
        type="button"
        className="cb-steps-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <Icon name="listChecks" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
        <span className="cb-steps-count">
          {allDone
            ? t('steps.allDone', { total: steps.length })
            : t('steps.progress', { done: doneCount, total: steps.length })}
        </span>
        {!allDone && currentStep && (
          <>
            <span className="cb-steps-dot" aria-hidden>
              ·
            </span>
            <span className={`cb-steps-current ${running ? 'shimmer' : ''}`}>{currentStep.text}</span>
          </>
        )}
        <span className="cb-steps-track" aria-hidden>
          <span className="cb-steps-fill" style={{ width: `${Math.max(8, pct)}%` }} />
        </span>
        <Icon
          name="chevronDown"
          className={`size-3.5 shrink-0 text-ink-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
        />
      </button>

      {expanded && (
        <ul className="cb-steps-list">
          {steps.map((step, idx) => {
            const isActive = !step.completed && step === currentStep && running;
            return (
              <li
                key={idx}
                className={`cb-steps-item ${step.completed ? 'is-done' : ''} ${isActive ? 'is-active' : ''}`}
              >
                <span className="cb-steps-box" aria-hidden>
                  {step.completed ? (
                    <Icon name="check" className="size-2.5" />
                  ) : isActive ? (
                    <span className="cb-steps-pulse" />
                  ) : null}
                </span>
                <span className="min-w-0 flex-1">{step.text}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
