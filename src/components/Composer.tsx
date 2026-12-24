import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import type { AgentModels, Attachment } from '../agent';
import { useI18n } from '../i18n';
import type { Agent } from '../useAgent';
import { Icon } from './Icon';
import { Logo, type LogoId } from './Logo';
import { ModelMenu } from './ModelMenu';

const MAX_IMAGES = 4;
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

  const { text: draft, images } = currentDraft;
  const setImages = (f: (cur: Attachment[]) => Attachment[]) => updateDraft((d) => ({ ...d, images: f(d.images) }));
  const [dropping, setDropping] = useState(false);
  const [harnessMenu, setHarnessMenu] = useState(false);
  const harnessWrap = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const running = agent.isRunning(targetSessionId);
  const queued = agent.getQueuedSteers(targetSessionId);

  useEffect(() => {
    if (!harnessMenu) return;
    const onDown = (e: PointerEvent) => {
      if (!harnessWrap.current?.contains(e.target as Node)) setHarnessMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setHarnessMenu(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [harnessMenu]);

  const slotModels = modelsOverride !== undefined ? modelsOverride : slot === 'split' ? agent.splitModels : agent.models;
  const slotModel = modelOverride !== undefined ? modelOverride : slot === 'split' ? agent.splitModel : agent.model;
  const selectSlotModel = onModelChange ?? (slot === 'split' ? agent.setSplitModel : agent.setModel);

  const activeHarness =
    harnessOverride ??
    targetSession?.harness ??
    targetSummary?.harness ??
    (slot === 'split' ? agent.splitHarness : agent.harness);

  const hasInput = draft.trim() !== '' || images.length > 0;
  const canSend = !running && !!slotModel && hasInput;
  const canSteer = running && !!targetSessionId && hasInput;
  const availableHarnesses = agent.harnesses.filter((h) => h.installed || h.builtin || h.id === activeHarness);

  const add = async (files: FileList | File[]) => {
    const read = (await Promise.all([...files].map(readImage))).filter((a): a is Attachment => !!a);
    setImages((cur) => [...cur, ...read].slice(0, MAX_IMAGES));
  };

  const submit = () => {
    if (!canSend) return;
    const promptText = draft.trim();
    const promptImages = images;
    updateDraft(() => ({ text: '', images: [] }));
    void agent
      .send(promptText, promptImages, {
        slot,
        sessionId: targetSessionId,
        harness: activeHarness,
        model: slotModel,
      })
      .then((accepted) => {
        if (!accepted) {
          updateDraft((cur) => (cur.text || cur.images.length ? cur : { text: promptText, images: promptImages }));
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
    const maxImages = Math.max(0, MAX_IMAGES - images.length);
    const item = steerId
      ? await agent.cancelSteer(targetSessionId, steerId, { maxImages })
      : await agent.recallLastSteer(targetSessionId, { maxImages });
    if (!item || item === 'capacity_exceeded') return;
    updateDraft((cur) => {
      if (cur.images.length + item.images.length > MAX_IMAGES) return cur;
      return {
        text: cur.text.trim() ? `${item.prompt}\n${cur.text}` : item.prompt,
        images: [...item.images, ...cur.images],
      };
    });
    textareaRef.current?.focus();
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
        onChange={(e) => updateDraft((d) => ({ ...d, text: e.target.value }))}
        onPaste={(e: ClipboardEvent) => {
          const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
          if (files.length) {
            e.preventDefault();
            void add(files);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.keyCode === 229) return;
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
            if (running) submitSteer(true);
            else submit();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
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
        <div ref={harnessWrap} className="cb-picker-wrap">
          <button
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
          {harnessMenu && availableHarnesses.length > 1 && (
            <div className="menu model-menu" role="menu">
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
            </div>
          )}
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
