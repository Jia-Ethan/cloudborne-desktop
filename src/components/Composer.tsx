import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import type { AgentModels, Attachment } from '../agent';
import { api } from '../api';
import { useI18n } from '../i18n';
import { applyMentionChoice, findMentionAtCaret, type MentionMatch } from '../mention';
import { MAX_ATTACHMENTS_PER_TURN } from '../steerQueue';
import type { Agent } from '../useAgent';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';
import { Logo, type LogoId } from './Logo';
import { ModelMenu } from './ModelMenu';

const MAX_BYTES = 8 * 1024 * 1024;
const MOD_KEY = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

const HARNESS_LOGO: Record<string, LogoId> = {
  builtin: 'cloudborne',
  dsh: 'dsh',
  claude: 'claudecode',
  codex: 'codex',
  antigravity: 'antigravity',
  pi: 'pi',
};

function readImage(file: File): Promise<Attachment | null> {
  if (!file.type.startsWith('image/') || file.size > MAX_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve({ name: file.name || 'image.png', data: String(r.result) });
    r.onerror = () => resolve(null);
    r.readAsDataURL(file);
  });
}

/** The draft lives in `agent`, so it survives switching pages and tasks. */
export function Composer({
  agent,
  continuing,
  slot = 'primary',
  sessionId,
  workdir,
  harnessOverride,
  onHarnessChange,
  modelsOverride,
  modelOverride,
  onModelChange,
}: {
  agent: Agent;
  continuing: boolean;
  slot?: 'primary' | 'split';
  sessionId?: string | null;
  workdir?: string | null;
  harnessOverride?: string;
  onHarnessChange?: (h: string) => void;
  modelsOverride?: AgentModels | null;
  modelOverride?: string;
  onModelChange?: (m: string) => void;
}) {
  const { t } = useI18n();
  const targetSessionId = sessionId !== undefined ? sessionId : slot === 'split' ? agent.splitId : agent.currentId;
  const targetSession =
    slot === 'split'
      ? agent.splitSession?.id === targetSessionId
        ? agent.splitSession
        : null
      : agent.current?.id === targetSessionId
        ? agent.current
        : null;
  const targetSummary = targetSessionId ? agent.summaries.find((s) => s.id === targetSessionId) ?? null : null;

  const currentDraft = slot === 'split' ? agent.getDraftFor(targetSessionId) : agent.draft;
  const updateDraft =
    slot === 'split'
      ? (f: (d: typeof currentDraft) => typeof currentDraft) => agent.setDraftFor(targetSessionId, f)
      : agent.setDraft;

  const { text: draft, images, workdir: pinnedDraftWorkdir } = currentDraft;
  const setImages = (f: (cur: Attachment[]) => Attachment[]) => updateDraft((d) => ({ ...d, images: f(d.images) }));
  // Pin new-task drafts to the directory where `@file` mentions were chosen so another pane's Event::session cannot silently retarget them (H01).
  const composerWorkdir = !targetSessionId && pinnedDraftWorkdir !== undefined ? pinnedDraftWorkdir : workdir;
  const [dropping, setDropping] = useState(false);
  const [harnessMenu, setHarnessMenu] = useState(false);
  const [mention, setMention] = useState<MentionMatch | null>(null);
  const [mentionState, setMentionState] = useState<{ key: string | null; files: string[]; loading: boolean }>({
    key: null,
    files: [],
    loading: false,
  });
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionReqRef = useRef(0);
  const harnessTriggerRef = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const running = agent.isRunning(targetSessionId);
  const bindingWorkdir = agent.isBindingWorkdir(targetSessionId);
  const queued = agent.getQueuedSteers(targetSessionId);

  const mentionOpen = Boolean(mention && composerWorkdir);
  const mentionKey = mention && composerWorkdir ? `${composerWorkdir}\0${mention.query}` : null;
  const mentionFresh = mentionKey !== null && mentionState.key === mentionKey && !mentionState.loading;
  const mentionLoading = mentionKey !== null && (mentionState.key !== mentionKey || mentionState.loading);
  const mentionFiles = mentionFresh ? mentionState.files : [];

  useEffect(() => {
    if (!mention || !composerWorkdir || !mentionKey) {
      mentionReqRef.current++;
      setMentionState({ key: null, files: [], loading: false });
      setMentionIndex(0);
      return;
    }
    const reqId = ++mentionReqRef.current;
    // Immediately clear stale candidates so Enter/Tab during debounce cannot pick an outdated file (M5).
    setMentionState({ key: mentionKey, files: [], loading: true });
    setMentionIndex(0);
    const timer = window.setTimeout(() => {
      void api
        .workbenchSearchFiles(composerWorkdir, mention.query, 12)
        .then((files) => {
          if (reqId !== mentionReqRef.current) return;
          setMentionState({ key: mentionKey, files, loading: false });
          setMentionIndex(0);
        })
        .catch(() => {
          if (reqId !== mentionReqRef.current) return;
          setMentionState({ key: mentionKey, files: [], loading: false });
        });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [mention, composerWorkdir, mentionKey]);

  const syncMention = (nextText: string, caret: number | null) => {
    if (!composerWorkdir || caret === null) {
      setMention(null);
      return;
    }
    setMention(findMentionAtCaret(nextText, caret));
  };

  const pickMention = (relPath: string) => {
    if (!mention) return;
    const applied = applyMentionChoice(draft, mention, relPath);
    const lockedDir = !targetSessionId ? (composerWorkdir ?? null) : undefined;
    setMention(null);
    setMentionState({ key: null, files: [], loading: false });
    updateDraft((d) => ({
      ...d,
      text: applied.text,
      ...(lockedDir !== undefined ? { workdir: lockedDir } : {}),
    }));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(applied.caret, applied.caret);
      }
    });
  };

  const slotModels = modelsOverride !== undefined ? modelsOverride : slot === 'split' ? agent.splitModels : agent.models;
  const slotModel = modelOverride !== undefined ? modelOverride : slot === 'split' ? agent.splitModel : agent.model;
  const selectSlotModel = onModelChange ?? (slot === 'split' ? agent.setSplitModel : agent.setModel);

  const activeHarness =
    harnessOverride ??
    targetSession?.harness ??
    targetSummary?.harness ??
    (slot === 'split' ? agent.splitHarness : agent.harness);

  const hasInput = draft.trim() !== '' || images.length > 0;
  const canSend = !running && !bindingWorkdir && !!slotModel && hasInput;
  const canSteer = running && !bindingWorkdir && !!targetSessionId && hasInput;
  const availableHarnesses = agent.harnesses.filter((h) => h.installed || h.builtin || h.id === activeHarness);

  const add = async (files: FileList | File[]) => {
    const read = (await Promise.all([...files].map(readImage))).filter((a): a is Attachment => !!a);
    setImages((cur) => [...cur, ...read].slice(0, MAX_ATTACHMENTS_PER_TURN));
  };

  const submit = () => {
    if (!canSend) return;
    const promptText = draft.trim();
    const promptImages = images;
    const promptWorkdir = pinnedDraftWorkdir;
    const targetWorkdir = composerWorkdir;
    updateDraft(() => ({ text: '', images: [] }));
    void agent
      .send(promptText, promptImages, {
        slot,
        sessionId: targetSessionId,
        harness: activeHarness,
        model: slotModel,
        // Keep new-session execution locked to the exact workdir displayed & used for @mentions (H7, H01).
        ...(!targetSessionId && targetWorkdir !== undefined ? { workdir: targetWorkdir } : {}),
      })
      .then((accepted) => {
        if (!accepted) {
          updateDraft((cur) =>
            cur.text || cur.images.length
              ? cur
              : {
                  text: promptText,
                  images: promptImages,
                  ...(promptWorkdir !== undefined ? { workdir: promptWorkdir } : {}),
                },
          );
        }
      });
  };

  const submitSteer = (interrupt: boolean) => {
    if (!canSteer) return;
    const promptText = draft.trim();
    const promptImages = images;
    updateDraft(() => ({ text: '', images: [] }));
    void agent
      .steer(promptText, promptImages, {
        slot,
        sessionId: targetSessionId,
        interrupt,
      })
      .then((accepted) => {
        if (!accepted) {
          updateDraft((cur) => (cur.text || cur.images.length ? cur : { text: promptText, images: promptImages }));
        }
      });
  };

  const recallSteer = async (steerId?: string) => {
    if (!targetSessionId) return;
    if (await agent.recallIntoDraft(targetSessionId, steerId)) textareaRef.current?.focus();
  };

  const activeHarnessInfo =
    agent.harnesses.find((h) => h.id === activeHarness) ?? {
      id: 'builtin',
      name: t('wb.harnessBuiltin'),
    };

  return (
    <div
      className={`composer ${dropping ? 'dropping' : ''} ${running ? 'is-running' : ''}`}
      onDragOver={(e: DragEvent) => {
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e: DragEvent) => {
        e.preventDefault();
        setDropping(false);
        void add(e.dataTransfer.files);
      }}
    >
      {queued.length > 0 && (
        <div className="cb-steer-queue" role="region" aria-label={t('steer.queuedBadge')}>
          {queued.map((q) => (
            <div key={q.id} className="cb-steer-pill">
              <span className="cb-steer-dot" aria-hidden />
              <span className="cb-steer-badge">{t('steer.queuedBadge')}</span>
              <span className="cb-steer-text">
                {q.prompt || `(${q.images.length} image${q.images.length > 1 ? 's' : ''})`}
              </span>
              <div className="cb-steer-actions">
                <button
                  type="button"
                  className="cb-steer-btn"
                  onClick={() => void recallSteer(q.id)}
                >
                  {t('steer.edit')}
                </button>
                <button
                  type="button"
                  className="cb-steer-btn is-accent"
                  onClick={() => void agent.promoteSteerToInterrupt(targetSessionId, q.id, slot)}
                >
                  {t('steer.now')}
                </button>
                <button
                  type="button"
                  className="cb-steer-close"
                  aria-label={t('steer.cancel')}
                  title={t('steer.cancel')}
                  onClick={() => void agent.cancelSteer(targetSessionId, q.id)}
                >
                  <Icon name="close" className="size-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {images.length > 0 && (
        <div className="composer-images">
          {images.map((a, i) => (
            <div key={i} className="composer-thumb">
              <img src={a.data} alt="" />
              <button
                type="button"
                aria-label={t('agent.remove')}
                onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
              >
                <Icon name="close" className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {mentionOpen && (
        <div className="cb-mention-menu" role="listbox" aria-label={t('wb.mentionLabel')}>
          <div className="menu-label">{t('wb.mentionLabel')}</div>
          {mentionLoading ? (
            <div className="cb-mention-empty">{t('wb.mentionLoading')}</div>
          ) : mentionFiles.length === 0 ? (
            <div className="cb-mention-empty">{t('wb.mentionEmpty')}</div>
          ) : (
            mentionFiles.map((file, idx) => (
              <button
                key={file}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={`menu-item cb-mention-item ${idx === mentionIndex ? 'is-active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(file);
                }}
                onMouseEnter={() => setMentionIndex(idx)}
              >
                <Icon name="file" className="size-3.5 shrink-0 text-ink-3" />
                <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{file}</span>
              </button>
            ))
          )}
        </div>
      )}

      <textarea
        ref={textareaRef}
        value={draft}
        rows={2}
        autoFocus={slot === 'primary'}
        placeholder={
          running
            ? t('steer.placeholderRunning', { mod: MOD_KEY })
            : continuing
              ? t('agent.placeholderContinue')
              : t('wb.placeholder')
        }
        onChange={(e) => {
          const val = e.target.value;
          updateDraft((d) => ({
            ...d,
            text: val,
            ...(val.trim() === '' && d.images.length === 0 ? { workdir: undefined } : {}),
          }));
          syncMention(val, e.target.selectionStart);
        }}
        onClick={(e) => syncMention(draft, e.currentTarget.selectionStart)}
        onKeyUp={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
            syncMention(draft, e.currentTarget.selectionStart);
          }
        }}
        onBlur={() => setMention(null)}
        onPaste={(e: ClipboardEvent) => {
          const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
          if (files.length) {
            e.preventDefault();
            void add(files);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.keyCode === 229) return;
          if (mentionOpen) {
            if (e.key === 'Escape') {
              e.preventDefault();
              setMention(null);
              return;
            }
            if (mentionLoading) {
              if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                return;
              }
            } else if (mentionFiles.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionFiles.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
                return;
              }
              if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                pickMention(mentionFiles[mentionIndex] ?? mentionFiles[0]);
                return;
              }
            }
          }
          if (e.key === 'ArrowUp' && draft === '' && images.length === 0 && queued.length > 0) {
            e.preventDefault();
            void recallSteer();
            return;
          }
          if (e.key === 'Escape' && running && draft.trim() === '' && images.length === 0) {
            e.preventDefault();
            agent.stop(targetSessionId);
            return;
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            setMention(null);
            if (running) submitSteer(true);
            else submit();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            setMention(null);
            if (running) submitSteer(false);
            else submit();
          }
        }}
      />
      <div className="composer-footer">
        <button
          type="button"
          className="icon-button"
          aria-label={t('agent.attach')}
          title={t('agent.attach')}
          onClick={() => fileInput.current?.click()}
        >
          <Icon name="paperclip" className="size-[17px]" />
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void add(e.target.files);
            e.target.value = '';
          }}
        />

        {/* Multi-Agent Harness Picker Pill */}
        <div className="cb-picker-wrap">
          <button
            ref={harnessTriggerRef}
            type="button"
            className="model-trigger"
            aria-haspopup="menu"
            aria-expanded={harnessMenu}
            disabled={running}
            onClick={() => setHarnessMenu((v) => !v)}
          >
            <Logo id={HARNESS_LOGO[activeHarness] ?? 'cloudborne'} className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              {activeHarness === 'builtin' ? t('wb.harnessBuiltin') : activeHarnessInfo.name}
            </span>
            {availableHarnesses.length > 1 && <Icon name="chevronDown" className="size-3 shrink-0" />}
          </button>
          <FloatingMenu
            open={harnessMenu && availableHarnesses.length > 1}
            anchorRef={harnessTriggerRef}
            onClose={() => setHarnessMenu(false)}
            preferredPlacement="top-start"
            topSafe={56}
            maxHeight={320}
            defaultWidth={216}
            className="model-menu"
            ariaLabel={t('wb.harnessLabel')}
          >
            <div className="menu-label">{t('wb.harnessLabel')}</div>
            {availableHarnesses
              .filter((h) => h.installed || h.builtin)
              .map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    if (onHarnessChange) onHarnessChange(h.id);
                    else agent.setSessionHarness(targetSessionId, slot, h.id);
                    setHarnessMenu(false);
                  }}
                >
                  <Logo id={HARNESS_LOGO[h.id] ?? 'cloudborne'} className="size-3.5 shrink-0" />
                  <span className="flex-1 truncate">
                    {h.id === 'builtin' ? t('wb.harnessBuiltin') : h.name}
                  </span>
                  {h.id === activeHarness && <Icon name="check" className="size-3.5 shrink-0" />}
                </button>
              ))}
          </FloatingMenu>
        </div>

        <ModelMenu
          agent={agent}
          modelsOverride={slotModels}
          modelOverride={slotModel}
          onModelChange={selectSlotModel}
        />

        {(activeHarness === 'builtin' || activeHarness === 'codex') && (
          <button
            type="button"
            className={`cb-clarify-trigger ${agent.clarify ? 'is-on' : ''}`}
            aria-pressed={agent.clarify}
            title={t(agent.clarify ? 'wb.clarifyOnTitle' : 'wb.clarifyOffTitle')}
            onClick={() => agent.setClarify(!agent.clarify)}
          >
            <Icon name="comment" className="size-3.5 shrink-0" />
            <span className="cb-clarify-label">{t(agent.clarify ? 'wb.clarifyOn' : 'wb.clarifyOff')}</span>
          </button>
        )}

        {running ? (
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {canSteer && (
              <button
                type="button"
                className="cb-stop-secondary"
                aria-label={t('agent.stop')}
                title={t('agent.stop')}
                onClick={() => agent.stop(targetSessionId)}
              >
                <span className="stop-square" />
              </button>
            )}
            {canSteer ? (
              <button
                type="button"
                className="send-button cb-send-steer"
                aria-label={t('steer.queueSend')}
                title={t('steer.queueSend')}
                onClick={() => submitSteer(false)}
              >
                <Icon name="arrowUp" className="size-4" />
              </button>
            ) : (
              <button
                type="button"
                className="send-button"
                aria-label={t('agent.stop')}
                title={t('agent.stop')}
                onClick={() => agent.stop(targetSessionId)}
              >
                <span className="stop-square" />
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            className="send-button"
            aria-label={t('agent.send')}
            title={t('agent.send')}
            disabled={!canSend}
            onClick={submit}
          >
            <Icon name="arrowUp" className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}
