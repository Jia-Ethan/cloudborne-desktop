import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  agentApi,
  type MemoryBootstrapProbeResult,
  type MemoryDiaryEntry,
  type MemoryJobStage,
  type MemorySnapshot,
  type Question,
} from '../agent';
import { errorText } from '../api';
import { canonicalModelLabel } from '../curatedModels';
import { useI18n, type MessageKey } from '../i18n';
import { useBlockAutoUpdate } from '../update';
import type { DreamController } from '../useDreamMode';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

const MAX_MEMORY_BYTES = 16 * 1024;

type MemoryTab = 'global' | 'project' | 'dream';
type FlowState =
  | { kind: 'idle' }
  | { kind: 'probing'; stage: MemoryJobStage }
  | { kind: 'questions'; probe: MemoryBootstrapProbeResult }
  | { kind: 'committing'; stage: MemoryJobStage }
  | { kind: 'updating'; stage: MemoryJobStage };

interface ChangeBanner {
  summary: string;
  revisionId: string | null;
}

function utf8Bytes(str: string): number {
  return new TextEncoder().encode(str).length;
}

function splitRecommended(label: string): { text: string; recommended: boolean } {
  const zh = label.replace(/（推荐）\s*$/, '');
  if (zh !== label) return { text: zh.trim(), recommended: true };
  const en = label.replace(/\s*\(Recommended\)\s*$/i, '');
  if (en !== label) return { text: en.trim(), recommended: true };
  return { text: label, recommended: false };
}

function formatDiaryTime(unixSec: number | null | undefined, lang: string): string {
  if (!unixSec) return '';
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  const isZh = lang.startsWith('zh');
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now';
  if (diffSec < 3600) {
    const mins = Math.max(1, Math.floor(diffSec / 60));
    return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  }
  const m = date.getMonth() + 1;
  const d = date.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${m}/${d} ${hh}:${mm}`;
}

function MemoryAuraOrb({ active = true }: { active?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `cb-mem-orb-${uid}`;
  return (
    <div className={`cb-mem-orb ${active ? 'is-active' : ''}`} aria-hidden>
      <span className="cb-mem-orb-ring cb-mem-orb-ring--outer" />
      <span className="cb-mem-orb-ring cb-mem-orb-ring--inner" />
      <svg viewBox="0 0 24 24" className="cb-mem-orb-cloud">
        <defs>
          <linearGradient id={gradId} x1="2" y1="3" x2="22" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#6D95FF" />
            <stop offset="50%" stopColor="#E48EF2" />
            <stop offset="100%" stopColor="#FF8956" />
          </linearGradient>
        </defs>
        <path
          d="M7.6 18.5h9.1a4.3 4.3 0 0 0 .5-8.57A5.8 5.8 0 0 0 6.1 8.4a4.9 4.9 0 0 0 1.5 10.1Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    </div>
  );
}

function MemoryQuestionCards({
  questions,
  selections,
  customNotes,
  onSelect,
  onCustomChange,
}: {
  questions: Question[];
  selections: Record<string, string>;
  customNotes: Record<string, string>;
  onSelect: (qid: string, label: string) => void;
  onCustomChange: (qid: string, value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="cb-mem-q-list">
      {questions.map((q, idx) => {
        const picked = selections[q.id] ?? '';
        const custom = customNotes[q.id] ?? '';
        return (
          <div key={q.id || idx} className="cb-mem-q-card">
            <div className="cb-mem-q-head">
              {q.header && <span className="cb-mem-q-tag">{q.header}</span>}
              <p className="cb-mem-q-title">{q.question}</p>
            </div>
            {q.options && q.options.length > 0 && (
              <div className="cb-mem-q-options">
                {q.options.map((opt) => {
                  const { text, recommended } = splitRecommended(opt.label);
                  const selected = picked === opt.label;
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      className={`cb-mem-q-opt ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelect(q.id, selected ? '' : opt.label)}
                    >
                      <span className="cb-mem-q-opt-top">
                        <span className="cb-mem-q-opt-label">{text}</span>
                        {recommended && (
                          <span className="cb-mem-q-rec">{t('agent.ask.recommended')}</span>
                        )}
                      </span>
                      {opt.description && (
                        <span className="cb-mem-q-opt-desc">{opt.description}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            <input
              type="text"
              className="cb-mem-q-custom"
              value={custom}
              placeholder={t('memory.bootstrapCustomPlaceholder')}
              onChange={(e) => onCustomChange(q.id, e.target.value)}
            />
          </div>
        );
      })}
    </div>
  );
}

