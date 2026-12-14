import type { StationId, StationInfo } from '../api';
import { useI18n } from '../i18n';

export function StationSwitcher({
  station,
  busy = false,
  variant = 'inline',
  onSwitch,
}: {
  station: StationInfo | null;
  busy?: boolean;
  variant?: 'inline' | 'sidebar';
  onSwitch: (target: 'global' | 'cn') => void;
}) {
  const { t } = useI18n();
  if (!station || !station.can_switch) return null;

  const active: StationId = station.id;
  return (
    <div
      className={`station-switch ${variant === 'sidebar' ? 'station-switch--sidebar' : ''}`}
      role="group"
      aria-label="Station"
    >
      <button
        type="button"
        className={active === 'global' ? 'on' : ''}
        disabled={busy || active === 'global'}
        onClick={() => onSwitch('global')}
      >
        <span className="station-dot" aria-hidden />
        {t('station.global')}
      </button>
      <button
        type="button"
        className={active === 'cn' ? 'on' : ''}
        disabled={busy || active === 'cn'}
        onClick={() => onSwitch('cn')}
      >
        <span className="station-dot cn" aria-hidden />
        {t('station.cn')}
      </button>
    </div>
  );
}
