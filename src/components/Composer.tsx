import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import {
  PERMISSION_MODES,
  type AgentModels,
  type Attachment,
  type PermissionMode,
  type TextAttachment,
} from '../agent';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { applyMentionChoice, findMentionAtCaret, type MentionMatch } from '../mention';
import {
  buildSlashOptions,
  expandSlashPrompt,
  findSlashAtCaret,
  type SlashCommandOption,
  type SlashMatch,
} from '../slashCommands';
import { MAX_ATTACHMENTS_PER_TURN, MAX_TEXT_ATTACHMENTS_PER_TURN } from '../steerQueue';
import type { Agent } from '../useAgent';
import { CloudborneCodeGlyph } from './CloudborneCodeHero';
import { FloatingMenu } from './FloatingMenu';
import { Icon, type IconName } from './Icon';
import { Logo, type LogoId } from './Logo';
import { ModelMenu } from './ModelMenu';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 128 * 1024;
const MOD_KEY = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'mdx', 'markdown', 'json', 'jsonc', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'csv', 'tsv', 'xml', 'svg', 'html', 'htm', 'css', 'scss', 'less', 'sql', 'graphql', 'proto', 'log',
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'swift', 'rb',
  'php', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'sh', 'zsh', 'bash', 'ps1', 'bat', 'vue', 'svelte',
  'dockerfile', 'makefile', 'gitignore', 'env', 'example',
]);

const FILE_ACCEPT =
  'image/*,.txt,.md,.mdx,.json,.jsonl,.yaml,.yml,.toml,.csv,.tsv,.xml,.log,.ts,.tsx,.js,.jsx,.py,.rs,.go,.java,.kt,.swift,.rb,.c,.cpp,.h,.css,.html,.sql,.sh,.zsh,.vue,.svelte';

const HARNESS_LOGO: Record<string, LogoId> = {
  builtin: 'cloudborne',
  dsh: 'dsh',
  claude: 'claudecode',
  codex: 'codex',
  antigravity: 'antigravity',
  pi: 'pi',
};

const PERMISSION_META: Record<
  PermissionMode,
  { icon: IconName; labelKey: MessageKey; shortKey: MessageKey; descKey: MessageKey }
> = {
  ask: {
    icon: 'lock',
    labelKey: 'perm.ask',
    shortKey: 'perm.askShort',
    descKey: 'perm.askDesc',
  },
  workspace: {
    icon: 'shieldCheck',
    labelKey: 'perm.workspace',
    shortKey: 'perm.workspaceShort',
    descKey: 'perm.workspaceDesc',
  },
  full: {
    icon: 'shieldAlert',
    labelKey: 'perm.full',
    shortKey: 'perm.fullShort',
    descKey: 'perm.fullDesc',
  },
};

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    file.type === 'application/javascript' ||
    file.type === 'application/typescript' ||
    file.type === 'application/x-yaml'
  ) {
    return true;
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (TEXT_EXTENSIONS.has(ext)) return true;
  const lower = file.name.toLowerCase();
  return lower === 'dockerfile' || lower === 'makefile' || lower === 'readme' || lower === 'license';
}

function readImage(file: File): Promise<Attachment | null> {
  if (!file.type.startsWith('image/') || file.size > MAX_IMAGE_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve({ name: file.name || 'image.png', data: String(r.result) });
    r.onerror = () => resolve(null);
    r.readAsDataURL(file);
  });
}

async function readTextAttachment(file: File): Promise<TextAttachment | 'too_large' | 'binary' | null> {
  if (!isLikelyTextFile(file)) return 'binary';
  if (file.size > MAX_TEXT_BYTES) return 'too_large';
  try {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const probeLen = Math.min(bytes.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (bytes[i] === 0) return 'binary';
    }
    const content = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return {
      name: file.name || 'attachment.txt',
      content,
      mime: file.type || undefined,
    };
  } catch {
    return null;
  }
}

