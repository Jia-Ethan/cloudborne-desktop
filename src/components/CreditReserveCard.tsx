import { useEffect, useState } from 'react';
import { api, errorText, type MembershipOverdraftStatus } from '../api';
import { dollars } from '../format';
import { useI18n } from '../i18n';

export function shouldShowCreditReserve(overdraft: MembershipOverdraftStatus | null | undefined): overdraft is MembershipOverdraftStatus {
  if (!overdraft) return false;
  return Boolean(
    overdraft.enabled ||
      overdraft.principal_debt > 0 ||
      overdraft.accrued_fee > 0 ||
      overdraft.frozen ||
      overdraft.auto_frozen,
  );
}

function formatDeadline(iso: string | null | undefined, lang: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleString(lang, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function CreditReserveCard({
  overdraft,
  onUpdated,
  onSwitchToGlobal,
  onToast,
}: {
  overdraft: MembershipOverdraftStatus;
  onUpdated: () => Promise<void> | void;
  onSwitchToGlobal?: () => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const [editingCap, setEditingCap] = useState(false);
  const [capInput, setCapInput] = useState(
    overdraft.user_self_cap !== null && overdraft.user_self_cap !== undefined ? String(overdraft.user_self_cap) : '',
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCapInput(
      overdraft.user_self_cap !== null && overdraft.user_self_cap !== undefined ? String(overdraft.user_self_cap) : '',
    );
  }, [overdraft.user_self_cap]);

  const isFrozen = overdraft.frozen || overdraft.auto_frozen;
  const isOverdue = overdraft.in_overdraft && !overdraft.in_grace_period;
  const isPaused = overdraft.enabled && overdraft.eligible && !isFrozen && !overdraft.user_enabled;
  const canConfigure = !overdraft.read_only && overdraft.enabled && overdraft.eligible && !isFrozen;

  const tone: 'danger' | 'warn' | 'muted' | 'gold' = isFrozen
    ? 'danger'
    : isOverdue
      ? 'warn'
      : isPaused || !overdraft.enabled
        ? 'muted'
        : 'gold';

  const statusLabel = isFrozen
    ? t('wallet.credit.statusFrozen')
    : isOverdue
      ? t('wallet.credit.statusOverdue')
      : overdraft.in_overdraft && overdraft.in_grace_period
        ? t('wallet.credit.statusGrace')
        : !overdraft.enabled
          ? t('wallet.credit.statusDisabled')
          : isPaused
            ? t('wallet.credit.statusPaused')
            : t('wallet.credit.statusReady');

  const used = Math.max(0, overdraft.principal_debt);
  const denom = Math.max(used, overdraft.effective_limit, 0.01);
  const usedPct = overdraft.effective_limit > 0 || used > 0 ? Math.min(100, Math.round((used / denom) * 100)) : 0;

  const graceEnds = formatDeadline(overdraft.grace_ends_at, lang);
  const cutoffAt = formatDeadline(overdraft.cutoff_at, lang);

  let note = t('wallet.credit.noteDefault', {
    hours: overdraft.policy?.grace_hours ?? 72,
    fee: overdraft.policy?.initial_fee_percent ?? 2,
  });
  if (isFrozen) {
    note = overdraft.freeze_reason
      ? t('wallet.credit.noteFrozenReason', { reason: overdraft.freeze_reason })
      : t('wallet.credit.noteFrozen');
  } else if (isOverdue) {
    note = cutoffAt
      ? t('wallet.credit.noteOverdueCutoff', { date: cutoffAt })
      : t('wallet.credit.noteOverdue');
  } else if (overdraft.in_overdraft && overdraft.in_grace_period && graceEnds) {
    note = t('wallet.credit.noteGrace', { date: graceEnds });
  } else if (isPaused) {
    note = t('wallet.credit.notePaused');
  }

  async function save(nextEnabled: boolean, nextCap: number | null) {
    if (saving) return;
    setSaving(true);
    try {
      await api.membershipUpdateOverdraft({ user_enabled: nextEnabled, user_self_cap: nextCap });
      setEditingCap(false);
      await Promise.resolve(onUpdated());
      onToast(t('wallet.credit.saved'));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setSaving(false);
    }
  }

  function handleSaveCap() {
    const trimmed = capInput.trim();
    if (!trimmed) {
      void save(overdraft.user_enabled, null);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
      onToast(t('wallet.credit.invalidCap'));
      return;
    }
    void save(overdraft.user_enabled, Math.round(parsed * 100) / 100);
  }

  return (
    <section className="cb-credit-reserve" data-tone={tone} aria-label={t('wallet.credit.title')}>
      <div className="cb-credit-reserve__head">
        <div className="flex min-w-0 items-center gap-2">
          <span className="cb-tier-tag cb-tier-tag--compact" data-tier="L3">L3</span>
          <h3 className="cb-credit-reserve__title">{t('wallet.credit.title')}</h3>
          <span className="cb-credit-reserve__pill">{statusLabel}</span>
        </div>
        <div className="flex items-center gap-2">
          {overdraft.read_only && onSwitchToGlobal && (
            <button type="button" className="cb-credit-reserve__link" onClick={onSwitchToGlobal}>
              {t('wallet.credit.manageOnGlobal')}
            </button>
          )}
          {canConfigure && (
            <button
              type="button"
              className="cb-credit-reserve__link"
              disabled={saving}
              onClick={() => void save(!overdraft.user_enabled, overdraft.user_self_cap)}
            >
              {overdraft.user_enabled ? t('wallet.credit.pause') : t('wallet.credit.enable')}
            </button>
          )}
        </div>
      </div>

      <div className="cb-credit-reserve__grid">
        <div className="cb-credit-reserve__stat">
          <span>{t('wallet.credit.available')}</span>
          <strong className="tabular-nums">{dollars(Math.max(0, overdraft.available_credit))}</strong>
        </div>
        <div className="cb-credit-reserve__stat">
          <span>
            {t('wallet.credit.limit')}
            {overdraft.user_self_cap !== null && overdraft.user_self_cap !== undefined && (
              <em> · {t('wallet.credit.selfCapped')}</em>
            )}
          </span>
          <strong className="tabular-nums">{dollars(Math.max(0, overdraft.effective_limit))}</strong>
        </div>
        <div className="cb-credit-reserve__stat">
          <span>{t('wallet.credit.due')}</span>
          <strong className={`tabular-nums ${overdraft.total_due > 0 ? 'is-due' : ''}`}>
            {dollars(Math.max(0, overdraft.total_due))}
          </strong>
          {overdraft.accrued_fee > 0 && (
            <small className="tabular-nums">
              {t('wallet.credit.includesFee', { fee: dollars(overdraft.accrued_fee) })}
            </small>
          )}
        </div>
      </div>

      <div className="cb-credit-reserve__bar" role="progressbar" aria-valuenow={usedPct} aria-valuemin={0} aria-valuemax={100}>
        <div className="cb-credit-reserve__bar-fill" style={{ width: `${usedPct}%` }} />
      </div>

      <div className="cb-credit-reserve__foot">
        <p className="cb-credit-reserve__note">{note}</p>
        {canConfigure && overdraft.user_enabled && !editingCap && (
          <button
            type="button"
            className="cb-credit-reserve__link shrink-0"
            disabled={saving}
            onClick={() => setEditingCap(true)}
          >
            {t('wallet.credit.setCap')}
          </button>
        )}
      </div>

      {canConfigure && overdraft.user_enabled && editingCap && (
        <div className="cb-credit-reserve__cap-row">
          <input
            type="number"
            min="0"
            max="1000000"
            step="10"
            className="field h-8 flex-1 text-xs tabular-nums"
            placeholder={t('wallet.credit.capPlaceholder', { base: dollars(Math.max(0, overdraft.base_limit)) })}
            value={capInput}
            onChange={(e) => setCapInput(e.target.value)}
          />
          <button type="button" className="btn btn-primary h-8 px-3 text-xs" disabled={saving} onClick={handleSaveCap}>
            {t('wallet.credit.save')}
          </button>
          <button
            type="button"
            className="btn btn-quiet h-8 px-2.5 text-xs"
            disabled={saving}
            onClick={() => {
              setCapInput(overdraft.user_self_cap !== null && overdraft.user_self_cap !== undefined ? String(overdraft.user_self_cap) : '');
              setEditingCap(false);
            }}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}
    </section>
  );
}
