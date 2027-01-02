import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { parseAnsiSegments } from '../ansi';
import { errorText } from '../api';
import {
  extractThinkingSummary,
  toBlocks,
  type AgentItem,
  type Block,
  type Question,
  type Session,
  type Turn,
} from '../agent';
import { useI18n, type MessageKey } from '../i18n';
import { findTranscriptMatches } from '../transcriptSearch';
import { openWebConsole } from '../webConsole';
import { AgentStatusLine, formatElapsed } from './AgentStatusLine';
import { Icon, type IconName } from './Icon';
import { Markdown } from './Markdown';

interface FoldSignal {
  gen: number;
  open: boolean;
  sessionId: string;
}

const AnsiOutput = memo(function AnsiOutput({ text }: { text: string }) {
  const segments = useMemo(() => parseAnsiSegments(text), [text]);
  return (
    <>
      {segments.map((seg, i) => {
        const cls: string[] = [];
        if (seg.fg) cls.push(seg.fg);
        if (seg.bg) cls.push(seg.bg);
        if (seg.bold) cls.push('ansi-bold');
        if (seg.dim) cls.push('ansi-dim');
        if (seg.italic) cls.push('ansi-italic');
        if (seg.underline) cls.push('ansi-underline');
        if (cls.length === 0) return <span key={i}>{seg.text}</span>;
        return (
          <span key={i} className={cls.join(' ')}>
            {seg.text}
          </span>
        );
      })}
    </>
  );
});

