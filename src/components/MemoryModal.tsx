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
import { appendQuickMemoryNote, extractMemoryCloud } from '../memoryKeywords';
import { useBlockAutoUpdate } from '../update';
import type { DreamController } from '../useDreamMode';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { MemoryCloudCanvas } from './MemoryCloudCanvas';

const MAX_MEMORY_BYTES = 16 * 1024;
const DREAM_COLLECT_TARGET = 2;

type MemoryTab = 'global' | 'project' | 'dream';
type FlowState =
  | { kind: 'idle' }
  | { kind: 'probing'; stage: MemoryJobStage }
  | { kind: 'questions'; probe: MemoryBootstrapProbeResult }
  | { kind: 'committing'; stage: MemoryJobStage }
  | { kind: 'updating'; stage: MemoryJobStage; scope: 'all' | 'global' | 'project' };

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
      <span className="cb-mem-orb-glow" />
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

function DreamMoonEmblem({ enabled, running }: { enabled: boolean; running: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const moonGrad = `cb-dream-moon-${uid}`;
  return (
    <div
      className={`cb-mem-moon-emblem ${enabled ? 'is-on' : 'is-off'} ${running ? 'is-running' : ''}`}
      aria-hidden
    >
      <span className="cb-mem-moon-halo" />
      <svg viewBox="0 0 36 36" className="cb-mem-moon-svg">
        <defs>
          <linearGradient id={moonGrad} x1="6" y1="5" x2="30" y2="31" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#8AA8FF" />
            <stop offset="52%" stopColor="#D892FA" />
            <stop offset="100%" stopColor="#FFB076" />
          </linearGradient>
        </defs>
        <path
          d="M25.6 21.8A10.2 10.2 0 1 1 13.8 8.3a8.2 8.2 0 0 0 11.8 13.5Z"
          fill={`url(#${moonGrad})`}
        />
        <path
          className="cb-mem-moon-star cb-mem-moon-star--a"
          d="M26 7.5c.3 1.7 1.1 2.5 2.8 2.8-1.7.3-2.5 1.1-2.8 2.8-.3-1.7-1.1-2.5-2.8-2.8 1.7-.3 2.5-1.1 2.8-2.8Z"
          fill="#E9D5FF"
        />
        <path
          className="cb-mem-moon-star cb-mem-moon-star--b"
          d="M29.8 15.2c.2 1 .6 1.4 1.6 1.6-1 .2-1.4.6-1.6 1.6-.2-1-.6-1.4-1.6-1.6 1-.2 1.4-.6 1.6-1.6Z"
          fill="#FDE68A"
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
  const [flow, setFlow] = useState<FlowState>({ kind: 'idle' });
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [customNotes, setCustomNotes] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<ChangeBanner | null>(null);
  const [error, setError] = useState('');
  const [freshPulseKey, setFreshPulseKey] = useState(0);
  const [emptyQuickNote, setEmptyQuickNote] = useState('');

  const aliveRef = useRef(false);
  const opEpochRef = useRef(0);
  const dreamSyncRef = useRef(dream?.syncSnapshot);
  dreamSyncRef.current = dream?.syncSnapshot;

  useBlockAutoUpdate(open);

  const applySnapshot = useCallback(
    (snap: MemorySnapshot, pulse = false) => {
      setSnapshot(snap);
      if (pulse) setFreshPulseKey((k) => k + 1);
      dreamSyncRef.current?.(snap);
      onSaved?.(snap);
    },
    [onSaved],
  );

  useEffect(() => {
    opEpochRef.current += 1;
    aliveRef.current = open;
    setFlow({ kind: 'idle' });
    setSaving(false);
    setRollingBackId(null);
    setTogglingDream(false);
    setBanner(null);
    setError('');
    setEmptyQuickNote('');
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    agentApi
      .memoryGet(workdir)
      .then((snap) => {
        if (cancelled) return;
        setSnapshot(snap);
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
      aliveRef.current = false;
      opEpochRef.current += 1;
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
        applySnapshot(res.snapshot, true);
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
      setFlow({ kind: 'updating', stage: 'scanning_sessions', scope });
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
              setFlow({ kind: 'updating', stage: ev.stage, scope });
            }
          },
        );
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        applySnapshot(res.snapshot, !res.no_changes);
        setFlow({ kind: 'idle' });
        if (res.no_changes) {
          onToast(t('memory.updateNoChangeToast'));
        } else {
          if (res.summary) {
            setBanner({ summary: res.summary, revisionId: res.revision_id ?? null });
          }
          if (tab === 'dream') {
            setTab(
              res.changed_scopes.includes('project') && !res.changed_scopes.includes('global')
                ? 'project'
                : 'global',
            );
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

  const handleQuickAdd = useCallback(
    async (scope: 'global' | 'project', note: string): Promise<boolean> => {
      if (saving || flowBusy || loading) return false;
      const current = scope === 'project' ? (snapshot?.project ?? '') : (snapshot?.global ?? '');
      const nextText = appendQuickMemoryNote(current, note, lang);
      if (utf8Bytes(nextText) > MAX_MEMORY_BYTES) {
        setError(t('memory.limitExceeded'));
        return false;
      }
      const epoch = opEpochRef.current;
      setSaving(true);
      setError('');
      try {
        const next = await agentApi.memorySave(scope, workdir, nextText);
        if (!aliveRef.current || epoch !== opEpochRef.current) return false;
        applySnapshot(next, true);
        onToast(t('memory.quickAddToast'));
        return true;
      } catch (e) {
        if (!aliveRef.current || epoch !== opEpochRef.current) return false;
        setError(errorText(e, t('common.genericError')));
        return false;
      } finally {
        if (aliveRef.current && epoch === opEpochRef.current) setSaving(false);
      }
    },
    [applySnapshot, flowBusy, lang, loading, onToast, saving, snapshot?.global, snapshot?.project, t, workdir],
  );

  const handleRollback = useCallback(
    async (revisionId: string) => {
      if (rollingBackId || flowBusy || saving) return;
      const epoch = opEpochRef.current;
      setRollingBackId(revisionId);
      setError('');
      try {
        const next = await agentApi.memoryRollback(revisionId, workdir);
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        applySnapshot(next, true);
        setBanner(null);
        onToast(t('memory.rollbackDoneToast'));
      } catch (e) {
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        setError(errorText(e, t('common.genericError')));
      } finally {
        if (aliveRef.current && epoch === opEpochRef.current) setRollingBackId(null);
      }
    },
    [applySnapshot, flowBusy, onToast, rollingBackId, saving, t, workdir],
  );

  const handleDreamToggle = useCallback(
    async (enabled: boolean) => {
      if (togglingDream) return;
      const epoch = opEpochRef.current;
      setTogglingDream(true);
      setError('');
      try {
        const next = dream
          ? await dream.setDreamEnabled(enabled, workdir)
          : await agentApi.memorySettingsSet(enabled, workdir);
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        if (next) {
          applySnapshot(next);
          onToast(t(enabled ? 'memory.dreamSavedOn' : 'memory.dreamSavedOff'));
        }
      } catch (e) {
        if (!aliveRef.current || epoch !== opEpochRef.current) return;
        setError(errorText(e, t('common.genericError')));
      } finally {
        if (aliveRef.current && epoch === opEpochRef.current) setTogglingDream(false);
      }
    },
    [applySnapshot, dream, onToast, t, togglingDream, workdir],
  );

  const isGlobal = tab === 'global';
  const isProject = tab === 'project';
  const isDreamTab = tab === 'dream';
  const disabledProject = isProject && !snapshot?.has_project;
  const dreamEnabled = snapshot?.settings?.dream_enabled ?? dream?.dreamEnabled ?? true;
  const dreamRunning = Boolean(dream?.dreamRunning);
  const pendingSessions = snapshot?.pending_sessions ?? dream?.pendingSessions ?? 0;
  const diaryEntries: MemoryDiaryEntry[] = snapshot?.diary ?? [];

  const globalCloud = useMemo(
    () => extractMemoryCloud(snapshot?.global ?? '', lang),
    [snapshot?.global, lang],
  );
  const projectCloud = useMemo(
    () => extractMemoryCloud(snapshot?.project ?? '', lang),
    [snapshot?.project, lang],
  );

  const activeCloud = isProject ? projectCloud : globalCloud;
  const hasGlobalMemory = (snapshot?.global ?? '').trim() !== '' && globalCloud.items.length > 0;
  const hasProjectMemory = (snapshot?.project ?? '').trim() !== '' && projectCloud.items.length > 0;
  const hasActiveCloud = isGlobal ? hasGlobalMemory : isProject ? hasProjectMemory : false;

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

  // Keep existing floating cloud canvas alive during live memory updates so cloudlets gather & shimmer in place!
  const inlineCloudUpdating = flow.kind === 'updating' && !isDreamTab && hasActiveCloud;

  if (!open) return null;

  const showEmptyGlobal = flow.kind === 'idle' && !loading && isGlobal && !hasGlobalMemory;
  const showEmptyProject =
    flow.kind === 'idle' && !loading && isProject && !disabledProject && !hasProjectMemory;

  const footerMetaText =
    flow.kind === 'idle' && !loading
      ? isDreamTab
        ? snapshot?.last_dream_at
          ? t('memory.dreamLastRun', { time: formatDiaryTime(snapshot.last_dream_at, lang) })
          : t('memory.dreamNeverRun')
        : snapshot?.last_updated_at
          ? t('memory.cloudMetaSynced', {
              count: activeCloud.items.length,
              time: formatDiaryTime(snapshot.last_updated_at, lang),
            })
          : hasActiveCloud
            ? t('memory.cloudHint')
            : ''
      : flowBusy
        ? t('memory.stageHint')
        : '';

  const footer =
    flow.kind === 'questions' ? (
      <div className="flex w-full items-center justify-between gap-2">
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
      </div>
    ) : (
      <div className="flex w-full items-center justify-between gap-3">
        <span className="min-w-0 truncate text-[11.5px] text-ink-3">{footerMetaText}</span>
        <button type="button" className="btn btn-quiet h-8 shrink-0 px-3.5 text-xs" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
    );

  const dreamFillRatio = Math.min(1, pendingSessions / DREAM_COLLECT_TARGET);

  return (
    <Dialog
      title={t('memory.title')}
      onClose={onClose}
      wide
      className="cb-memory-dialog"
      footer={footer}
    >
      <div className="cb-mem-modal-frame">
        <p className="shrink-0 text-[12.5px] leading-relaxed text-ink-2">{t('memory.subtitle')}</p>

        {/* Anchored Top Navigation & Intelligence Actions (stays steady across tabs) */}
        {flow.kind !== 'questions' && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-[var(--quiet)] p-0.5">
              <button
                type="button"
                disabled={flowBusy}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-55 ${
                  tab === 'global' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('global')}
              >
                <Icon name="brain" className="size-3.5" />
                <span>{t('memory.tabGlobal')}</span>
              </button>
              <button
                type="button"
                disabled={flowBusy}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-55 ${
                  tab === 'project' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('project')}
              >
                <Icon name="folder" className="size-3.5" />
                <span className="max-w-[140px] truncate">
                  {snapshot?.project_name
                    ? `${t('memory.tabProject')} · ${snapshot.project_name}`
                    : t('memory.tabProject')}
                </span>
              </button>
              <button
                type="button"
                disabled={flowBusy}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-55 ${
                  tab === 'dream' ? 'bg-[var(--surface)] text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
                onClick={() => setTab('dream')}
              >
                <Icon name="moon" className="size-3.5" />
                <span>{t('memory.tabDream')}</span>
                {dreamEnabled && <span className={`cb-mem-dream-dot ${dreamRunning ? 'is-running' : ''}`} />}
              </button>
            </div>

            {!isDreamTab && (
              <div className="flex items-center gap-1.5">
                {!showEmptyGlobal && (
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
                  className={`cb-mem-action-btn is-accent ${flow.kind === 'updating' ? 'is-pulsing' : ''}`}
                  disabled={loading || flowBusy}
                  title={t('memory.updateTitle')}
                  onClick={() => void startManualUpdate('all')}
                >
                  <Icon
                    name="refresh"
                    className={`size-3.5 ${flow.kind === 'updating' ? 'animate-spin' : ''}`}
                  />
                  <span>{flow.kind === 'updating' ? t('memory.updatingLabel') : t('memory.updateBtn')}</span>
                  {pendingSessions > 0 && flow.kind !== 'updating' && (
                    <span className="cb-mem-pending-pill">{pendingSessions}</span>
                  )}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Quiet Background Dream Running Banner */}
        {flow.kind === 'idle' && dreamRunning && (
          <div className="cb-mem-live-strip shrink-0">
            <span className="cb-mem-dream-dot is-running" />
            <span>
              {dream?.dreamStage
                ? t(`memory.stage.${dream.dreamStage}` as MessageKey)
                : t('memory.dreamRunningBanner')}
            </span>
          </div>
        )}

        {/* Post-Update Summary + One-Click Rollback Banner */}
        {flow.kind === 'idle' && banner && !isDreamTab && (
          <div className="cb-mem-change-banner shrink-0">
            <Icon name="sparkle" className="size-3.5 shrink-0 text-[var(--accent)]" />
            <span className="min-w-0 flex-1 truncate text-xs leading-relaxed text-ink">
              {banner.summary}
            </span>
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

        {/* Fixed-Height Content Stage (NEVER resizes the modal when switching tabs) */}
        <div className="cb-mem-body-slot">
          {stageMeta && !inlineCloudUpdating ? (
            <div className="cb-mem-stage-view">
              <div className="cb-mem-stage-motes" aria-hidden>
                {Array.from({ length: 8 }).map((_, i) => (
                  <span
                    key={i}
                    className="cb-mem-cloud-mote"
                    style={
                      {
                        '--mote-x': `${16 + ((i * 31) % 68)}%`,
                        '--mote-delay': `${(i * 0.34).toFixed(2)}s`,
                        '--mote-dur': `${2.4 + (i % 3) * 0.4}s`,
                      } as React.CSSProperties
                    }
                  />
                ))}
              </div>
              <MemoryAuraOrb active />
              <div className="cb-mem-stage-steps">
                {stageMeta.steps.map((label, idx) => (
                  <div
                    key={label}
                    className={`cb-mem-stage-step ${
                      idx === stageMeta.activeStep
                        ? 'is-current'
                        : idx < stageMeta.activeStep
                          ? 'is-done'
                          : ''
                    }`}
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
            <div className="cb-sk-bone flex-1 rounded-2xl" />
          ) : isDreamTab ? (
            <div className="cb-mem-dream-pane">
              {/* Atmospheric Twilight Dream Sanctuary Card */}
              <div className={`cb-mem-dream-hero ${dreamEnabled ? 'is-on' : 'is-off'} ${dreamRunning ? 'is-running' : ''}`}>
                <div className="cb-mem-dream-hero-top">
                  <DreamMoonEmblem enabled={dreamEnabled} running={dreamRunning} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-semibold text-ink">{t('memory.dreamTitle')}</span>
                      <span className={`cb-mem-status-pill ${dreamEnabled ? 'is-on' : ''}`}>
                        {t(dreamEnabled ? 'memory.dreamActive' : 'memory.dreamOff')}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-ink-2">{t('memory.dreamDesc')}</p>
                  </div>

                  {/* Tactile Native-Style Switch */}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={dreamEnabled}
                    aria-label={t('memory.dreamTitle')}
                    disabled={togglingDream}
                    className={`cb-mem-switch ${dreamEnabled ? 'is-on' : ''}`}
                    onClick={() => void handleDreamToggle(!dreamEnabled)}
                  >
                    <span className="cb-mem-switch-thumb" />
                  </button>
                </div>

                {/* Visual Dream Collection Meter & Actions */}
                <div className="cb-mem-dream-collect">
                  <div className="cb-mem-dream-collect-info">
                    <div className="flex items-center gap-2">
                      <span className="text-[11.5px] font-medium text-ink">
                        {t('memory.dreamCollectTitle')}
                      </span>
                      <span className="cb-mem-collect-dots" aria-hidden>
                        {Array.from({ length: DREAM_COLLECT_TARGET }).map((_, i) => (
                          <span
                            key={i}
                            className={`cb-mem-collect-dot ${i < pendingSessions ? 'is-filled' : ''}`}
                          />
                        ))}
                      </span>
                      <span className="text-[11.5px] text-ink-2">
                        {pendingSessions > 0
                          ? t('memory.dreamPendingCount', { n: pendingSessions })
                          : t('memory.dreamAllClear')}
                      </span>
                    </div>
                    <div className="cb-mem-collect-bar" aria-hidden>
                      <span
                        className="cb-mem-collect-bar-fill"
                        style={{ width: `${Math.round(dreamFillRatio * 100)}%` }}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    className="cb-mem-action-btn is-accent shrink-0"
                    disabled={flowBusy || dreamRunning}
                    onClick={() => void startManualUpdate('all')}
                  >
                    <Icon name="sparkle" className="size-3.5" />
                    <span>{t('memory.dreamRunNow')}</span>
                  </button>
                </div>

                <div className="cb-mem-dream-chips">
                  <span className="cb-mem-meta-chip">
                    <Icon name="moon" className="size-3" />
                    <span>
                      {snapshot?.last_dream_at
                        ? t('memory.dreamLastRun', { time: formatDiaryTime(snapshot.last_dream_at, lang) })
                        : t('memory.dreamNeverRun')}
                    </span>
                  </span>
                  {model && (
                    <span className="cb-mem-meta-chip">
                      <Icon name="cpu" className="size-3" />
                      <span>{t('memory.dreamModelNote', { model: canonicalModelLabel(model) })}</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Scrollable Dream Diary Timeline */}
              <div className="cb-mem-diary-section">
                <div className="flex shrink-0 items-center justify-between">
                  <h3 className="text-xs font-semibold text-ink-2">{t('memory.diaryTitle')}</h3>
                  {diaryEntries.length > 0 && (
                    <span className="text-[11px] tabular-nums text-ink-3">{diaryEntries.length}</span>
                  )}
                </div>

                {diaryEntries.length === 0 ? (
                  <div className="cb-mem-diary-empty">
                    <Icon name="moon" className="size-5 text-ink-3 opacity-70" />
                    <p>{t('memory.diaryEmpty')}</p>
                  </div>
                ) : (
                  <div className="cb-mem-diary-timeline">
                    {diaryEntries.map((entry) => {
                      const kindKey = (
                        ['bootstrap', 'manual', 'dream', 'rollback', 'manual_edit'].includes(entry.kind)
                          ? `memory.kind.${entry.kind}`
                          : 'memory.kind.manual'
                      ) as MessageKey;
                      return (
                        <div key={entry.id} className="cb-mem-timeline-row">
                          <span className={`cb-mem-timeline-node is-${entry.kind}`} aria-hidden />
                          <div className="cb-mem-diary-item">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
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
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : disabledProject ? (
            <div className="cb-mem-empty-hero">
              <div className="cb-mem-empty-icon-badge">
                <Icon name="folder" className="size-5 text-ink-2" />
              </div>
              <p className="max-w-[380px] text-center text-[12.5px] leading-relaxed text-ink-2">
                {t('memory.noProject')}
              </p>
            </div>
          ) : showEmptyGlobal ? (
            <div className="cb-mem-empty-hero">
              <MemoryAuraOrb active={false} />
              <div className="space-y-1.5 text-center">
                <h3 className="text-[14.5px] font-semibold text-ink">{t('memory.emptyTitle')}</h3>
                <p className="mx-auto max-w-[430px] text-xs leading-relaxed text-ink-2">
                  {t('memory.emptyDesc')}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary h-9 px-4 text-xs"
                onClick={() => void startBootstrap()}
              >
                <Icon name="sparkle" className="size-3.5" />
                <span>{t('memory.bootstrapHeroCta')}</span>
              </button>
              <form
                className="cb-mem-quick-add cb-mem-quick-add--inline"
                onSubmit={(e) => {
                  e.preventDefault();
                  const val = emptyQuickNote.trim();
                  if (!val) return;
                  void handleQuickAdd('global', val).then((ok) => {
                    if (ok) setEmptyQuickNote('');
                  });
                }}
              >
                <Icon name="plus" className="size-3.5 shrink-0 text-ink-3" />
                <input
                  type="text"
                  className="cb-mem-quick-input"
                  value={emptyQuickNote}
                  maxLength={120}
                  disabled={saving}
                  placeholder={t('memory.quickAddPlaceholder')}
                  onChange={(e) => setEmptyQuickNote(e.target.value)}
                />
                <button
                  type="submit"
                  className="cb-mem-quick-submit"
                  disabled={!emptyQuickNote.trim() || saving}
                >
                  {t('memory.quickAddBtn')}
                </button>
              </form>
            </div>
          ) : showEmptyProject ? (
            <div className="cb-mem-empty-hero">
              <div className="cb-mem-empty-icon-badge">
                <Icon name="code" className="size-5 text-[var(--accent)]" />
              </div>
              <div className="space-y-1.5 text-center">
                <h3 className="text-[14px] font-semibold text-ink">
                  {t('memory.projectEmptyTitle', { name: snapshot?.project_name || t('memory.tabProject') })}
                </h3>
                <p className="mx-auto max-w-[420px] text-xs leading-relaxed text-ink-2">
                  {t('memory.projectEmptyDesc')}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary h-8 px-3.5 text-xs"
                onClick={() => void startManualUpdate('project')}
              >
                <Icon name="sparkle" className="size-3.5" />
                <span>{t('memory.projectExtractCta')}</span>
              </button>
              <form
                className="cb-mem-quick-add cb-mem-quick-add--inline"
                onSubmit={(e) => {
                  e.preventDefault();
                  const val = emptyQuickNote.trim();
                  if (!val) return;
                  void handleQuickAdd('project', val).then((ok) => {
                    if (ok) setEmptyQuickNote('');
                  });
                }}
              >
                <Icon name="plus" className="size-3.5 shrink-0 text-ink-3" />
                <input
                  type="text"
                  className="cb-mem-quick-input"
                  value={emptyQuickNote}
                  maxLength={120}
                  disabled={saving}
                  placeholder={t('memory.quickAddProjectPlaceholder')}
                  onChange={(e) => setEmptyQuickNote(e.target.value)}
                />
                <button
                  type="submit"
                  className="cb-mem-quick-submit"
                  disabled={!emptyQuickNote.trim() || saving}
                >
                  {t('memory.quickAddBtn')}
                </button>
              </form>
            </div>
          ) : (
            <MemoryCloudCanvas
              categories={activeCloud.categories}
              items={activeCloud.items}
              updating={inlineCloudUpdating}
              updateStageText={stageMeta?.text}
              updateSteps={stageMeta?.steps}
              updateActiveStep={stageMeta?.activeStep}
              freshPulseKey={freshPulseKey}
              quickAddDisabled={saving || flowBusy}
              onQuickAddPlaceholder={
                isProject ? t('memory.quickAddProjectPlaceholder') : t('memory.quickAddPlaceholder')
              }
              onQuickAdd={(note) => handleQuickAdd(isProject ? 'project' : 'global', note)}
            />
          )}
        </div>

        {error && <p className="shrink-0 text-xs text-[var(--danger)]">{error}</p>}
      </div>
    </Dialog>
  );
}
