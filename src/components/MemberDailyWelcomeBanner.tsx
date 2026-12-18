import { useEffect, useRef, useState } from 'react';
import type { UserMembershipInfo } from '../api';
import { dollars } from '../format';
import { useI18n } from '../i18n';
import {
  getDailyWelcomeText,
  getTierDisplayName,
  isHighTierCode,
  isMembershipActive,
  normalizeTierCode,
} from '../membership';
import { ymd } from '../usage';
import { Icon } from './Icon';

function dismissKey(scopeKey: string, day: string): string {
  return `cloudborne.welcome.dismissed.${scopeKey}.${day}`;
}

export function MemberDailyWelcomeBanner({
  membership,
  scopeKey,
  suppress = false,
  onOpenMembership,
}: {
  membership: UserMembershipInfo | null;
  scopeKey: string;
  suppress?: boolean;
  onOpenMembership: () => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh-CN';
  const today = ymd(new Date());
  const storageKey = dismissKey(scopeKey, today);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  });
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setClosing(false);
    try {
      setDismissed(localStorage.getItem(storageKey) === '1');
    } catch {
      setDismissed(false);
    }
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [storageKey]);

  if (suppress || dismissed || !isMembershipActive(membership)) return null;
  const code = normalizeTierCode(membership.current_tier.code);
  if (!isHighTierCode(code)) return null;

  const tierName = getTierDisplayName(membership.current_tier, zh);
  const message = getDailyWelcomeText(code, tierName, zh, today);
  const saved = membership.member_savings_total_usd ?? 0;

  function dismiss() {
    setClosing(true);
    try {
      localStorage.setItem(storageKey, '1');
    } catch {
      /* ignore */
    }
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setDismissed(true);
    }, 280);
  }

  return (
    <div className={`cb-welcome-wrap ${closing ? 'is-closing' : ''}`}>
      <div>
        <div className="cb-welcome-banner cb-craft-surface" data-tier={code}>
          <div className="cb-craft-surface__grain" aria-hidden />
          <div className="cb-welcome-banner__left">
            <span className="cb-tier-tag cb-tier-tag--compact" data-tier={code}>
              {zh ? tierName : code}
            </span>
            <div className="cb-welcome-banner__text">
              <span>{message}</span>
              {saved >= 0.01 && (
                <small className="tabular-nums">
                  {t('member.savingsTotal')} {dollars(saved)}
                </small>
              )}
            </div>
          </div>
          <div className="cb-welcome-banner__actions">
            <button type="button" className="btn btn-quiet h-7 px-2.5 text-xs" onClick={onOpenMembership}>
              {t('member.viewPerks')}
            </button>
            <button
              type="button"
              className="icon-button"
              title={t('member.welcomeDismiss')}
              aria-label={t('member.welcomeDismiss')}
              onClick={dismiss}
            >
              <Icon name="close" className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
