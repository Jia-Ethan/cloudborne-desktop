import { useEffect, useState } from 'react';
import { agentApi, type MemorySnapshot } from '../agent';
import { errorText } from '../api';
import { useI18n } from '../i18n';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

const MAX_MEMORY_BYTES = 16 * 1024;

function utf8Bytes(str: string): number {
  return new TextEncoder().encode(str).length;
}

export function MemoryModal({
  open,
  workdir,
  onClose,
  onSaved,
  onToast,
}: {
  open: boolean;
  workdir: string | null;
  onClose: () => void;
  onSaved?: (snapshot: MemorySnapshot) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'global' | 'project'>('global');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [globalText, setGlobalText] = useState('');
  const [projectText, setProjectText] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    agentApi
      .memoryGet(workdir)
      .then((snap) => {
        if (cancelled) return;
        setSnapshot(snap);
        setGlobalText(snap.global);
        setProjectText(snap.project);
        if (!snap.has_project) setTab('global');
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
  }, [open, workdir, t]);

  if (!open) return null;

  const isProject = tab === 'project';
  const activeText = isProject ? projectText : globalText;
  const activeOriginal = isProject ? (snapshot?.project ?? '') : (snapshot?.global ?? '');
  const dirty = activeText !== activeOriginal;
  const byteCount = utf8Bytes(activeText);
  const overLimit = byteCount > MAX_MEMORY_BYTES;
  const disabledProject = isProject && !snapshot?.has_project;

  const handleSave = async () => {
    if (saving || overLimit || disabledProject) return;
    setSaving(true);
    setError('');
    try {
      const next = await agentApi.memorySave(tab, workdir, activeText);
      setSnapshot(next);
      setGlobalText(next.global);
      setProjectText(next.project);
      onSaved?.(next);
      onToast(t('memory.savedToast'));
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={t('memory.title')}
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn btn-quiet h-8 px-3.5 text-xs" onClick={onClose}>
            {t('common.close')}
          </button>
          <button
            type="button"
            className="btn btn-primary h-8 px-4 text-xs"
            disabled={loading || saving || !dirty || overLimit || disabledProject}
            onClick={() => void handleSave()}
          >
            {saving ? t('memory.saving') : t('memory.save')}
          </button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <p className="text-[12.5px] leading-relaxed text-ink-2">{t('memory.subtitle')}</p>

        <div className="flex items-center justify-between gap-2">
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
          </div>

          <span
            className={`text-[11px] tabular-nums ${overLimit ? 'font-semibold text-[var(--danger)]' : 'text-ink-3'}`}
          >
            {(byteCount / 1024).toFixed(1)} / 16.0 KB
          </span>
        </div>

        {loading ? (
          <div className="cb-sk-bone h-56 w-full rounded-xl" />
        ) : disabledProject ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line bg-[var(--quiet)] px-6 text-center">
            <Icon name="folder" className="size-5 text-ink-3" />
            <p className="text-[12.5px] text-ink-2">{t('memory.noProject')}</p>
          </div>
        ) : (
          <textarea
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
        )}

        {error && <p className="text-xs text-[var(--danger)]">{error}</p>}
      </div>
    </Dialog>
  );
}