export function MemoryModal({
  open,
  workdir,
  model,
  dream,
  onClose,
  onSaved,
  onToast,
}: {
  open: boolean;
  workdir: string | null;
  model?: string | null;
  dream?: DreamController;
  onClose: () => void;
  onSaved?: (snapshot: MemorySnapshot) => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const [tab, setTab] = useState<MemoryTab>('global');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [togglingDream, setTogglingDream] = useState(false);
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [globalText, setGlobalText] = useState('');
  const [projectText, setProjectText] = useState('');
  const [manualWriteMode, setManualWriteMode] = useState(false);
  const [flow, setFlow] = useState<FlowState>({ kind: 'idle' });
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [customNotes, setCustomNotes] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<ChangeBanner | null>(null);
  const [error, setError] = useState('');

  const editorRef = useRef<HTMLTextAreaElement>(null);
  const aliveRef = useRef(false);
  const opEpochRef = useRef(0);
  const dreamSyncRef = useRef(dream?.syncSnapshot);
  dreamSyncRef.current = dream?.syncSnapshot;

  useBlockAutoUpdate(open);

  const applySnapshot = useCallback(
    (snap: MemorySnapshot) => {
      setSnapshot(snap);
      setGlobalText(snap.global);
      setProjectText(snap.project);
      dreamSyncRef.current?.(snap);
      onSaved?.(snap);
    },
    [onSaved],
  );

  useEffect(() => {
    opEpochRef.current += 1;
    aliveRef.current = open;
    setFlow({ kind: 'idle' });
    setBanner(null);
    setError('');
    if (!open) {
      setManualWriteMode(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    agentApi
      .memoryGet(workdir)
      .then((snap) => {
        if (cancelled) return;
        setSnapshot(snap);
        setGlobalText(snap.global);
        setProjectText(snap.project);
        dreamSyncRef.current?.(snap);
        if (!snap.has_project && tab === 'project') setTab('global');
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e, t('common.genericError')));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, workdir]);

  const flowBusy = flow.kind === 'probing' || flow.kind === 'committing' || flow.kind === 'updating';

  const commitBootstrap = useCallback(
    async (probeId: string, skipped: boolean, qList: Question[]) => {
      const epoch = opEpochRef.current;
      setError('');
      setFlow({ kind: 'committing', stage: 'writing_memory' });
      const answers: Record<string, string[]> = {};
      if (!skipped) {
        for (const q of qList) {
          const picked = selections[q.id]?.trim();
          const custom = customNotes[q.id]?.trim();
          const vals: string[] = [];
          if (picked) vals.push(picked);
          if (custom) vals.push(custom);
          if (vals.length > 0) answers[q.id] = vals;
        }
      }
      try {
        const res = await agentApi.memoryBootstrapCommit(
          {
            probe_id: probeId,
            answers,
            skipped,
            workdir,
            model: model || null,
            lang,
          },
          (ev) => {
            if (!aliveRef.current || epoch !== opEpochRef.current) return;
            if (ev.type === 'stage') {
              setFlow({ kind: 'committing', stage: ev.stage });
            }
          },
        );
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        applySnapshot(res.snapshot);
        setManualWriteMode(false);
        setFlow({ kind: 'idle' });
        setTab('global');
        if (res.summary) {
          setBanner({ summary: res.summary, revisionId: res.revision_id ?? null });
        }
        onToast(t('memory.bootstrapDoneToast'));
      } catch (e) {
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        setFlow({ kind: 'idle' });
        setError(errorText(e, t('common.genericError')));
      }
    },
    [applySnapshot, customNotes, lang, model, onToast, selections, t, workdir],
  );

  const startBootstrap = useCallback(async () => {
    if (flowBusy || saving) return;
    const epoch = opEpochRef.current;
    setError('');
    setBanner(null);
    setSelections({});
    setCustomNotes({});
    setFlow({ kind: 'probing', stage: 'scanning_local' });
    try {
      const probe = await agentApi.memoryBootstrapProbe(
        { workdir, model: model || null, lang },
        (ev) => {
          if (!aliveRef.current || epoch !== opEpochRef.current) return;
          if (ev.type === 'stage') {
            setFlow({ kind: 'probing', stage: ev.stage });
          }
        },
      );
      if (!aliveRef.current || epoch !== opEpochRef.current) return;
      if (!probe.questions || probe.questions.length === 0) {
        await commitBootstrap(probe.probe_id, true, []);
        return;
      }
      // Pre-select the first recommended option when available so clicking through feels effortless.
      const defaults: Record<string, string> = {};
      for (const q of probe.questions) {
        const rec = q.options?.find((opt) => splitRecommended(opt.label).recommended);
        if (rec) defaults[q.id] = rec.label;
      }
      setSelections(defaults);
      setFlow({ kind: 'questions', probe });
    } catch (e) {
      if (!aliveRef.current || epoch !== opEpochRef.current) return;
      setFlow({ kind: 'idle' });
      setError(errorText(e, t('common.genericError')));
    }
  }, [commitBootstrap, flowBusy, lang, model, saving, t, workdir]);

  const startManualUpdate = useCallback(
    async (scope: 'all' | 'global' | 'project' = 'all') => {
      if (flowBusy || saving) return;
      const epoch = opEpochRef.current;
      setError('');
      setBanner(null);
      setFlow({ kind: 'updating', stage: 'scanning_sessions' });
      try {
        const res = await agentApi.memoryRefresh(
          {
            kind: 'manual',
            scope,
            workdir,
            model: model || null,
            lang,
          },
          (ev) => {
            if (!aliveRef.current || epoch !== opEpochRef.current) return;
            if (ev.type === 'stage') {
              setFlow({ kind: 'updating', stage: ev.stage });
            }
          },
        );
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        applySnapshot(res.snapshot);
        setFlow({ kind: 'idle' });
        if (res.no_changes) {
          onToast(t('memory.updateNoChangeToast'));
        } else {
          if (res.summary) {
            setBanner({ summary: res.summary, revisionId: res.revision_id ?? null });
          }
          if (tab === 'dream') {
            setTab(res.changed_scopes.includes('project') && !res.changed_scopes.includes('global') ? 'project' : 'global');
          }
          onToast(t('memory.updateDoneToast'));
        }
      } catch (e) {
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        setFlow({ kind: 'idle' });
        setError(errorText(e, t('common.genericError')));
      }
    },
    [applySnapshot, flowBusy, lang, model, onToast, saving, t, tab, workdir],
  );

  const handleRollback = useCallback(
    async (revisionId: string) => {
      if (rollingBackId || flowBusy || saving) return;
      setRollingBackId(revisionId);
      setError('');
      try {
        const next = await agentApi.memoryRollback(revisionId, workdir);
        if (!aliveRef.current) return;
        applySnapshot(next);
        setBanner(null);
        onToast(t('memory.rollbackDoneToast'));
      } catch (e) {
        if (!aliveRef.current) return;
        setError(errorText(e, t('common.genericError')));
      } finally {
        if (aliveRef.current) setRollingBackId(null);
      }
    },
    [applySnapshot, flowBusy, onToast, rollingBackId, saving, t, workdir],
  );

  const handleDreamToggle = useCallback(
    async (enabled: boolean) => {
      if (togglingDream) return;
      setTogglingDream(true);
      setError('');
      try {
        const next = dream
          ? await dream.setDreamEnabled(enabled, workdir)
          : await agentApi.memorySettingsSet(enabled, workdir);
        if (next && aliveRef.current) {
          applySnapshot(next);
          onToast(t(enabled ? 'memory.dreamSavedOn' : 'memory.dreamSavedOff'));
        }
      } catch (e) {
        if (aliveRef.current) setError(errorText(e, t('common.genericError')));
      } finally {
        if (aliveRef.current) setTogglingDream(false);
      }
    },
    [applySnapshot, dream, onToast, t, togglingDream, workdir],
  );

  const isGlobal = tab === 'global';
  const isProject = tab === 'project';
  const isDreamTab = tab === 'dream';
  const activeText = isProject ? projectText : globalText;
  const activeOriginal = isProject ? (snapshot?.project ?? '') : (snapshot?.global ?? '');
  const dirty = !isDreamTab && activeText !== activeOriginal;
  const byteCount = utf8Bytes(activeText);
  const overLimit = byteCount > MAX_MEMORY_BYTES;
  const disabledProject = isProject && !snapshot?.has_project;
  const dreamEnabled = snapshot?.settings?.dream_enabled ?? dream?.dreamEnabled ?? true;
  const pendingSessions = snapshot?.pending_sessions ?? dream?.pendingSessions ?? 0;
  const diaryEntries: MemoryDiaryEntry[] = snapshot?.diary ?? [];
  const showEmptyOnboarding =
    flow.kind === 'idle' &&
    !loading &&
    isGlobal &&
    !manualWriteMode &&
    globalText.trim() === '' &&
    (snapshot?.global ?? '').trim() === '';

  const handleSave = async () => {
    if (saving || overLimit || disabledProject || isDreamTab || flow.kind !== 'idle') return;
    setSaving(true);
    setError('');
    try {
      const next = await agentApi.memorySave(tab, workdir, activeText);
      applySnapshot(next);
      onToast(t('memory.savedToast'));
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
    } finally {
      setSaving(false);
    }
  };

  const stageMeta = useMemo(() => {
    if (flow.kind === 'probing' || flow.kind === 'committing') {
      const stepIndex =
        flow.kind === 'committing'
          ? 2
          : flow.stage === 'drafting_questions'
            ? 1
            : 0;
      return {
        steps: [t('memory.stepExplore'), t('memory.stepClarify'), t('memory.stepCompose')],
        activeStep: stepIndex,
        text: t(`memory.stage.${flow.stage}` as MessageKey),
      };
    }
    if (flow.kind === 'updating') {
      const stepIndex =
        flow.stage === 'pruning' ? 2 : flow.stage === 'consolidating' ? 1 : 0;
      return {
        steps: [t('memory.stepTrace'), t('memory.stepDistill'), t('memory.stepCalibrate')],
        activeStep: stepIndex,
        text: t(`memory.stage.${flow.stage}` as MessageKey),
      };
    }
    return null;
  }, [flow, t]);

  if (!open) return null;

  const footer =
    flow.kind === 'questions' ? (
      <>
        <button
          type="button"
          className="btn btn-quiet h-8 px-3 text-xs"
          onClick={() => setFlow({ kind: 'idle' })}
        >
          {t('common.cancel')}
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="btn btn-quiet h-8 px-3 text-xs"
            onClick={() => void commitBootstrap(flow.probe.probe_id, true, flow.probe.questions)}
          >
            {t('memory.bootstrapSkip')}
          </button>
          <button
            type="button"
            className="btn btn-primary h-8 px-4 text-xs"
            onClick={() => void commitBootstrap(flow.probe.probe_id, false, flow.probe.questions)}
          >
            <Icon name="sparkle" className="size-3.5" />
            {t('memory.bootstrapConfirm')}
          </button>
        </div>
      </>
    ) : flowBusy ? (
      <button type="button" className="btn btn-quiet h-8 px-3.5 text-xs" onClick={onClose}>
        {t('common.close')}
      </button>
    ) : (
      <>
        <button type="button" className="btn btn-quiet h-8 px-3.5 text-xs" onClick={onClose}>
          {t('common.close')}
        </button>
        {!isDreamTab && !showEmptyOnboarding && (
          <button
            type="button"
            className="btn btn-primary h-8 px-4 text-xs"
            disabled={loading || saving || !dirty || overLimit || disabledProject}
            onClick={() => void handleSave()}
          >
            {saving ? t('memory.saving') : t('memory.save')}
          </button>
        )}
      </>
    );

  return (
    <Dialog
      title={t('memory.title')}
      onClose={onClose}
      wide
      className="cb-memory-dialog"
      footer={footer}
    >
      <div className="grid gap-3.5">
        <p className="text-[12.5px] leading-relaxed text-ink-2">{t('memory.subtitle')}</p>

        {/* Top Navigation & Quick Intelligence Actions */}
        {flow.kind === 'idle' && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-[var(--quiet)] p-0.5">
              <button
                type="button"
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  tab === 'global' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('global')}
              >
                <Icon name="brain" className="size-3.5" />
                <span>{t('memory.tabGlobal')}</span>
              </button>
              <button
                type="button"
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  tab === 'project' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('project')}
              >
                <Icon name="folder" className="size-3.5" />
                <span>
                  {snapshot?.project_name
                    ? `${t('memory.tabProject')} · ${snapshot.project_name}`
                    : t('memory.tabProject')}
                </span>
              </button>
              <button
                type="button"
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  tab === 'dream' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('dream')}
              >
                <Icon name="moon" className="size-3.5" />
                <span>{t('memory.tabDream')}</span>
                {dreamEnabled && <span className={`cb-mem-dream-dot ${dream?.dreamRunning ? 'is-running' : ''}`} />}
              </button>
            </div>

            {!isDreamTab && (
              <div className="flex items-center gap-1.5">
                {!showEmptyOnboarding && (
                  <button
                    type="button"
                    className="cb-mem-action-btn"
                    disabled={loading || flowBusy}
                    onClick={() => void startBootstrap()}
                  >
                    <Icon name="sparkle" className="size-3.5" />
                    <span>{t('memory.bootstrapBtn')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="cb-mem-action-btn is-accent"
                  disabled={loading || flowBusy}
                  title={t('memory.updateTitle')}
                  onClick={() => void startManualUpdate('all')}
                >
                  <Icon name="refresh" className="size-3.5" />
                  <span>{t('memory.updateBtn')}</span>
                  {pendingSessions > 0 && (
                    <span className="cb-mem-pending-pill">{pendingSessions}</span>
                  )}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Quiet Background Dream Running Banner */}
        {flow.kind === 'idle' && dream?.dreamRunning && (
          <div className="cb-mem-live-strip">
            <span className="cb-mem-dream-dot is-running" />
            <span>
              {dream.dreamStage
                ? t(`memory.stage.${dream.dreamStage}` as MessageKey)
                : t('memory.dreamRunningBanner')}
            </span>
          </div>
        )}

        {/* Post-Update Summary + One-Click Rollback Banner */}
        {flow.kind === 'idle' && banner && !isDreamTab && (
          <div className="cb-mem-change-banner">
            <Icon name="sparkle" className="size-3.5 shrink-0 text-[var(--accent)]" />
            <span className="min-w-0 flex-1 text-xs leading-relaxed text-ink">{banner.summary}</span>
            {banner.revisionId && (
              <button
                type="button"
                className="cb-mem-rollback-btn"
                disabled={rollingBackId === banner.revisionId}
                onClick={() => void handleRollback(banner.revisionId!)}
              >
                <Icon name="undo" className="size-3" />
                <span>{t('memory.rollbackBtn')}</span>
              </button>
            )}
            <button
              type="button"
              className="text-ink-3 hover:text-ink cursor-pointer"
              aria-label={t('common.close')}
              onClick={() => setBanner(null)}
            >
              <Icon name="close" className="size-3.5" />
            </button>
          </div>
        )}

        {/* Main Body States */}
        {stageMeta ? (
          <div className="cb-mem-stage-view">
            <MemoryAuraOrb active />
            <div className="cb-mem-stage-steps">
              {stageMeta.steps.map((label, idx) => (
                <div
                  key={label}
                  className={`cb-mem-stage-step ${idx === stageMeta.activeStep ? 'is-current' : idx < stageMeta.activeStep ? 'is-done' : ''}`}
                >
                  <span className="cb-mem-stage-dot" />
                  <span>{label}</span>
                </div>
              ))}
            </div>
            <p className="cb-mem-stage-text">{stageMeta.text}</p>
            <p className="cb-mem-stage-hint">{t('memory.stageHint')}</p>
          </div>
        ) : flow.kind === 'questions' ? (
          <div className="cb-mem-qa-view">
            <div className="cb-mem-impression-card">
              <div className="flex items-start gap-2.5">
                <span className="cb-mem-impression-icon">
                  <Icon name="sparkle" className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-[13px] font-medium text-ink">{t('memory.bootstrapQuestionsTitle')}</p>
                  {flow.probe.impression && (
                    <p className="text-xs leading-relaxed text-ink-2">{flow.probe.impression}</p>
                  )}
                  {flow.probe.profile_tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {flow.probe.profile_tags.map((tag) => (
                        <span key={tag} className="cb-mem-profile-chip">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <MemoryQuestionCards
              questions={flow.probe.questions}
              selections={selections}
              customNotes={customNotes}
              onSelect={(qid, val) => setSelections((prev) => ({ ...prev, [qid]: val }))}
              onCustomChange={(qid, val) => setCustomNotes((prev) => ({ ...prev, [qid]: val }))}
            />
          </div>
        ) : loading ? (
          <div className="cb-sk-bone h-60 w-full rounded-xl" />
        ) : isDreamTab ? (
          <div className="grid gap-3.5">
            <div className="cb-mem-dream-card">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <Icon name="moon" className="size-4 text-[var(--accent)]" />
                    <span className="text-[13.5px] font-semibold text-ink">{t('memory.dreamTitle')}</span>
                    <span className={`cb-mem-status-pill ${dreamEnabled ? 'is-on' : ''}`}>
                      {t(dreamEnabled ? 'memory.dreamActive' : 'memory.dreamOff')}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-ink-2">{t('memory.dreamDesc')}</p>
                </div>

                <div className="seg seg-sm shrink-0" role="radiogroup" aria-label={t('memory.dreamTitle')}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={dreamEnabled}
                    disabled={togglingDream}
                    className={dreamEnabled ? 'on' : ''}
                    onClick={() => void handleDreamToggle(true)}
                  >
                    {t('settings.autoUpdateOn')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!dreamEnabled}
                    disabled={togglingDream}
                    className={!dreamEnabled ? 'on' : ''}
                    onClick={() => void handleDreamToggle(false)}
                  >
                    {t('settings.autoUpdateOff')}
                  </button>
                </div>
              </div>

              <div className="cb-mem-dream-meta">
                <span>
                  {snapshot?.last_dream_at
                    ? t('memory.dreamLastRun', { time: formatDiaryTime(snapshot.last_dream_at, lang) })
                    : t('memory.dreamNeverRun')}
                </span>
                {pendingSessions > 0 && (
                  <span>{t('memory.dreamPendingCount', { n: pendingSessions })}</span>
                )}
                {model && (
                  <span>{t('memory.dreamModelNote', { model: canonicalModelLabel(model) })}</span>
                )}
                <button
                  type="button"
                  className="cb-mem-action-btn is-accent ml-auto"
                  disabled={flowBusy || Boolean(dream?.dreamRunning)}
                  onClick={() => void startManualUpdate('all')}
                >
                  <Icon name="sparkle" className="size-3.5" />
                  <span>{t('memory.dreamRunNow')}</span>
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-2">{t('memory.diaryTitle')}</h3>
                {diaryEntries.length > 0 && (
                  <span className="text-[11px] tabular-nums text-ink-3">{diaryEntries.length}</span>
                )}
              </div>

              {diaryEntries.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line bg-[var(--quiet)] px-5 py-7 text-center text-xs leading-relaxed text-ink-2">
                  {t('memory.diaryEmpty')}
                </div>
              ) : (
                <div className="cb-mem-diary-list">
                  {diaryEntries.map((entry) => {
                    const kindKey = (
                      ['bootstrap', 'manual', 'dream', 'rollback', 'manual_edit'].includes(entry.kind)
                        ? `memory.kind.${entry.kind}`
                        : 'memory.kind.manual'
                    ) as MessageKey;
                    return (
                      <div key={entry.id} className="cb-mem-diary-item">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className={`cb-mem-kind-badge is-${entry.kind}`}>{t(kindKey)}</span>
                            {entry.scopes.map((sc) => (
                              <span key={sc} className="cb-mem-scope-tag">
                                {sc === 'project'
                                  ? entry.project_name || t('memory.scope.project')
                                  : t('memory.scope.global')}
                              </span>
                            ))}
                            <span className="text-[11px] text-ink-3">
                              {formatDiaryTime(entry.timestamp, lang)}
                            </span>
                          </div>
                          {entry.revision_id && (
                            <button
                              type="button"
                              className="cb-mem-rollback-btn"
                              disabled={rollingBackId === entry.revision_id}
                              onClick={() => void handleRollback(entry.revision_id!)}
                            >
                              <Icon name="undo" className="size-3" />
                              <span>{t('memory.rollbackRestore')}</span>
                            </button>
                          )}
                        </div>
                        {entry.summary && (
                          <p className="mt-1.5 text-xs leading-relaxed text-ink-2">{entry.summary}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : disabledProject ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line bg-[var(--quiet)] px-6 text-center">
            <Icon name="folder" className="size-5 text-ink-3" />
            <p className="text-[12.5px] text-ink-2">{t('memory.noProject')}</p>
          </div>
        ) : showEmptyOnboarding ? (
          <div className="cb-mem-empty-hero">
            <MemoryAuraOrb active={false} />
            <div className="space-y-1.5 text-center">
              <h3 className="text-[14.5px] font-semibold text-ink">{t('memory.emptyTitle')}</h3>
              <p className="mx-auto max-w-[440px] text-xs leading-relaxed text-ink-2">
                {t('memory.emptyDesc')}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                className="btn btn-primary h-9 px-4 text-xs"
                onClick={() => void startBootstrap()}
              >
                <Icon name="sparkle" className="size-3.5" />
                <span>{t('memory.bootstrapHeroCta')}</span>
              </button>
              <button
                type="button"
                className="btn btn-quiet h-9 px-3.5 text-xs"
                onClick={() => {
                  setManualWriteMode(true);
                  setTimeout(() => editorRef.current?.focus(), 20);
                }}
              >
                <Icon name="edit" className="size-3.5" />
                <span>{t('memory.bootstrapManual')}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="grid gap-1.5">
            <textarea
              ref={editorRef}
              className="cb-memory-editor"
              rows={12}
              value={activeText}
              placeholder={t(isProject ? 'memory.projectPlaceholder' : 'memory.globalPlaceholder')}
              onChange={(e) => {
                if (isProject) setProjectText(e.target.value);
                else setGlobalText(e.target.value);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (dirty && !overLimit && !saving) void handleSave();
                }
              }}
            />
            <div className="flex items-center justify-between text-[11px] text-ink-3">
              <span>
                {snapshot?.last_updated_at
                  ? t('memory.dreamLastRun', { time: formatDiaryTime(snapshot.last_updated_at, lang) })
                  : ''}
              </span>
              <span
                className={`tabular-nums ${overLimit ? 'font-semibold text-[var(--danger)]' : 'text-ink-3'}`}
              >
                {(byteCount / 1024).toFixed(1)} / 16.0 KB
              </span>
            </div>
          </div>
        )}

        {error && <p className="text-xs text-[var(--danger)]">{error}</p>}
      </div>
    </Dialog>
  );
}
