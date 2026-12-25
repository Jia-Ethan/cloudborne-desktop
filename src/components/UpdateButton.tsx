import { useI18n, type T } from '../i18n';
import type { UpdateState, Updater } from '../update';

/**
 * Label for an update that is on offer, ready to restart, or being downloaded/installed.
 * Silent background pre-downloads stay hidden in header pills unless `includeBackgroundDownload` is true.
 */
export function updateLabel(
  state: UpdateState,
  t: T,
  opts?: { includeBackgroundDownload?: boolean },
): string | null {
  if (state.kind === 'ready') return t('update.restartToUpdate', { version: state.version });
  if (state.kind === 'available') return t('menu.updateTo', { version: state.version });
  if (state.kind === 'downloading') {
    if (state.background && !opts?.includeBackgroundDownload) return null;
    return state.percent === null
      ? t('update.downloading')
      : t('update.downloadingPct', { pct: state.percent });
  }
  if (state.kind !== 'installing') return null;
  if (state.percent === null) return t('update.downloading');
  return state.percent < 100 ? t('update.downloadingPct', { pct: state.percent }) : t('update.installing');
}

/** Pill shown only while a newer release is actionable (available / ready) or actively installing. */
export function UpdateButton({ updater }: { updater: Updater }) {
  const { t } = useI18n();
  const { state } = updater;
  const label = updateLabel(state, t);
  if (!label) return null;
  const busy = state.kind === 'installing' || state.kind === 'downloading';
  return (
    <button className="btn btn-primary update-pill h-8 px-3.5 text-[13px]" disabled={busy} onClick={updater.install}>
      {!busy && <span className="update-dot" />}
      {label}
    </button>
  );
}