function formatShortBytes(str: string): string {
  const bytes = new TextEncoder().encode(str).length;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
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
  onOpenMemory,
  onCompact,
  onNewTask,
  onToast,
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
  onOpenMemory?: () => void;
  onCompact?: () => void;
  onNewTask?: () => void;
  onToast?: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');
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
  const textFiles = currentDraft.files ?? [];
  const setImages = (f: (cur: Attachment[]) => Attachment[]) => updateDraft((d) => ({ ...d, images: f(d.images) }));
  const setTextFiles = (f: (cur: TextAttachment[]) => TextAttachment[]) =>
    updateDraft((d) => ({ ...d, files: f(d.files ?? []) }));

  // Pin new-task drafts to the directory where `@file` mentions were chosen so another pane's Event::session cannot silently retarget them (H01).
  const composerWorkdir = !targetSessionId && pinnedDraftWorkdir !== undefined ? pinnedDraftWorkdir : workdir;
  const [dropping, setDropping] = useState(false);
  const [harnessMenu, setHarnessMenu] = useState(false);
  const [permMenu, setPermMenu] = useState(false);
  const [mention, setMention] = useState<MentionMatch | null>(null);
  const [mentionState, setMentionState] = useState<{ key: string | null; files: string[]; loading: boolean }>({
    key: null,
    files: [],
    loading: false,
  });
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slash, setSlash] = useState<SlashMatch | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const mentionReqRef = useRef(0);
  const harnessTriggerRef = useRef<HTMLButtonElement>(null);
  const permTriggerRef = useRef<HTMLButtonElement>(null);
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

  const slashOpen = Boolean(slash && !mentionOpen);
  const slashOptions = useMemo(
    () =>
      slash
        ? buildSlashOptions(agent.skills, slash.query, {
            hasSession: Boolean(targetSessionId && targetSession && targetSession.turns.length > 0),
          })
        : [],
    [slash, agent.skills, targetSessionId, targetSession],
  );

  useEffect(() => {
    setSlashIndex(0);
  }, [slash?.query]);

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

  const syncPopovers = (nextText: string, caret: number | null) => {
    if (caret === null) {
      setMention(null);
      setSlash(null);
      return;
    }
    const foundMention = composerWorkdir ? findMentionAtCaret(nextText, caret) : null;
    setMention(foundMention);
    setSlash(foundMention ? null : findSlashAtCaret(nextText, caret));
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

  const pickSlash = (opt: SlashCommandOption) => {
    setSlash(null);
    if (opt.action === 'memory') {
      updateDraft((d) => ({ ...d, text: '' }));
      onOpenMemory?.();
      return;
    }
    if (opt.action === 'compact') {
      updateDraft((d) => ({ ...d, text: '' }));
      onCompact?.();
      return;
    }
    if (opt.action === 'clear') {
      updateDraft((d) => ({ ...d, text: '', images: [], files: [] }));
      onNewTask?.();
      return;
    }
    if (!slash) return;
    const prefix = `${opt.command} `;
    const nextText = draft.slice(0, slash.start) + prefix + draft.slice(slash.end);
    const nextCaret = slash.start + prefix.length;
    updateDraft((d) => ({ ...d, text: nextText }));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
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

  const hasInput = draft.trim() !== '' || images.length > 0 || textFiles.length > 0;
  const canSend = !running && !bindingWorkdir && !!slotModel && hasInput;
  const canSteer = running && !bindingWorkdir && !!targetSessionId && hasInput;
  const availableHarnesses = agent.harnesses.filter((h) => h.installed || h.builtin || h.id === activeHarness);

  const addFiles = async (fileList: FileList | File[]) => {
    const incoming = [...fileList];
    const nextImgs: Attachment[] = [];
    const nextDocs: TextAttachment[] = [];
    for (const file of incoming) {
      if (file.type.startsWith('image/')) {
        if (file.size > MAX_IMAGE_BYTES) {
          onToast?.(t('attach.tooLarge', { name: file.name }));
          continue;
        }
        const img = await readImage(file);
        if (img) nextImgs.push(img);
      } else {
        const res = await readTextAttachment(file);
        if (res === 'too_large') {
          onToast?.(t('attach.tooLarge', { name: file.name }));
        } else if (res === 'binary') {
          onToast?.(t('attach.unsupported', { name: file.name }));
        } else if (res) {
          nextDocs.push(res);
        }
      }
    }
    if (nextImgs.length > 0) {
      setImages((cur) => [...cur, ...nextImgs].slice(0, MAX_ATTACHMENTS_PER_TURN));
    }
    if (nextDocs.length > 0) {
      setTextFiles((cur) => {
        const deduped = [...cur];
        for (const doc of nextDocs) {
          const idx = deduped.findIndex((x) => x.name === doc.name);
          if (idx >= 0) deduped[idx] = doc;
          else deduped.push(doc);
        }
        return deduped.slice(0, MAX_TEXT_ATTACHMENTS_PER_TURN);
      });
    }
  };

  const handleActionSlashOnSubmit = (raw: string): boolean => {
    const cmd = raw.trim().toLowerCase();
    if (cmd === '/memory' && onOpenMemory) {
      updateDraft(() => ({ text: '', images: [], files: [] }));
      onOpenMemory();
      return true;
    }
    if (cmd === '/compact' && onCompact) {
      updateDraft(() => ({ text: '', images: [], files: [] }));
      onCompact();
      return true;
    }
    if (cmd === '/clear' && onNewTask) {
      updateDraft(() => ({ text: '', images: [], files: [] }));
      onNewTask();
      return true;
    }
    return false;
  };

  const submit = () => {
    if (!canSend) return;
    const rawPrompt = draft.trim();
    if (images.length === 0 && textFiles.length === 0 && handleActionSlashOnSubmit(rawPrompt)) {
      return;
    }
    const { prompt: promptText } = expandSlashPrompt(rawPrompt, agent.skills, lang);
    const promptImages = images;
    const promptFiles = textFiles;
    const promptWorkdir = pinnedDraftWorkdir;
    const targetWorkdir = composerWorkdir;
    updateDraft(() => ({ text: '', images: [], files: [] }));
    void agent
      .send(promptText, promptImages, {
        slot,
        sessionId: targetSessionId,
        harness: activeHarness,
        model: slotModel,
        attachments: promptFiles,
        // Keep new-session execution locked to the exact workdir displayed & used for @mentions (H7, H01).
        ...(!targetSessionId && targetWorkdir !== undefined ? { workdir: targetWorkdir } : {}),
      })
      .then((accepted) => {
        if (!accepted) {
          updateDraft((cur) =>
            cur.text || cur.images.length || (cur.files?.length ?? 0)
              ? cur
              : {
                  text: rawPrompt,
                  images: promptImages,
                  files: promptFiles,
                  ...(promptWorkdir !== undefined ? { workdir: promptWorkdir } : {}),
                },
          );
        }
      });
  };

  const submitSteer = (interrupt: boolean) => {
    if (!canSteer) return;
    const rawPrompt = draft.trim();
    const { prompt: promptText } = expandSlashPrompt(rawPrompt, agent.skills, lang);
    const promptImages = images;
    const promptFiles = textFiles;
    updateDraft(() => ({ text: '', images: [], files: [] }));
    void agent
      .steer(promptText, promptImages, {
        slot,
        sessionId: targetSessionId,
        interrupt,
        attachments: promptFiles,
      })
      .then((accepted) => {
        if (!accepted) {
          updateDraft((cur) =>
            cur.text || cur.images.length || (cur.files?.length ?? 0)
              ? cur
              : { text: rawPrompt, images: promptImages, files: promptFiles },
          );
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
  const activePerm = PERMISSION_META[agent.permissionMode];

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
        void addFiles(e.dataTransfer.files);
      }}
    >
      {queued.length > 0 && (
        <div className="cb-steer-queue" role="region" aria-label={t('steer.queuedBadge')}>
          {queued.map((q) => (
            <div key={q.id} className="cb-steer-pill">
              <span className="cb-steer-dot" aria-hidden />
              <span className="cb-steer-badge">{t('steer.queuedBadge')}</span>
              <span className="cb-steer-text">
                {q.prompt ||
                  (q.images.length > 0
                    ? `(${q.images.length} image${q.images.length > 1 ? 's' : ''})`
                    : `(${q.attachments?.length ?? 0} file${(q.attachments?.length ?? 0) > 1 ? 's' : ''})`)}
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

      {(images.length > 0 || textFiles.length > 0) && (
        <div className="composer-images">
          {images.map((a, i) => (
            <div key={`img-${i}`} className="composer-thumb">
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
          {textFiles.map((f, i) => (
            <div key={`doc-${f.name}-${i}`} className="cb-doc-chip" title={f.name}>
              <Icon name="fileText" className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]" />
              <span className="max-w-[140px] truncate font-medium">{f.name}</span>
              <span className="cb-doc-chip-size">{formatShortBytes(f.content)}</span>
              <button
                type="button"
                className="cb-doc-chip-rm"
                aria-label={t('agent.remove')}
                onClick={() => setTextFiles((cur) => cur.filter((_, j) => j !== i))}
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

      {slashOpen && (
        <div className="cb-mention-menu cb-slash-menu" role="listbox" aria-label={t('slash.label')}>
          <div className="menu-label">{t('slash.label')}</div>
          {slashOptions.length === 0 ? (
            <div className="cb-mention-empty">{t('slash.empty')}</div>
          ) : (
            slashOptions.map((opt, idx) => {
              const title = isZh ? opt.titleZh : opt.titleEn;
              const desc = isZh ? opt.descZh : opt.descEn;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  className={`menu-item cb-mention-item cb-slash-item ${idx === slashIndex ? 'is-active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSlash(opt);
                  }}
                  onMouseEnter={() => setSlashIndex(idx)}
                >
                  <Icon
                    name={opt.kind === 'skill' ? 'book' : 'sparkle'}
                    className="size-3.5 shrink-0 text-[var(--accent-ink,var(--accent))]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[12px] font-semibold text-ink">{opt.command}</span>
                      {opt.kind === 'builtin' && <span className="text-[11.5px] text-ink-2">{title}</span>}
                      {opt.skill && (
                        <span className="cb-slash-source">
                          {t(`slash.source.${opt.skill.source}` as MessageKey)}
                        </span>
                      )}
                    </div>
                    {desc && <div className="truncate text-[11px] text-ink-3">{desc}</div>}
                  </div>
                </button>
              );
            })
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
            ...(val.trim() === '' && d.images.length === 0 && (d.files?.length ?? 0) === 0
              ? { workdir: undefined }
              : {}),
          }));
          syncPopovers(val, e.target.selectionStart);
        }}
        onClick={(e) => syncPopovers(draft, e.currentTarget.selectionStart)}
        onKeyUp={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
            syncPopovers(draft, e.currentTarget.selectionStart);
          }
        }}
        onBlur={() => {
          setMention(null);
          setSlash(null);
        }}
        onPaste={(e: ClipboardEvent) => {
          const files = [...e.clipboardData.files];
          if (files.length) {
            e.preventDefault();
            void addFiles(files);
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
          if (slashOpen) {
            if (e.key === 'Escape') {
              e.preventDefault();
              setSlash(null);
              return;
            }
            if (slashOptions.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSlashIndex((i) => (i + 1) % slashOptions.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSlashIndex((i) => (i - 1 + slashOptions.length) % slashOptions.length);
                return;
              }
              if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                pickSlash(slashOptions[slashIndex] ?? slashOptions[0]);
                return;
              }
            }
          }
          if (e.key === 'ArrowUp' && draft === '' && images.length === 0 && textFiles.length === 0 && queued.length > 0) {
            e.preventDefault();
            void recallSteer();
            return;
          }
          if (e.key === 'Escape' && running && draft.trim() === '' && images.length === 0 && textFiles.length === 0) {
            e.preventDefault();
            agent.stop(targetSessionId);
            return;
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            setMention(null);
            setSlash(null);
            if (running) submitSteer(true);
            else submit();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            setMention(null);
            setSlash(null);
            if (running) submitSteer(false);
            else submit();
          }
        }}
      />
      <div className="composer-footer">
        <div className="composer-tools">
          <button
            type="button"
            className="icon-button"
            aria-label={t('attach.btnTitle')}
            title={t('attach.btnTitle')}
            onClick={() => fileInput.current?.click()}
          >
            <Icon name="paperclip" className="size-4" />
          </button>
          <input
            ref={fileInput}
            type="file"
            accept={FILE_ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = '';
            }}
          />

          {/* Multi-Agent Harness Picker Pill */}
          <div className="cb-picker-wrap cb-picker-harness">
            <button
              ref={harnessTriggerRef}
              type="button"
              className={`model-trigger ${activeHarness === 'builtin' ? 'cb-harness-builtin' : ''}`}
              aria-haspopup="menu"
              aria-expanded={harnessMenu}
              title={activeHarness === 'builtin' ? t('wb.harnessBuiltin') : activeHarnessInfo.name}
              disabled={running}
              onClick={() => setHarnessMenu((v) => !v)}
            >
              {activeHarness === 'builtin' ? (
                <CloudborneCodeGlyph running={running} className="size-4" />
              ) : (
                <Logo id={HARNESS_LOGO[activeHarness] ?? 'cloudborne'} className="size-3.5 shrink-0" />
              )}
              <span className="cb-harness-label min-w-0 truncate">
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
                    {h.id === 'builtin' ? (
                      <CloudborneCodeGlyph className="size-4" />
                    ) : (
                      <Logo id={HARNESS_LOGO[h.id] ?? 'cloudborne'} className="size-3.5 shrink-0" />
                    )}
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

          {/* Three-Tier Agent Permission Picker Pill */}
          <div className="cb-picker-wrap cb-picker-perm">
            <button
              ref={permTriggerRef}
              type="button"
              className={`cb-perm-trigger is-${agent.permissionMode}`}
              aria-haspopup="menu"
              aria-expanded={permMenu}
              aria-label={t('perm.label')}
              title={`${t(activePerm.labelKey)} · ${t(activePerm.descKey)}`}
              onClick={() => setPermMenu((v) => !v)}
            >
              <Icon name={activePerm.icon} className="size-3.5 shrink-0" />
              <span className="cb-perm-label truncate">{t(activePerm.shortKey)}</span>
              <Icon name="chevronDown" className="size-3 shrink-0 opacity-70" />
            </button>
            <FloatingMenu
              open={permMenu}
              anchorRef={permTriggerRef}
              onClose={() => setPermMenu(false)}
              preferredPlacement="top-start"
              topSafe={56}
              maxHeight={320}
              defaultWidth={276}
              className="model-menu cb-perm-menu"
              ariaLabel={t('perm.label')}
            >
              <div className="menu-label">{t('perm.label')}</div>
              {PERMISSION_MODES.map((mode) => {
                const meta = PERMISSION_META[mode];
                const selected = agent.permissionMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`menu-item cb-perm-option is-${mode} ${selected ? 'is-selected' : ''}`}
                    onClick={() => {
                      agent.setPermissionMode(mode);
                      setPermMenu(false);
                    }}
                  >
                    <span className="cb-perm-option-icon">
                      <Icon name={meta.icon} className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="cb-perm-option-title">{t(meta.labelKey)}</div>
                      <div className="cb-perm-option-desc">{t(meta.descKey)}</div>
                    </div>
                    <span className="cb-model-check" aria-hidden>
                      {selected && <Icon name="check" className="size-3.5" />}
                    </span>
                  </button>
                );
              })}
            </FloatingMenu>
          </div>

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
        </div>

        <div className="composer-actions">
          {running ? (
            <>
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
            </>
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
    </div>
  );
}
