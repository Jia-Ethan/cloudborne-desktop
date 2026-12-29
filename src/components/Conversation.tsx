import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { api, errorText } from '../api';
import { toBlocks, type AgentItem, type Block, type Question, type Session, type Turn } from '../agent';
import { useI18n, type MessageKey } from '../i18n';
import { AgentStatusLine } from './AgentStatusLine';
import { Icon, type IconName } from './Icon';
import { Markdown } from './Markdown';

interface FoldSignal {
  gen: number;
  open: boolean;
  sessionId: string;
}

/** Collapsible row: a quiet one-line summary that opens to the details. */
function Fold({
  icon,
  label,
  running,
  failed,
  foldSignal,
  children,
}: {
  icon: IconName;
  label: string;
  running?: boolean;
  failed?: boolean;
  foldSignal?: FoldSignal;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const lastAppliedKey = useRef('');
  const hasChildren = Boolean(children);
  useEffect(() => {
    if (!foldSignal || foldSignal.gen <= 0) return;
    const key = `${foldSignal.sessionId}:${foldSignal.gen}`;
    if (key !== lastAppliedKey.current) {
      lastAppliedKey.current = key;
      if (hasChildren) setOpen(foldSignal.open);
    }
  }, [foldSignal, hasChildren]);

  return (
    <div className={`fold ${open ? 'open' : ''} ${failed ? 'failed' : ''}`}>
      <button className="fold-head" disabled={!children} onClick={() => setOpen((o) => !o)}>
        <Icon name={icon} className="size-[15px]" />
        <b className={running ? 'shimmer' : ''}>{label}</b>
        {children && <Icon name="chevronDown" className="fold-chevron size-3.5" />}
      </button>
      {open && children && <div className="fold-body">{children}</div>}
    </div>
  );
}

type Cmd = Extract<AgentItem, { type: 'command_execution' }>;
type FileChange = Extract<AgentItem, { type: 'file_change' }>;
type ExploreItem = Extract<AgentItem, { type: 'explore' }>;
type Reasoning = Extract<AgentItem, { type: 'reasoning' }>;
type Ask = Extract<AgentItem, { type: 'question' }>;
type SteerMsg = Extract<AgentItem, { type: 'steer_message' }>;
type OnAnswer = (request: string, answers: Record<string, string[]>) => Promise<void>;

/**
 * The thinking summary. While it is being written it stays open and shows its
 * latest lines under a fade; once done it folds to "Thought for N s".
 */
function Thinking({
  item,
  live,
  foldSignal,
}: {
  item: Reasoning;
  live: boolean;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  const streaming = live && item.status === 'in_progress';
  // Fade the top only once older lines are actually cut off.
  useLayoutEffect(() => {
    const el = box.current;
    const inner = el?.firstElementChild as HTMLElement | null;
    setClipped(!!el && !!inner && inner.offsetHeight > el.clientHeight + 1);
  }, [item.text, streaming]);
  if (streaming) {
    if (!item.text.trim()) return null;
    return (
      <div className="thinking-live">
        <div ref={box} className={`thinking-live-text ${clipped ? 'clipped' : ''}`}>
          <Markdown text={item.text} />
        </div>
      </div>
    );
  }
  if (!item.text.trim()) return null;
  const secs = item.duration_ms ? Math.max(1, Math.round(item.duration_ms / 1000)) : 0;
  return (
    <Fold
      icon="sparkle"
      label={secs ? t('agent.thoughtFor', { s: secs }) : t('agent.thought')}
      foldSignal={foldSignal}
    >
      <Markdown text={item.text} />
    </Fold>
  );
}

const RECOMMENDED = /\s*[(（](recommended|推荐)[)）]\s*$/i;
const OTHER = '\u0000other';

export function normalizeQuestionOptions(raw: unknown): { label: string; description: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { label: string; description: string }[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const label = entry.trim();
      if (label) out.push({ label, description: '' });
    } else if (entry && typeof entry === 'object' && typeof (entry as { label?: unknown }).label === 'string') {
      const label = ((entry as { label: string }).label).trim();
      const desc =
        typeof (entry as { description?: unknown }).description === 'string'
          ? (entry as { description: string }).description
          : '';
      if (label) out.push({ label, description: desc });
    }
  }
  return out;
}

/**
 * A question the agent stopped to ask. One question is answered with a single
 * click; several are picked first, then sent together. "Other" takes free text.
 */
function QuestionCard({ item, live, onAnswer }: { item: Ask; live: boolean; onAnswer: OnAnswer }) {
  const { t } = useI18n();
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const qs = item.questions;

  if (item.status !== 'pending' || !live) {
    const answered = item.status === 'answered';
    return (
      <div className={`ask-card done ${answered ? '' : 'expired'}`}>
        <div className="ask-head">
          <Icon name={answered ? 'check' : 'alert'} className="size-3.5" />
          <b>{t(answered ? 'agent.ask.answered' : 'agent.ask.expired')}</b>
        </div>
        <ul className="ask-summary">
          {qs.map((q) => {
            const headerText = typeof q.header === 'string' ? q.header.trim() : '';
            const questionText = typeof q.question === 'string' ? q.question : '';
            return (
              <li key={q.id}>
                <span>{headerText || questionText}</span>
                {answered && <b>{(item.answers?.[q.id] ?? []).map((a) => a.replace(RECOMMENDED, '')).join('、')}</b>}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  const optionsOf = (q: Question) => normalizeQuestionOptions(q.options);
  const value = (q: Question) => {
    const opts = optionsOf(q);
    return picked[q.id] === OTHER || !opts.length ? (typed[q.id] ?? '').trim() : (picked[q.id] ?? '');
  };
  const ready = qs.every((q) => value(q) !== '');
  const send = async (vals: Record<string, string>) => {
    setSending(true);
    setError('');
    try {
      await onAnswer(item.request, Object.fromEntries(qs.map((q) => [q.id, [vals[q.id]]])));
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
      setSending(false);
    }
  };
  const all = () => Object.fromEntries(qs.map((q) => [q.id, value(q)]));
  const choose = (q: Question, label: string) => {
    if (sending) return;
    if (qs.length === 1 && label !== OTHER) void send({ [q.id]: label });
    else setPicked((p) => ({ ...p, [q.id]: label }));
  };

  return (
    <div className="ask-card" role="group" aria-label={t('agent.ask.title')}>
      <div className="ask-head">
        <Icon name="sparkle" className="size-3.5" />
        <b>{t('agent.ask.title')}</b>
      </div>
      {qs.map((q) => {
        const opts = optionsOf(q);
        const free = picked[q.id] === OTHER || !opts.length;
        const headerText = typeof q.header === 'string' ? q.header.trim() : '';
        const questionText = typeof q.question === 'string' ? q.question : '';
        return (
          <div key={q.id} className="ask-q">
            <p>
              {headerText && <span className="ask-chip">{headerText}</span>}
              {questionText}
            </p>
            {!!opts.length && (
              <div className="ask-options" role={qs.length > 1 ? 'radiogroup' : undefined}>
                {opts.map((o) => {
                  const rec = RECOMMENDED.test(o.label);
                  const on = picked[q.id] === o.label;
                  return (
                    <button
                      key={o.label}
                      className={`ask-option ${on ? 'on' : ''}`}
                      role={qs.length > 1 ? 'radio' : undefined}
                      aria-checked={qs.length > 1 ? on : undefined}
                      disabled={sending}
                      onClick={() => choose(q, o.label)}
                    >
                      <span className="ask-option-label">
                        {o.label.replace(RECOMMENDED, '')}
                        {rec && <em>{t('agent.ask.recommended')}</em>}
                      </span>
                      {o.description && <small>{o.description}</small>}
                    </button>
                  );
                })}
                <button
                  className={`ask-option other ${picked[q.id] === OTHER ? 'on' : ''}`}
                  disabled={sending}
                  onClick={() => choose(q, OTHER)}
                >
                  <span className="ask-option-label">{t('agent.ask.other')}</span>
                </button>
              </div>
            )}
            {free && (
              <form
                className="ask-free"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (ready && !sending) void send(all());
                }}
              >
                <input
                  className="field"
                  type={q.isSecret ? 'password' : 'text'}
                  autoFocus
                  placeholder={t('agent.ask.placeholder')}
                  value={typed[q.id] ?? ''}
                  disabled={sending}
                  onChange={(e) => setTyped((m) => ({ ...m, [q.id]: e.target.value }))}
                />
                {qs.length === 1 && (
                  <button className="btn btn-primary h-9 px-4 text-[13px]" disabled={!ready || sending}>
                    {t('agent.ask.submit')}
                  </button>
                )}
              </form>
            )}
          </div>
        );
      })}
      {qs.length > 1 && (
        <div className="ask-actions">
          <button className="btn btn-primary h-9 px-4 text-[13px]" disabled={!ready || sending} onClick={() => void send(all())}>
            {t('agent.ask.submit')}
          </button>
        </div>
      )}
      {error && <p className="ask-error">{error}</p>}
    </div>
  );
}

function SteerBubble({ item }: { item: SteerMsg }) {
  const { t } = useI18n();
  const imgs = item.images ?? [];
  return (
    <div className="user-msg cb-steer-msg">
      <span className="cb-steer-msg-tag">
        {t(item.interrupt ? 'steer.interruptedTag' : 'steer.steeredTag')}
      </span>
      {imgs.length > 0 && (
        <div className="user-images">
          {imgs.map((src, i) => (
            <img key={i} src={src} alt="" />
          ))}
        </div>
      )}
      {item.text && <p>{item.text}</p>}
    </div>
  );
}

function Commands({ items, foldSignal }: { items: Cmd[]; foldSignal?: FoldSignal }) {
  const { t } = useI18n();
  const running = items.some((c) => c.status === 'in_progress');
  const stopped = !running && items.some((c) => c.status === 'stopped');
  const failed = !running && items.some((c) => c.status === 'failed' || (c.status !== 'stopped' && (c.exit_code ?? 0) !== 0));
  const label = running
    ? t('agent.cmdRunning')
    : items.length === 1 && failed
      ? t('agent.cmdFailed')
      : items.length === 1 && stopped
        ? t('wb.cmdStopped')
        : t('agent.cmdsDone', { n: items.length });
  return (
    <Fold icon="terminal" label={label} running={running} failed={failed} foldSignal={foldSignal}>
      {items.map((c) => (
        <div key={c.id} className="cmd">
          <code className="cmd-line">{c.command}</code>
          {c.aggregated_output.trim() && <pre className="cmd-output">{c.aggregated_output.trim()}</pre>}
        </div>
      ))}
    </Fold>
  );
}

function Explores({ items, foldSignal }: { items: ExploreItem[]; foldSignal?: FoldSignal }) {
  const { t } = useI18n();
  const running = items.some((x) => x.status === 'in_progress');
  const failedCount = items.filter((x) => x.status === 'failed').length;
  const okCount = items.length - failedCount;
  const label =
    failedCount === 0
      ? t('wb.explored', { n: items.length })
      : okCount === 0
        ? t('wb.exploredFailed', { n: failedCount })
        : t('wb.exploredPartial', { ok: okCount, failed: failedCount });
  return (
    <Fold icon="search" label={label} running={running} failed={!running && failedCount > 0} foldSignal={foldSignal}>
      <ul className="file-list">
        {items.map((x) => (
          <li key={x.id}>
            <span className="change-kind">{x.status === 'failed' ? `${x.kind}!` : x.kind}</span>
            <code>{x.target || '.'}</code>
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function Files({
  items,
  onInspectFile,
  foldSignal,
}: {
  items: FileChange[];
  onInspectFile?: (path: string) => void;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  const running = items.some((f) => f.status === 'in_progress');
  const changes = items.flatMap((f) => f.changes);
  const paths = new Set(changes.map((c) => c.path));
  return (
    <Fold
      icon="file"
      label={running ? t('agent.filesRunning') : t('agent.filesDone', { n: paths.size })}
      running={running}
      failed={items.some((f) => f.status === 'failed')}
      foldSignal={foldSignal}
    >
      <ul className="file-list">
        {changes.map((c, i) => (
          <li key={i}>
            <span className={`change-kind ${c.kind}`}>{t(`change.${c.kind}` as MessageKey)}</span>
            {onInspectFile ? (
              <button
                type="button"
                className="min-w-0 truncate text-left hover:underline cursor-pointer"
                onClick={() => onInspectFile(c.path)}
              >
                <code>{c.path}</code>
              </button>
            ) : (
              <code>{c.path}</code>
            )}
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function Item({
  item,
  live,
  onAnswer,
  foldSignal,
}: {
  item: AgentItem;
  live: boolean;
  onAnswer: OnAnswer;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  switch (item.type) {
    case 'agent_message':
      return <Markdown text={item.text} />;
    case 'reasoning':
      return <Thinking item={item} live={live} foldSignal={foldSignal} />;
    case 'question':
      return <QuestionCard item={item} live={live} onAnswer={onAnswer} />;
    case 'steer_message':
      return <SteerBubble item={item} />;
    case 'web_search':
      return <Fold icon="search" label={`${t('agent.searched')} · ${item.query}`} foldSignal={foldSignal} />;
    case 'mcp_tool_call':
      return (
        <Fold
          icon="tool"
          label={t('agent.called', { name: item.tool })}
          running={item.status === 'in_progress'}
          failed={item.status === 'failed'}
          foldSignal={foldSignal}
        />
      );
    case 'todo_list':
      return (
        <div className="todo">
          <b>{t('agent.plan')}</b>
          <ul>
            {item.items.map((x, i) => (
              <li key={i} className={x.completed ? 'done' : ''}>
                <span className="todo-box">{x.completed && <Icon name="check" className="size-3" />}</span>
                {x.text}
              </li>
            ))}
          </ul>
        </div>
      );
    case 'error':
      return <p className="text-[13px] text-[var(--danger)]">{item.message}</p>;
    default:
      return null;
  }
}

function BlockView({
  block,
  live,
  onAnswer,
  onInspectFile,
  foldSignal,
}: {
  block: Block;
  live: boolean;
  onAnswer: OnAnswer;
  onInspectFile?: (path: string) => void;
  foldSignal?: FoldSignal;
}) {
  if (block.kind === 'commands') return <Commands items={block.items} foldSignal={foldSignal} />;
  if (block.kind === 'files') return <Files items={block.items} onInspectFile={onInspectFile} foldSignal={foldSignal} />;
  if (block.kind === 'explores') return <Explores items={block.items} foldSignal={foldSignal} />;
  return <Item item={block.item} live={live} onAnswer={onAnswer} foldSignal={foldSignal} />;
}

function Failure({ turn, onSignIn }: { turn: Turn; onSignIn: () => void }) {
  const { t } = useI18n();
  const [details, setDetails] = useState(false);
  const f = turn.failure!;
  return (
    <div className="fail-card">
      <div className="flex items-center gap-2.5">
        <Icon name="alert" className="size-[18px]" />
        <b className="flex-1">{t(`fail.${f.kind}` as MessageKey)}</b>
        {f.kind === 'balance' && (
          <button className="btn btn-quiet h-8 px-3 text-[13px]" onClick={async () => openUrl((await api.relayOrigin()) + '/keys')}>
            {t('menu.console')}
          </button>
        )}
        {f.kind === 'auth' && (
          <button className="btn btn-quiet h-8 px-3 text-[13px]" onClick={onSignIn}>
            {t('fail.signIn')}
          </button>
        )}
        {f.message && (
          <button className="fail-more" onClick={() => setDetails((d) => !d)}>
            {t('agent.details')}
          </button>
        )}
      </div>
      {details && <pre className="cmd-output mt-3">{f.message}</pre>}
    </div>
  );
}

function turnHasFoldables(blocks: Block[], live: boolean): boolean {
  return blocks.some((b) => {
    if (b.kind === 'commands' || b.kind === 'files' || b.kind === 'explores') return true;
    const item = b.item;
    if (item.type === 'reasoning') {
      return Boolean(item.text.trim()) && !(live && item.status === 'in_progress');
    }
    return false;
  });
}

function TurnView({
  turn,
  onSignIn,
  onAnswer,
  onInspectFile,
  onStop,
  foldSignal,
  onToggleFolds,
}: {
  turn: Turn;
  onSignIn: () => void;
  onAnswer: OnAnswer;
  onInspectFile?: (path: string) => void;
  onStop?: () => void;
  foldSignal: FoldSignal;
  onToggleFolds: () => void;
}) {
  const { t } = useI18n();
  // Models sometimes send a whitespace-only message before the real one; it would only leave a gap.
  const shown = turn.items.filter((x) => !(x.type === 'agent_message' && !x.text.trim()));
  const blocks = useMemo(() => toBlocks(shown), [shown]);
  const live = turn.status === 'running';
  const hasFolds = useMemo(() => turnHasFoldables(blocks, live), [blocks, live]);

  return (
    <div className="turn">
      <div className="user-msg">
        {turn.images.length > 0 && (
          <div className="user-images">
            {turn.images.map((src, i) => (
              <img key={i} src={src} alt="" />
            ))}
          </div>
        )}
        {turn.prompt && <p>{turn.prompt}</p>}
      </div>
      {blocks.map((b, i) => (
        <div key={i} className="turn-block">
          <BlockView
            block={b}
            live={live}
            onAnswer={onAnswer}
            onInspectFile={onInspectFile}
            foldSignal={foldSignal}
          />
        </div>
      ))}
      {turn.runtime !== undefined && (
        <p className="shimmer text-[14px] font-semibold">
          {turn.runtime === null ? t('agent.preparing') : t('agent.preparingPct', { pct: turn.runtime })}
        </p>
      )}
      {live && turn.runtime === undefined && (
        <AgentStatusLine
          turn={turn}
          hasFolds={hasFolds}
          foldsExpanded={foldSignal.gen > 0 && foldSignal.open}
          onToggleFolds={onToggleFolds}
          onStop={onStop}
        />
      )}
      {turn.status === 'stopped' && <p className="text-[13px] text-ink-3">{t('agent.stopped')}</p>}
      {turn.status === 'failed' && turn.failure && <Failure turn={turn} onSignIn={onSignIn} />}
    </div>
  );
}

export function Conversation({
  session,
  onSignIn,
  onAnswer,
  onInspectFile,
  onStop,
  isPrimary = true,
}: {
  session: Session;
  onSignIn: () => void;
  onAnswer: OnAnswer;
  onInspectFile?: (path: string) => void;
  onStop?: () => void;
  isPrimary?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = session.turns[session.turns.length - 1];
  const isRunning = last?.status === 'running';
  const [foldSignal, setFoldSignal] = useState<FoldSignal>({
    gen: 0,
    open: false,
    sessionId: session.id,
  });

  const toggleAllFolds = useCallback(() => {
    setFoldSignal((prev) => ({
      gen: prev.gen + 1,
      open: prev.sessionId === session.id ? !prev.open : true,
      sessionId: session.id,
    }));
  }, [session.id]);

  useEffect(() => {
    setFoldSignal((prev) =>
      prev.sessionId === session.id ? prev : { gen: prev.gen, open: false, sessionId: session.id },
    );
  }, [session.id]);

  // Global keyboard shortcuts: Cmd/Ctrl+O toggles all folds; Esc stops running turn when outside composer & IME.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const active = document.activeElement;
      const myPane = scroller.current?.closest('.cb-wb-pane') ?? null;
      const inMyPane = Boolean(active && myPane?.contains(active));
      const inAnyPane = Boolean(active?.closest?.('.cb-wb-pane'));
      if (!inMyPane && !(isPrimary && !inAnyPane)) return;

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        toggleAllFolds();
        return;
      }
      if (e.key === 'Escape' && isRunning && onStop) {
        if (document.querySelector('[role="menu"], [role="dialog"]')) return;
        // Composer handles its own Escape when focused inside it (checking both text & attached images).
        if (active?.closest?.('.composer')) return;
        if (
          active instanceof HTMLTextAreaElement ||
          active instanceof HTMLInputElement ||
          (active instanceof HTMLElement && active.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        onStop();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isPrimary, isRunning, onStop, toggleAllFolds]);

  // Follow the output while the reader is at the bottom; leave them be if they scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  });
  useEffect(() => {
    pinned.current = true;
  }, [session.id, session.turns.length]);

  return (
    <div
      ref={scroller}
      className="conversation"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      <div className="conversation-column">
        {session.turns.map((turn, i) => (
          <TurnView
            key={`${session.id}-${i}`}
            turn={turn}
            onSignIn={onSignIn}
            onAnswer={onAnswer}
            onInspectFile={onInspectFile}
            onStop={i === session.turns.length - 1 ? onStop : undefined}
            foldSignal={foldSignal}
            onToggleFolds={toggleAllFolds}
          />
        ))}
        {last && <div className="h-2" />}
      </div>
    </div>
  );
}
