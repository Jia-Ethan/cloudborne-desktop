import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { UserMembershipInfo } from '../api';
import { useI18n } from '../i18n';
import {
  formatMembershipDiscount,
  getTierDisplayName,
  normalizeTierCode,
} from '../membership';
import { SongMountainBackdrop } from './SongMountainBackdrop';

export function MemberTierUpgradeModal({
  membership,
  onClose,
  onViewCard,
}: {
  membership: UserMembershipInfo;
  onClose: () => void;
  onViewCard: () => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh-CN';
  const code = normalizeTierCode(membership.current_tier.code);
  const tierName = getTierDisplayName(membership.current_tier, zh);
  const discount = formatMembershipDiscount(membership.current_tier.discount_percent, zh);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal cb-celebrate-modal cb-craft-surface"
        data-tier={code}
        role="dialog"
        aria-modal
        aria-label={t('member.celebrateTitle', { tier: tierName })}
      >
        <SongMountainBackdrop className="cbc-mcard__mountain" />
        <div className="cb-craft-surface__grain" aria-hidden />
        <div className="cb-celebrate-seal relative z-10" data-tier={code}>
          <span className="cb-celebrate-ripple" aria-hidden />
          <span className="cb-celebrate-emblem" data-tier={code} aria-hidden>
            <svg viewBox="0 0 24 24" className="size-6" fill="none">
              <path
                d="M12 2.5 21.5 12 12 21.5 2.5 12 12 2.5Z"
                stroke="currentColor"
                strokeWidth="1.35"
                fill="currentColor"
                fillOpacity="0.14"
              />
              <path
                d="M12 7.5 16.5 12 12 16.5 7.5 12 12 7.5Z"
                fill="currentColor"
                fillOpacity="0.88"
              />
            </svg>
          </span>
        </div>
        <div className="relative z-10 space-y-2">
          <div className="flex items-center justify-center gap-2">
            <h2 className="text-[22px] font-bold tracking-tight">
              {t('member.celebrateTitle', { tier: tierName })}
            </h2>
            {discount && (
              <span className="cb-tier-tag" data-tier={code}>
                {discount}
              </span>
            )}
          </div>
          <p className="text-[13.5px] leading-relaxed text-ink-2">
            {t('member.celebrateDesc', { tier: tierName })}
          </p>
        </div>
        <div className="relative z-10 mt-2 flex w-full gap-2">
          <button
            type="button"
            className="btn btn-primary flex-1"
            autoFocus
            onClick={() => {
              onClose();
              onViewCard();
            }}
          >
            {t('member.celebrateCta')}
          </button>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