/** Collapsible row: a quiet one-line summary that opens to the details. */
function Fold({
  icon,
  label,
  meta,
  running,
  failed,
  foldSignal,
  preview,
  children,
}: {
  icon: IconName;
  label: string;
  meta?: ReactNode;
  running?: boolean;
  failed?: boolean;
  foldSignal?: FoldSignal;
  preview?: ReactNode;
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
      <button type="button" className="fold-head" disabled={!children} onClick={() => setOpen((o) => !o)}>
        <Icon name={icon} className="size-[15px]" />
        <b className={running ? 'shimmer' : ''}>{label}</b>
        {meta}
        {children && <Icon name="chevronDown" className="fold-chevron size-3.5" />}
      </button>
      {!open && preview}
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
 * Reasoning card:
 * - While streaming: shows a live Porcelain card with elapsed timer, compact
 *   auto-scrolling preview, and one-click toggle to expand full view live.
 * - Once completed: auto-collapses to "Thought for Ns · <summary>" (default
 *   collapsed per user preference), expandable on click or Cmd/Ctrl+O.
 */
const Thinking = memo(function Thinking({
  item,
  live,
  foldSignal,
}: {
  item: Reasoning;
  live: boolean;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  const streaming = live && item.status === 'in_progress';
  const [liveExpanded, setLiveExpanded] = useState(false);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [liveElapsed, setLiveElapsed] = useState(0);
  const startedAtRef = useRef<number | null>(null);
  const liveBodyRef = useRef<HTMLDivElement>(null);
  const livePinnedRef = useRef(true);
  const [liveScrolled, setLiveScrolled] = useState(false);
  const lastAppliedKey = useRef('');

  useEffect(() => {
    if (!streaming) {
      startedAtRef.current = null;
      return;
    }
    if (startedAtRef.current === null) {
      startedAtRef.current = Date.now();
      setLiveElapsed(0);
    }
    const timer = window.setInterval(() => {
      if (startedAtRef.current !== null) {
        setLiveElapsed(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)));
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streaming]);

  // Auto-follow the compact live thinking viewport unless the reader scrolled up.
  useEffect(() => {
    if (!streaming || liveExpanded) return;
    const el = liveBodyRef.current;
    if (!el) return;
    if (livePinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    setLiveScrolled(el.scrollTop > 4);
  }, [item.text, streaming, liveExpanded]);

  // Respect global Cmd/Ctrl+O expand/collapse signal once reasoning finishes.
  useEffect(() => {
    if (!foldSignal || foldSignal.gen <= 0 || streaming) return;
    const key = `${foldSignal.sessionId}:${foldSignal.gen}`;
    if (key !== lastAppliedKey.current) {
      lastAppliedKey.current = key;
      setOpen(foldSignal.open);
    }
  }, [foldSignal, streaming]);

  const summary = useMemo(() => extractThinkingSummary(item.text), [item.text]);

  if (!item.text.trim()) return null;

  if (streaming) {
    const liveTitle =
      liveElapsed >= 1
        ? t('thinking.liveTitleFor', { s: formatElapsed(liveElapsed) })
        : t('thinking.liveTitle');
    return (
      <div className={`cb-think-card is-live ${liveExpanded ? 'is-expanded' : ''}`}>
        <button
          type="button"
          className="cb-think-head"
          aria-expanded={liveExpanded}
          onClick={() => setLiveExpanded((v) => !v)}
        >
          <span className="cb-think-spark" aria-hidden>
            <Icon name="sparkle" className="size-3.5" />
          </span>
          <b className="shimmer">{liveTitle}</b>
          <span className="cb-think-toggle ml-auto">
            <span>{t(liveExpanded ? 'thinking.collapse' : 'thinking.expand')}</span>
            <Icon name="chevronDown" className={`fold-chevron size-3.5 ${liveExpanded ? 'rotate-180' : ''}`} />
          </span>
        </button>
        <div
          ref={liveBodyRef}
          className={`cb-think-body ${liveExpanded ? 'is-expanded' : 'is-compact'} ${!liveExpanded && liveScrolled ? 'is-faded-top' : ''}`}
          onScroll={(e) => {
            const el = e.currentTarget;
            livePinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            setLiveScrolled(el.scrollTop > 4);
          }}
        >
          <Markdown text={item.text} streaming />
        </div>
      </div>
    );
  }

  const secs = item.duration_ms ? Math.max(1, Math.round(item.duration_ms / 1000)) : 0;
  const doneLabel = secs ? t('agent.thoughtFor', { s: secs }) : t('agent.thought');

  return (
    <div className={`cb-think-card is-done ${open ? 'is-open' : ''}`}>
      <div className="cb-think-head-row">
        <button
          type="button"
          className="cb-think-head"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="sparkle" className="size-3.5 shrink-0 text-ink-3" />
          <b className="shrink-0">{doneLabel}</b>
          {!open && summary && (
            <>
              <span className="cb-think-dot" aria-hidden>
                ·
              </span>
              <span className="cb-think-summary">{summary}</span>
            </>
          )}
          <Icon name="chevronDown" className={`fold-chevron ml-auto size-3.5 shrink-0 ${open ? 'rotate-180' : ''}`} />
        </button>
        {open && (
          <button
            type="button"
            className="cb-think-copy"
            title={t('thinking.copy')}
            aria-label={t('thinking.copy')}
            onClick={async () => {
              await navigator.clipboard.writeText(item.text).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
          </button>
        )}
      </div>
      {open && (
        <div className="cb-think-body is-done-body">
          <Markdown text={item.text} />
        </div>
      )}
    </div>
  );
});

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
 * Splits a question string into prose + optional fenced code block(s) so
 * terminal command approval cards render cleanly with a readable monospace block.
 */
function parseQuestionBody(raw: string): { kind: 'text' | 'code'; text: string }[] {
  const parts: { kind: 'text' | 'code'; text: string }[] = [];
  const fenceRe = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(raw)) !== null) {
    if (m.index > last) {
      const before = raw.slice(last, m.index).trim();
      if (before) parts.push({ kind: 'text', text: before });
    }
    const code = m[1].replace(/\n$/, '');
    if (code) parts.push({ kind: 'code', text: code });
    last = m.index + m[0].length;
  }
  if (last < raw.length) {
    const tail = raw.slice(last).trim();
    if (tail) parts.push({ kind: 'text', text: tail });
  }
  return parts.length > 0 ? parts : [{ kind: 'text', text: raw }];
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
        const bodyParts = parseQuestionBody(questionText);
        return (
          <div key={q.id} className="ask-q">
            {bodyParts.map((part, pi) =>
              part.kind === 'code' ? (
                <pre key={pi} className="ask-code">
                  <code>{part.text}</code>
                </pre>
              ) : (
                <p key={pi}>
                  {pi === 0 && headerText && <span className="ask-chip">{headerText}</span>}
                  {part.text}
                </p>
              ),
            )}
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

const SteerBubble = memo(function SteerBubble({ item }: { item: SteerMsg }) {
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
});

const AgentMessage = memo(function AgentMessage({
  text,
  streaming,
  onInspectFile,
}: {
  text: string;
  streaming: boolean;
  onInspectFile?: (path: string) => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  return (
    <div className="cb-agent-msg">
      <Markdown text={text} streaming={streaming} onInspectFile={onInspectFile} />
      {!streaming && text.trim() && (
        <div className="cb-msg-actions">
          <button
            type="button"
            className={`cb-msg-action ${copied ? 'is-copied' : ''}`}
            aria-label={t('stream.copyMessage')}
            title={t('stream.copyMessage')}
            onClick={async () => {
              await navigator.clipboard.writeText(text).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
            <span>{t(copied ? 'stream.copied' : 'stream.copyMessage')}</span>
          </button>
        </div>
      )}
    </div>
  );
});

function tailLines(text: string, maxLines = 8): string {
  const trimmed = text.replace(/\s+$/, '');
  if (!trimmed) return '';
  const lines = trimmed.split('\n');
  return lines.length <= maxLines ? trimmed : lines.slice(-maxLines).join('\n');
}

const Commands = memo(function Commands({ items, foldSignal }: { items: Cmd[]; foldSignal?: FoldSignal }) {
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

  const activeCmd = running ? [...items].reverse().find((c) => c.status === 'in_progress') : undefined;
  const liveTail = activeCmd ? tailLines(activeCmd.aggregated_output, 8) : '';

  const preview = activeCmd ? (
    <div className="cb-cmd-live-preview">
      <code className="cmd-line">$ {activeCmd.command}</code>
      {liveTail && (
        <pre className="cmd-output cb-cmd-tail">
          <AnsiOutput text={liveTail} />
        </pre>
      )}
    </div>
  ) : undefined;

  return (
    <Fold icon="terminal" label={label} running={running} failed={failed} foldSignal={foldSignal} preview={preview}>
      {items.map((c) => (
        <div key={c.id} className="cmd">
          <div className="cb-cmd-row-head">
            <code className="cmd-line flex-1">$ {c.command}</code>
            {c.status !== 'in_progress' && c.exit_code !== null && (
              <span className={`cb-cmd-exit ${c.exit_code === 0 ? 'is-ok' : 'is-fail'}`}>
                {c.exit_code === 0 ? t('cmd.exitOk') : t('cmd.exitFail', { code: c.exit_code })}
              </span>
            )}
          </div>
          {c.aggregated_output.trim() && (
            <pre className="cmd-output">
              <AnsiOutput text={c.aggregated_output.trim()} />
            </pre>
          )}
        </div>
      ))}
    </Fold>
  );
});

const Explores = memo(function Explores({ items, foldSignal }: { items: ExploreItem[]; foldSignal?: FoldSignal }) {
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
});

const InlineUnifiedDiff = memo(function InlineUnifiedDiff({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.split('\n'), [diff]);
  return (
    <div className="cb-inline-diff">
      {lines.map((line, i) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++');
        const isDel = line.startsWith('-') && !line.startsWith('---');
        const isHunk = line.startsWith('@@');
        return (
          <div
            key={i}
            className={`cb-inline-diff-line ${isAdd ? 'is-add' : isDel ? 'is-del' : isHunk ? 'is-hunk' : ''}`}
          >
            {line || ' '}
          </div>
        );
      })}
    </div>
  );
});

const Files = memo(function Files({
  items,
  onInspectFile,
  foldSignal,
}: {
  items: FileChange[];
  onInspectFile?: (path: string) => void;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  const [openDiffs, setOpenDiffs] = useState<Record<string, boolean>>({});
  const running = items.some((f) => f.status === 'in_progress');
  const changes = useMemo(() => items.flatMap((f) => f.changes), [items]);
  const paths = useMemo(() => new Set(changes.map((c) => c.path)), [changes]);
  const totals = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const c of changes) {
      if (typeof c.additions === 'number') add += c.additions;
      if (typeof c.deletions === 'number') del += c.deletions;
    }
    return { add, del };
  }, [changes]);

  const meta =
    totals.add > 0 || totals.del > 0 ? (
      <span className="cb-file-stats">
        {totals.add > 0 && <em className="is-add">+{totals.add}</em>}
        {totals.del > 0 && <em className="is-del">-{totals.del}</em>}
      </span>
    ) : undefined;

  return (
    <Fold
      icon="file"
      label={running ? t('agent.filesRunning') : t('agent.filesDone', { n: paths.size })}
      meta={meta}
      running={running}
      failed={items.some((f) => f.status === 'failed')}
      foldSignal={foldSignal}
    >
      <ul className="file-list">
        {changes.map((c, i) => {
          const rowKey = `${c.path}:${i}`;
          const hasDiff = Boolean(c.diff && c.diff.trim());
          const diffOpen = Boolean(openDiffs[rowKey]);
          return (
            <li key={rowKey} className="cb-file-change-entry">
              <div className="cb-file-change-row">
                <span className={`change-kind ${c.kind}`}>{t(`change.${c.kind}` as MessageKey)}</span>
                {onInspectFile ? (
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left hover:underline cursor-pointer"
                    title={t('file.openInspector')}
                    onClick={() => onInspectFile(c.path)}
                  >
                    <code>{c.path}</code>
                  </button>
                ) : (
                  <code className="min-w-0 flex-1">{c.path}</code>
                )}
                {(typeof c.additions === 'number' || typeof c.deletions === 'number') && (
                  <span className="cb-file-stats">
                    {(c.additions ?? 0) > 0 && <em className="is-add">+{c.additions}</em>}
                    {(c.deletions ?? 0) > 0 && <em className="is-del">-{c.deletions}</em>}
                  </span>
                )}
                {hasDiff && (
                  <button
                    type="button"
                    className={`cb-file-diff-btn ${diffOpen ? 'is-on' : ''}`}
                    onClick={() => setOpenDiffs((m) => ({ ...m, [rowKey]: !m[rowKey] }))}
                  >
                    {t('file.viewDiff')}
                  </button>
                )}
              </div>
              {hasDiff && diffOpen && <InlineUnifiedDiff diff={c.diff!} />}
            </li>
          );
        })}
      </ul>
    </Fold>
  );
});

const Item = memo(function Item({
  item,
  live,
  onAnswer,
  onOpenFile,
  foldSignal,
}: {
  item: AgentItem;
  live: boolean;
  onAnswer: OnAnswer;
  onOpenFile?: (path: string) => void;
  foldSignal?: FoldSignal;
}) {
  const { t } = useI18n();
  switch (item.type) {
    case 'agent_message':
      return (
        <AgentMessage
          text={item.text}
          streaming={live && item.status === 'in_progress'}
          onInspectFile={onOpenFile}
        />
      );
    case 'reasoning':
      return <Thinking item={item} live={live} foldSignal={foldSignal} />;
    case 'question':
      return <QuestionCard item={item} live={live} onAnswer={onAnswer} />;
    case 'steer_message':
      return <SteerBubble item={item} />;
    case 'web_search': {
      const results = item.results ?? [];
      if (results.length === 0) {
        return <Fold icon="search" label={`${t('agent.searched')} · ${item.query}`} foldSignal={foldSignal} />;
      }
      return (
        <Fold
          icon="globe"
          label={t('webSearch.results', { query: item.query, n: results.length })}
          foldSignal={foldSignal}
        >
          <ul className="cb-web-results">
            {results.map((r, idx) => (
              <li key={idx} className="cb-web-result-row">
                <button
                  type="button"
                  className="cb-web-result-link"
                  onClick={() => void openUrl(r.url).catch(() => {})}
                >
                  <span>{r.title || r.url}</span>
                  <Icon name="externalLink" className="size-3 shrink-0 opacity-65" />
                </button>
                {r.snippet && <p className="cb-web-result-snippet">{r.snippet}</p>}
              </li>
            ))}
          </ul>
        </Fold>
      );
    }
    case 'subagent': {
      const roleKey =
        item.role === 'review'
          ? 'subagent.review'
          : item.role === 'plan'
            ? 'subagent.plan'
            : 'subagent.explore';
      const roleLabel = t(roleKey as MessageKey);
      const running = item.status === 'in_progress';
      const failed = item.status === 'failed';
      const label = `${roleLabel} · ${item.task}`;
      return (
        <Fold
          icon="cpu"
          label={label}
          running={running}
          failed={failed}
          foldSignal={foldSignal}
        >
          {item.summary && (
            <div className="cb-subagent-body">
              <Markdown text={item.summary} onInspectFile={onOpenFile} />
            </div>
          )}
        </Fold>
      );
    }
    case 'memory_update':
      return (
        <div className="cb-memory-pill">
          <Icon name="brain" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
          <b>{t(item.scope === 'project' ? 'memory.updatedProject' : 'memory.updatedGlobal')}</b>
          {item.summary && <span className="truncate text-ink-3">· {item.summary}</span>}
        </div>
      );
    case 'compaction':
      return (
        <Fold
          icon="compress"
          label={t('compact.cardLabel', { n: item.compacted_turns })}
          foldSignal={foldSignal}
        >
          {item.summary && (
            <div className="cb-subagent-body">
              <Markdown text={item.summary} />
            </div>
          )}
        </Fold>
      );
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
});

const BlockView = memo(
  function BlockView({
    block,
    live,
    onAnswer,
    onInspectFile,
    onOpenFile,
    foldSignal,
  }: {
    block: Block;
    live: boolean;
    onAnswer: OnAnswer;
    onInspectFile?: (path: string) => void;
    onOpenFile?: (path: string) => void;
    foldSignal?: FoldSignal;
  }) {
    if (block.kind === 'commands') return <Commands items={block.items} foldSignal={foldSignal} />;
    if (block.kind === 'files') return <Files items={block.items} onInspectFile={onInspectFile} foldSignal={foldSignal} />;
    if (block.kind === 'explores') return <Explores items={block.items} foldSignal={foldSignal} />;
    return <Item item={block.item} live={live} onAnswer={onAnswer} onOpenFile={onOpenFile} foldSignal={foldSignal} />;
  },
  (prev, next) => {
    if (
      prev.live !== next.live ||
      prev.foldSignal !== next.foldSignal ||
      prev.onAnswer !== next.onAnswer ||
      prev.onInspectFile !== next.onInspectFile ||
      prev.onOpenFile !== next.onOpenFile ||
      prev.block.kind !== next.block.kind
    ) {
      return false;
    }
    if (prev.block.kind === 'single' && next.block.kind === 'single') {
      return prev.block.item === next.block.item;
    }
    if (prev.block.kind !== 'single' && next.block.kind !== 'single') {
      const a = prev.block.items;
      const b = next.block.items;
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    return false;
  },
);

function blockKey(block: Block, fallbackIndex: number): string {
  if (block.kind === 'single') return `s:${block.item.id}`;
  const firstId = block.items[0]?.id;
  return firstId ? `${block.kind[0]}:${firstId}` : `${block.kind}:${fallbackIndex}`;
}

function Failure({
  turn,
  onSignIn,
  onRetry,
}: {
  turn: Turn;
  onSignIn: () => void;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [details, setDetails] = useState(false);
  const f = turn.failure!;
  return (
    <div className="fail-card">
      <div className="flex items-center gap-2.5">
        <Icon name="alert" className="size-[18px]" />
        <b className="flex-1">{t(`fail.${f.kind}` as MessageKey)}</b>
        {f.kind === 'balance' && (
          <button
            className="btn btn-quiet h-8 px-3 text-[13px]"
            onClick={() => void openWebConsole('wallet').catch(() => {})}
          >
            <span>{t('sidebar.topUpWeb')}</span>
            <Icon name="externalLink" className="size-3.5" />
          </button>
        )}
        {f.kind === 'auth' && (
          <button className="btn btn-quiet h-8 px-3 text-[13px]" onClick={onSignIn}>
            {t('fail.signIn')}
          </button>
        )}
        {onRetry && (
          <button type="button" className="btn btn-quiet h-8 px-3 text-[13px]" onClick={onRetry}>
            <Icon name="refresh" className="size-3.5" />
            <span>{t('turn.retry')}</span>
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

const TurnView = memo(function TurnView({
  turn,
  turnIndex,
  sessionBusy,
  searchHighlight,
  onSignIn,
  onAnswer,
  onInspectFile,
  onOpenFile,
  onStop,
  onRetryTurn,
  onForkTurn,
  foldSignal,
  onToggleFolds,
}: {
  turn: Turn;
  turnIndex: number;
  sessionBusy: boolean;
  searchHighlight: 'none' | 'hit' | 'active';
  onSignIn: () => void;
  onAnswer: OnAnswer;
  onInspectFile?: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onStop?: () => void;
  onRetryTurn?: (turnIndex: number, prompt?: string) => void;
  onForkTurn?: (turnIndex: number) => void;
  foldSignal: FoldSignal;
  onToggleFolds: () => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');

  // Models sometimes send a whitespace-only message before the real one; it would only leave a gap.
  const blocks = useMemo(() => {
    const shown = turn.items.filter((x) => !(x.type === 'agent_message' && !x.text.trim()));
    return toBlocks(shown);
  }, [turn.items]);
  const live = turn.status === 'running';
  const hasFolds = useMemo(() => turnHasFoldables(blocks, live), [blocks, live]);
  const canMutate = !sessionBusy && !live;

  useEffect(() => {
    if (!canMutate && editing) setEditing(false);
  }, [canMutate, editing]);

  const startEdit = () => {
    setEditDraft(turn.prompt);
    setEditing(true);
  };

  const commitEdit = () => {
    const next = editDraft.trim();
    if (!next && turn.images.length === 0) return;
    setEditing(false);
    onRetryTurn?.(turnIndex, next);
  };

  return (
    <div
      className={`turn ${searchHighlight === 'active' ? 'is-search-active' : searchHighlight === 'hit' ? 'is-search-hit' : ''}`}
      data-turn-index={turnIndex}
    >
      <div className="cb-user-turn-wrap">
        <div className={`user-msg ${editing ? 'is-editing' : ''}`}>
          {turn.images.length > 0 && (
            <div className="user-images">
              {turn.images.map((src, i) => (
                <img key={i} src={src} alt="" />
              ))}
            </div>
          )}
          {turn.attachments && turn.attachments.length > 0 && (
            <div className="cb-turn-docs">
              {turn.attachments.map((doc, i) => (
                <span key={`${doc.name}-${i}`} className="cb-turn-doc-pill">
                  <Icon name="fileText" className="size-3 shrink-0" />
                  <span className="max-w-[180px] truncate">{doc.name}</span>
                </span>
              ))}
            </div>
          )}
          {editing ? (
            <div className="cb-turn-edit-box">
              <textarea
                className="cb-turn-edit-input"
                rows={Math.min(8, Math.max(2, editDraft.split('\n').length))}
                autoFocus
                value={editDraft}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditing(false);
                  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    commitEdit();
                  }
                }}
              />
              <div className="cb-turn-edit-actions">
                <button
                  type="button"
                  className="btn btn-quiet h-7 px-2.5 text-xs"
                  onClick={() => setEditing(false)}
                >
                  {t('turn.cancelEdit')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary h-7 px-2.5 text-xs"
                  disabled={!editDraft.trim() && turn.images.length === 0}
                  onClick={commitEdit}
                >
                  {t('turn.saveRerun')}
                </button>
              </div>
            </div>
          ) : (
            turn.prompt && <p>{turn.prompt}</p>
          )}
        </div>

        {canMutate && !editing && (onRetryTurn || onForkTurn) && (
          <div className="cb-turn-actions">
            {onRetryTurn && (
              <>
                <button
                  type="button"
                  className="cb-turn-act-btn"
                  title={t('turn.editRerun')}
                  aria-label={t('turn.editRerun')}
                  onClick={startEdit}
                >
                  <Icon name="edit" className="size-3.5" />
                  <span>{t('turn.editRerun')}</span>
                </button>
                <button
                  type="button"
                  className="cb-turn-act-btn"
                  title={t('turn.retry')}
                  aria-label={t('turn.retry')}
                  onClick={() => onRetryTurn(turnIndex)}
                >
                  <Icon name="refresh" className="size-3.5" />
                  <span>{t('turn.retry')}</span>
                </button>
              </>
            )}
            {onForkTurn && !turn.local_only && (
              <button
                type="button"
                className="cb-turn-act-btn"
                title={t('turn.fork')}
                aria-label={t('turn.fork')}
                onClick={() => onForkTurn(turnIndex)}
              >
                <Icon name="fork" className="size-3.5" />
                <span>{t('turn.fork')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {blocks.map((b, i) => (
        <div key={blockKey(b, i)} className="turn-block">
          <BlockView
            block={b}
            live={live}
            onAnswer={onAnswer}
            onInspectFile={onInspectFile}
            onOpenFile={onOpenFile}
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
      {turn.status === 'failed' && turn.failure && (
        <Failure
          turn={turn}
          onSignIn={onSignIn}
          onRetry={canMutate && onRetryTurn ? () => onRetryTurn(turnIndex) : undefined}
        />
      )}
    </div>
  );
});

interface CustomHighlightRegistry {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

let highlightStyleInjected = false;
function ensureHighlightStyle() {
  if (highlightStyleInjected || typeof document === 'undefined') return;
  highlightStyleInjected = true;
  const style = document.createElement('style');
  style.dataset.cbHighlight = '1';
  style.textContent =
    '::highlight(cb-transcript-find-primary),::highlight(cb-transcript-find-split){background-color:rgb(250 204 21 / 0.42);color:inherit}' +
    'html[data-theme="dark"] ::highlight(cb-transcript-find-primary),html[data-theme="dark"] ::highlight(cb-transcript-find-split){background-color:rgb(234 179 8 / 0.36);color:inherit}';
  document.head.appendChild(style);
}

function paintCssHighlights(container: HTMLElement | null, key: string, rawQuery: string): () => void {
  const registry = (globalThis as { CSS?: { highlights?: CustomHighlightRegistry } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || typeof HighlightCtor !== 'function') return () => {};
  ensureHighlightStyle();
  const query = rawQuery.trim().toLowerCase();
  if (!container || !query) {
    registry.delete(key);
    return () => registry.delete(key);
  }
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode()) && ranges.length < 300) {
    const val = node.nodeValue;
    if (!val) continue;
    const lower = val.toLowerCase();
    let from = 0;
    while (from < lower.length && ranges.length < 300) {
      const idx = lower.indexOf(query, from);
      if (idx === -1) break;
      try {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + query.length);
        ranges.push(range);
      } catch {
        break;
      }
      from = idx + query.length;
    }
  }
  if (ranges.length > 0) {
    registry.set(key, new HighlightCtor(...ranges));
  } else {
    registry.delete(key);
  }
  return () => registry.delete(key);
}

export function Conversation({
  session,
  sessionBusy = false,
  onSignIn,
  onAnswer,
  onInspectFile,
  onOpenFile,
  onStop,
  onRetryTurn,
  onForkTurn,
  isPrimary = true,
}: {
  session: Session;
  sessionBusy?: boolean;
  onSignIn: () => void;
  onAnswer: OnAnswer;
  onInspectFile?: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onStop?: () => void;
  onRetryTurn?: (turnIndex: number, prompt?: string) => void;
  onForkTurn?: (turnIndex: number) => void;
  isPrimary?: boolean;
}) {
  const { t } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pinned = useRef(true);
  const scrollRaf = useRef<number | null>(null);
  const [showJump, setShowJump] = useState(false);

  // ---- In-Session Cmd/Ctrl+F Search ----
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIdx, setSearchIdx] = useState(0);

  // Stabilize callback references so React.memo(TurnView) skips historical turns during streaming.
  const onSignInRef = useRef(onSignIn);
  onSignInRef.current = onSignIn;
  const onAnswerRef = useRef(onAnswer);
  onAnswerRef.current = onAnswer;
  const onInspectFileRef = useRef(onInspectFile);
  onInspectFileRef.current = onInspectFile;
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;
  const onRetryTurnRef = useRef(onRetryTurn);
  onRetryTurnRef.current = onRetryTurn;
  const onForkTurnRef = useRef(onForkTurn);
  onForkTurnRef.current = onForkTurn;

  const stableSignIn = useCallback(() => onSignInRef.current(), []);
  const stableAnswer = useCallback<OnAnswer>((req, ans) => onAnswerRef.current(req, ans), []);
  const hasInspectFile = Boolean(onInspectFile);
  const stableInspectFile = useCallback((path: string) => onInspectFileRef.current?.(path), []);
  const hasOpenFile = Boolean(onOpenFile);
  const stableOpenFile = useCallback((path: string) => onOpenFileRef.current?.(path), []);
  const hasStop = Boolean(onStop);
  const stableStop = useCallback(() => onStopRef.current?.(), []);
  const hasRetryTurn = Boolean(onRetryTurn);
  const stableRetryTurn = useCallback(
    (turnIndex: number, prompt?: string) => onRetryTurnRef.current?.(turnIndex, prompt),
    [],
  );
  const hasForkTurn = Boolean(onForkTurn);
  const stableForkTurn = useCallback((turnIndex: number) => onForkTurnRef.current?.(turnIndex), []);

  const last = session.turns[session.turns.length - 1];
  const isRunning = last?.status === 'running';
  const effectiveBusy = sessionBusy || isRunning;
  const [foldSignal, setFoldSignal] = useState<FoldSignal>({
    gen: 0,
    open: false,
    sessionId: session.id,
  });

  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? findTranscriptMatches(session, searchQuery) : []),
    [searchOpen, searchQuery, session],
  );
  const clampedSearchIdx = searchMatches.length > 0 ? searchIdx % searchMatches.length : 0;
  const activeMatch = searchMatches[clampedSearchIdx] ?? null;
  const matchedTurnSet = useMemo(() => {
    const set = new Set<number>();
    for (const m of searchMatches) set.add(m.turnIndex);
    return set;
  }, [searchMatches]);

  useEffect(() => {
    setSearchIdx(0);
  }, [searchQuery, session.id]);

  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchIdx(0);
  }, [session.id]);

  useEffect(() => {
    const key = isPrimary ? 'cb-transcript-find-primary' : 'cb-transcript-find-split';
    return paintCssHighlights(columnRef.current, key, searchOpen ? searchQuery : '');
  }, [searchOpen, searchQuery, session.turns, isPrimary]);

  useEffect(() => {
    if (!searchOpen || !activeMatch) return;
    pinned.current = false;
    const el = columnRef.current?.querySelector<HTMLElement>(
      `[data-turn-index="${activeMatch.turnIndex}"]`,
    );
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [searchOpen, activeMatch]);

  const stepSearch = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) return;
      setSearchIdx((cur) => (cur + delta + searchMatches.length) % searchMatches.length);
    },
    [searchMatches.length],
  );

  const scheduleStickToBottom = useCallback(() => {
    if (!pinned.current) return;
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      const el = scroller.current;
      if (el && pinned.current) el.scrollTop = el.scrollHeight;
      return;
    }
    if (scrollRaf.current !== null) return;
    scrollRaf.current = window.requestAnimationFrame(() => {
      scrollRaf.current = null;
      const el = scroller.current;
      if (el && pinned.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, []);

  const jumpToBottom = useCallback(() => {
    pinned.current = true;
    setShowJump(false);
    const el = scroller.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, []);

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

  // Global keyboard shortcuts: Cmd/Ctrl+F searches transcript; Cmd/Ctrl+O toggles folds; Esc closes search or stops running turn.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const active = document.activeElement;
      const myPane = scroller.current?.closest('.cb-wb-pane') ?? null;
      const inMyPane = Boolean(active && myPane?.contains(active));
      const inAnyPane = Boolean(active?.closest?.('.cb-wb-pane'));
      if (!inMyPane && !(isPrimary && !inAnyPane)) return;

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        toggleAllFolds();
        return;
      }
      if (e.key === 'Escape' && isRunning && onStop) {
        if (document.querySelector('[role="menu"], [role="dialog"]')) return;
        if (searchOpen) return;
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
  }, [isPrimary, isRunning, onStop, searchOpen, toggleAllFolds]);

  // Observe column height changes (code blocks, expanded cards, streaming growth) to stay smoothly pinned.
  useEffect(() => {
    const col = columnRef.current;
    if (!col || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (pinned.current) scheduleStickToBottom();
    });
    ro.observe(col);
    return () => {
      ro.disconnect();
      if (scrollRaf.current !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(scrollRaf.current);
        scrollRaf.current = null;
      }
    };
  }, [scheduleStickToBottom]);

  useEffect(() => {
    pinned.current = true;
    setShowJump(false);
    scheduleStickToBottom();
  }, [session.id, session.turns.length, scheduleStickToBottom]);

  // Also follow streaming turn updates when ResizeObserver is absent (e.g. unit tests) or between ticks.
  useEffect(() => {
    if (pinned.current) scheduleStickToBottom();
  }, [last, scheduleStickToBottom]);

  return (
    <div className="conversation-stage">
      {searchOpen && (
        <div className="cb-find-bar" role="search">
          <Icon name="search" className="size-3.5 shrink-0 text-ink-3" />
          <input
            ref={searchInputRef}
            type="text"
            className="cb-find-input"
            value={searchQuery}
            placeholder={t('turn.searchPlaceholder')}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery('');
              } else if (e.key === 'Enter') {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchQuery.trim() && (
            <span className="cb-find-count">
              {searchMatches.length > 0
                ? t('turn.searchCount', { current: clampedSearchIdx + 1, total: searchMatches.length })
                : t('turn.searchNoHit')}
            </span>
          )}
          <button
            type="button"
            className="cb-find-btn"
            disabled={searchMatches.length === 0}
            title={t('turn.searchPrev')}
            aria-label={t('turn.searchPrev')}
            onClick={() => stepSearch(-1)}
          >
            <Icon name="chevronUp" className="size-3.5" />
          </button>
          <button
            type="button"
            className="cb-find-btn"
            disabled={searchMatches.length === 0}
            title={t('turn.searchNext')}
            aria-label={t('turn.searchNext')}
            onClick={() => stepSearch(1)}
          >
            <Icon name="chevronDown" className="size-3.5" />
          </button>
          <button
            type="button"
            className="cb-find-btn"
            title={t('turn.searchClose')}
            aria-label={t('turn.searchClose')}
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      )}

      <div
        ref={scroller}
        className="conversation"
        onScroll={(e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const atBottom = dist < 48;
          pinned.current = atBottom;
          setShowJump(dist > 140);
        }}
      >
        <div ref={columnRef} className="conversation-column">
          {session.turns.map((turn, i) => {
            const searchHighlight: 'none' | 'hit' | 'active' =
              activeMatch?.turnIndex === i ? 'active' : matchedTurnSet.has(i) ? 'hit' : 'none';
            return (
              <TurnView
                key={`${session.id}-${i}`}
                turn={turn}
                turnIndex={i}
                sessionBusy={effectiveBusy}
                searchHighlight={searchHighlight}
                onSignIn={stableSignIn}
                onAnswer={stableAnswer}
                onInspectFile={hasInspectFile ? stableInspectFile : undefined}
                onOpenFile={hasOpenFile ? stableOpenFile : undefined}
                onStop={hasStop && i === session.turns.length - 1 ? stableStop : undefined}
                onRetryTurn={hasRetryTurn ? stableRetryTurn : undefined}
                onForkTurn={hasForkTurn ? stableForkTurn : undefined}
                foldSignal={foldSignal}
                onToggleFolds={toggleAllFolds}
              />
            );
          })}
          {last && <div className="h-2" />}
        </div>
      </div>
      {showJump && (
        <button type="button" className="cb-jump-bottom" onClick={jumpToBottom}>
          <Icon name="arrowDown" className="size-3.5" />
          <span>{t(isRunning ? 'stream.newOutput' : 'stream.jumpBottom')}</span>
        </button>
      )}
    </div>
  );
}
