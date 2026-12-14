import { openUrl } from '@tauri-apps/plugin-opener';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { PublicSettings, StationInfo } from '../api';
import { useI18n } from '../i18n';
import { Mark } from './Mark';

export function About({
  version,
  station,
  publicSettings,
  onClose,
}: {
  version: string;
  station?: StationInfo | null;
  publicSettings?: PublicSettings | null;
  onClose: () => void;
}) {
  const { t } = useI18n();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const stationLabel = station?.id === 'cn' ? t('station.cn') : station?.id === 'global' ? t('station.global') : station?.origin;

  return createPortal(
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal aria-label={t('menu.about')}>
        <div className="about-mark">
          <Mark className="h-9 text-[#141414]" />
        </div>
        <h2 className="mt-4 text-[20px] font-bold tracking-tight">Cloudborne</h2>
        <p className="text-[13px] text-ink-3">栖云</p>
        <p className="mt-3 text-[13px] text-ink-2 tabular-nums">{t('about.version', { version: version || '—' })}</p>
        {station && (
          <p className="mt-1 text-[12px] text-ink-3">
            {stationLabel} · <span className="font-mono">{station.origin}</span>
          </p>
        )}
        {(publicSettings?.icp_number || publicSettings?.public_security_beian_number) && (
          <div className="mt-3 flex flex-wrap justify-center gap-3 text-[11px] text-ink-3">
            {publicSettings.icp_number && (
              <button
                type="button"
                className="hover:underline"
                onClick={() => publicSettings.icp_url && openUrl(publicSettings.icp_url).catch(() => {})}
              >
                {publicSettings.icp_number}
              </button>
            )}
            {publicSettings.public_security_beian_number && (
              <button
                type="button"
                className="hover:underline"
                onClick={() =>
                  publicSettings.public_security_beian_url && openUrl(publicSettings.public_security_beian_url).catch(() => {})
                }
              >
                {publicSettings.public_security_beian_number}
              </button>
            )}
          </div>
        )}
        <button className="btn btn-quiet mt-6 h-9 w-full" onClick={onClose} autoFocus>
          {t('common.close')}
        </button>
      </div>
    </div>,
    document.body,
  );
}
