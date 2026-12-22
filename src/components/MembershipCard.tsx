import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { api, errorText, type MembershipOverdraftStatus, type UserMembershipInfo } from '../api';
import { cny, dollars } from '../format';
import { useI18n } from '../i18n';
import {
  canDisplayMembershipCard,
  ceilGapCny,
  formatMembershipDiscount,
  getActiveCardDiscountPercent,
  getEffectiveUserPerks,
  getTierDisplayName,
  getTierPerks,
  normalizeTierCode,
  resolveDisplayMembership,
  tenureDays,
  TIER_TILT_PROFILES,
  tierRank,
  useCardTilt,
  type TierCode,
} from '../membership';
import { BrandMark } from './BrandMark';
import { shouldShowCreditReserve } from './CreditReserveCard';
import { Icon } from './Icon';
import { SongMountainBackdrop } from './SongMountainBackdrop';
import { attachMistCanvas, type MistCanvasController } from '../utils/mistCanvas';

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

export function MembershipCard({
  membership,
  userRole,
  canRecharge,
  onRecharge,
  onCreateKeyForGroup,
  onRefresh,
  onOverdraftUpdated,
  onSwitchToGlobal,
  onToast,
}: {
  membership: UserMembershipInfo | null;
  userRole?: string;
  canRecharge: boolean;
  onRecharge: () => void;
  onCreateKeyForGroup: (groupId: number) => void;
  onRefresh: () => void;
  onOverdraftUpdated?: (next: MembershipOverdraftStatus) => void;
  onSwitchToGlobal?: () => void;
  onToast?: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh-CN';
  const [previewCode, setPreviewCode] = useState<TierCode | null>(null);
  const [flipped, setFlipped] = useState(false);
  const [editingCap, setEditingCap] = useState(false);
  const [capInput, setCapInput] = useState('');
  const [savingOd, setSavingOd] = useState(false);
  const [savedOd, setSavedOd] = useState<{
    base: MembershipOverdraftStatus | null;
    next: MembershipOverdraftStatus;
  } | null>(null);
  const capInputRef = useRef<HTMLInputElement | null>(null);
  const rawOverdraft = membership?.overdraft ?? null;
  const overdraft = savedOd && savedOd.base === rawOverdraft ? savedOd.next : rawOverdraft;
  const latestOdRef = useRef<MembershipOverdraftStatus | null>(overdraft);
  latestOdRef.current = overdraft;

  const visible = canDisplayMembershipCard(membership, userRole);
  const resolved = useMemo(() => resolveDisplayMembership(membership, userRole), [membership, userRole]);
  const currentCode: TierCode = resolved.effectiveCode;
  const viewCode: TierCode = previewCode ?? currentCode;
  const isPreviewing = previewCode !== null && previewCode !== currentCode;
  const hasOverdraft = shouldShowCreditReserve(overdraft);
  const isLiveChargeLine = Boolean(visible && membership && !isPreviewing && viewCode === 'L3' && hasOverdraft);
  const isPreviewChargeLine = Boolean(visible && membership && isPreviewing && viewCode === 'L3' && currentCode !== 'L3');
  const canFlip = isLiveChargeLine || isPreviewChargeLine;
  const isFlipped = canFlip && flipped;
  const profile = TIER_TILT_PROFILES[viewCode];
  const tilt = useCardTilt({ ...profile, suppressTilt: isFlipped });
  const mistCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mistCtrlRef = useRef<MistCanvasController | null>(null);

  useEffect(() => {
    mistCtrlRef.current?.destroy();
    mistCtrlRef.current = null;
    if (visible && viewCode === 'L1' && mistCanvasRef.current) {
      mistCtrlRef.current = attachMistCanvas(mistCanvasRef.current);
    }
    return () => {
      mistCtrlRef.current?.destroy();
      mistCtrlRef.current = null;
    };
  }, [visible, viewCode]);

  const tiers = resolved.tiers;

  const hasMembership = Boolean(membership);
  const lastTierRef = useRef<string | null>(null);
  const keepFlipOnPreviewClearRef = useRef(false);
  useEffect(() => {
    if (previewCode === null && keepFlipOnPreviewClearRef.current) {
      keepFlipOnPreviewClearRef.current = false;
      setEditingCap(false);
      return;
    }
    setFlipped(false);
    setEditingCap(false);
  }, [previewCode]);
  useEffect(() => {
    if (!hasMembership) return;
    if (lastTierRef.current !== null && lastTierRef.current !== currentCode) {
      setFlipped(false);
      setEditingCap(false);
    }
    lastTierRef.current = currentCode;
  }, [hasMembership, currentCode]);
  useEffect(() => {
    if (!canFlip) {
      setFlipped(false);
      setEditingCap(false);
    }
  }, [canFlip]);

  if (!visible || !membership) return null;

  const graceHours = overdraft?.policy?.grace_hours ?? 72;
  const previewRatio = overdraft?.policy?.ratio_percent ?? 100;
  const previewCap = cny(overdraft?.policy?.default_cap_cny ?? 10000, true);

  const isFrozen = Boolean(overdraft && (overdraft.frozen || overdraft.auto_frozen));
  const isOverdue = Boolean(overdraft && overdraft.in_overdraft && !overdraft.in_grace_period);
  const isGrace = Boolean(overdraft && overdraft.in_overdraft && overdraft.in_grace_period);
  const isPaused = Boolean(overdraft && overdraft.enabled && overdraft.eligible && !isFrozen && !overdraft.user_enabled);
  const canConfigure = Boolean(overdraft && !overdraft.read_only && overdraft.enabled && overdraft.eligible && !isFrozen);
  const hasRealL3ChargeLine = Boolean(visible && membership && currentCode === 'L3' && hasOverdraft);
  const needsAttention = Boolean(hasRealL3ChargeLine && overdraft && (isFrozen || overdraft.in_overdraft || overdraft.total_due > 0));

  const odTone: 'danger' | 'warn' | 'muted' | 'gold' = isFrozen
    ? 'danger'
    : isOverdue || isGrace
      ? 'warn'
      : isPaused || !overdraft?.enabled
        ? 'muted'
        : 'gold';

  const odStatus = isFrozen
    ? t('wallet.credit.statusFrozen')
    : isOverdue
      ? t('wallet.credit.statusOverdue')
      : isGrace
        ? t('wallet.credit.statusGrace')
        : !overdraft?.enabled
          ? t('wallet.credit.statusDisabled')
          : isPaused
            ? t('wallet.credit.statusPaused')
            : t('wallet.credit.statusReady');

  const used = Math.max(0, overdraft?.principal_debt ?? 0);
  const denom = Math.max(used, overdraft?.effective_limit ?? 0, 0.01);
  const usedPct = (overdraft?.effective_limit ?? 0) > 0 || used > 0 ? Math.min(100, Math.round((used / denom) * 100)) : 0;
  const availablePct =
    !overdraft || isFrozen || overdraft.effective_limit <= 0
      ? 0
      : Math.max(
          0,
          Math.min(
            100,
            Math.round((Math.max(0, overdraft.available_credit) / Math.max(overdraft.effective_limit, 0.01)) * 100),
          ),
        );

  let odNote = t('wallet.credit.noteDefault', {
    hours: graceHours,
    fee: overdraft?.policy?.initial_fee_percent ?? 2,
  });
  if (overdraft) {
    if (isFrozen) {
      odNote = overdraft.freeze_reason
        ? t('wallet.credit.noteFrozenReason', { reason: overdraft.freeze_reason })
        : t('wallet.credit.noteFrozen');
    } else if (isOverdue) {
      const cutoff = formatDeadline(overdraft.cutoff_at, lang);
      odNote = cutoff ? t('wallet.credit.noteOverdueCutoff', { date: cutoff }) : t('wallet.credit.noteOverdue');
    } else if (isGrace) {
      const ends = formatDeadline(overdraft.grace_ends_at, lang);
      if (ends) odNote = t('wallet.credit.noteGrace', { date: ends });
    } else if (isPaused) {
      odNote = t('wallet.credit.notePaused');
    }
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    tilt.onPointerMove(e);
    if (mistCtrlRef.current && e.pointerType !== 'touch') {
      const r = e.currentTarget.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        mistCtrlRef.current.setPointer((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, !isFlipped);
      }
    }
  }

  function handlePointerLeave() {
    tilt.onPointerLeave();
    mistCtrlRef.current?.setPointer(0.72, 0.26, false);
  }

  function toggleFlip() {
    if (!canFlip) return;
    if (isFlipped) {
      setFlipped(false);
      setEditingCap(false);
    } else {
      setFlipped(true);
      handlePointerLeave();
    }
  }

  function openManageFromAlert() {
    if (isPreviewing) {
      keepFlipOnPreviewClearRef.current = true;
      setPreviewCode(null);
      setFlipped(true);
      handlePointerLeave();
      return;
    }
    toggleFlip();
  }

  function onFlipperClick(e: MouseEvent<HTMLDivElement>) {
    if (!canFlip) return;
    const el = e.target as HTMLElement | null;
    if (el?.closest('a, button, input, label, select, textarea, [role="switch"]')) return;
    if (window.getSelection?.()?.toString()) return;
    toggleFlip();
  }

  async function saveOverdraft(nextEnabled: boolean, nextCap: number | null) {
    if (savingOd) return;
    setSavingOd(true);
    try {
      const updated = await api.membershipUpdateOverdraft({ user_enabled: nextEnabled, user_self_cap: nextCap });
      if (updated) {
        latestOdRef.current = updated;
        setSavedOd({ base: rawOverdraft, next: updated });
        onOverdraftUpdated?.(updated);
      }
      setEditingCap(false);
      onRefresh();
      onToast?.(t('wallet.credit.saved'));
    } catch (e) {
      onToast?.(errorText(e, t('common.genericError')));
    } finally {
      setSavingOd(false);
    }
  }

  function handleSaveCap() {
    const current = latestOdRef.current;
    if (!current) return;
    if (capInputRef.current?.validity?.badInput) {
      onToast?.(t('wallet.credit.invalidCap'));
      return;
    }
    const trimmed = capInput.trim();
    if (!trimmed) {
      void saveOverdraft(current.user_enabled, null);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
      onToast?.(t('wallet.credit.invalidCap'));
      return;
    }
    void saveOverdraft(current.user_enabled, Math.round(parsed * 100) / 100);
  }

  const matchedViewTier = tiers.find((x) => normalizeTierCode(x.code) === viewCode);
  const viewTier = matchedViewTier ?? membership.current_tier;
  const viewPerks = !isPreviewing ? getEffectiveUserPerks(membership, userRole) : getTierPerks(viewTier);
  const heading = getTierDisplayName(matchedViewTier ?? { code: viewCode }, zh);
  const activeDiscountPct = !isPreviewing ? getActiveCardDiscountPercent(membership) : viewTier.discount_percent;
  const discountLabel = formatMembershipDiscount(activeDiscountPct, zh);
  const promoConc = isPreviewing
    ? (viewTier.promotion_concurrency_bonus ?? viewPerks.promotion_concurrency_bonus)
    : viewPerks.promotion_concurrency_bonus;
  const showChargeLineChip =
    viewCode === 'L3' && (isPreviewing ? true : Boolean(overdraft?.enabled && overdraft?.eligible));
  const specialBadgeText =
    !isPreviewing && resolved.specialBadge === 'admin'
      ? t('member.adminBadge')
      : !isPreviewing && resolved.specialBadge === 'vip'
        ? t('member.vipBadge')
        : !isPreviewing && resolved.specialBadge === 'partner'
          ? t('member.partnerBadge')
          : '';
  const specialNoteText =
    resolved.specialBadge === 'admin'
      ? t('member.specialNoteAdmin')
      : resolved.specialBadge === 'vip'
        ? t('member.specialNoteVip')
        : resolved.specialBadge === 'partner'
          ? t('member.specialNotePartner')
          : '';
  const savingsTotal = membership.member_savings_total_usd ?? 0;
  const savings30d = membership.member_savings_30d_usd ?? 0;
  const days = tenureDays(membership.member_since);
  const sinceDate = membership.member_since ? new Date(membership.member_since).toLocaleDateString(lang) : '';

  const effectiveNextTier = membership.eligible ? membership.next_tier : null;
  const nextGap = effectiveNextTier
    ? ceilGapCny(effectiveNextTier.min_recharge_cny, membership.qualified_recharge_total)
    : 0;
  const nextPct = effectiveNextTier
    ? Math.min(
        nextGap > 0 ? 99 : 100,
        Math.floor((membership.qualified_recharge_total / Math.max(1, effectiveNextTier.min_recharge_cny)) * 100),
      )
    : 100;
  const tierGroups = (membership.tier_exclusive_groups ?? []).filter(
    (g) => g.min_membership_tier === viewCode,
  );

  return (
    <section className="card p-5">
      <div className="cbc-mcard-stage">
        <div
          className={`cbc-mcard-tilt ${tilt.tilting && !isFlipped ? 'is-tilting' : ''} ${isFlipped ? 'is-flipped' : ''} ${canFlip ? 'is-flippable' : ''}`}
          style={tilt.style}
          onPointerEnter={handlePointerMove}
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          onPointerCancel={handlePointerLeave}
        >
          <div className={`cbc-mcard-flipper ${isFlipped ? 'is-flipped' : ''}`} onClick={onFlipperClick}>
            <div
              key={viewCode}
              className={`cbc-mcard cbc-mcard--front cb-craft-surface cb-craft-settle ${tilt.tilting && !isFlipped ? 'is-tilting' : ''}`}
              data-tier={viewCode}
              aria-hidden={isFlipped || undefined}
              inert={isFlipped || undefined}
            >
              <SongMountainBackdrop className="cbc-mcard__mountain" />
              {viewCode === 'L0' && (
                <>
                  <div className="cb-craft-surface__stone-cloud" aria-hidden />
                  <div className="cb-craft-surface__stone-bump cb-craft-surface__stone-bump--tl" aria-hidden />
                  <div className="cb-craft-surface__stone-bump cb-craft-surface__stone-bump--br" aria-hidden />
                  <div className="cb-craft-surface__grain" aria-hidden />
                  <div className="cb-craft-surface__stone-lambert" aria-hidden />
                  <div className="cb-craft-surface__stone-mica" aria-hidden />
                  <div className="cb-craft-surface__stone-bevel" aria-hidden />
                </>
              )}
              {viewCode === 'L1' && (
                <>
                  <div className="cb-craft-surface__grain" aria-hidden />
                  <canvas ref={mistCanvasRef} className="cb-craft-surface__mist-canvas" aria-hidden />
                  <div className="cb-craft-surface__mist-valley" aria-hidden />
                  <div className="cb-craft-surface__mist-clearing-glow" aria-hidden />
                </>
              )}
              {viewCode === 'L2' && (
                <>
                  <div className="cb-craft-surface__cloth-base" aria-hidden />
                  <div className="cb-craft-surface__cloth-slub" aria-hidden />
                  <div className="cb-craft-surface__drape" aria-hidden />
                  <div className="cb-craft-surface__cloth-warp" aria-hidden />
                  <div className="cb-craft-surface__cloth-weft" aria-hidden />
                  <div className="cb-craft-surface__jacquard" aria-hidden />
                  <div className="cb-craft-surface__fiber" aria-hidden />
                  <div className="cb-craft-surface__cloth-rim" aria-hidden />
                  <div className="cb-textile-frame" aria-hidden />
                </>
              )}
              {viewCode === 'L3' && (
                <>
                  <div className="cb-craft-surface__grain" aria-hidden />
                  <div className="cb-craft-surface__jade-deep" aria-hidden />
                  <div className="cb-craft-surface__jade-mid" aria-hidden />
                  <div className="cb-craft-surface__jade-sss" aria-hidden />
                  <div className="cb-craft-surface__jade-veins cb-craft-surface__jade-veins--base" aria-hidden />
                  <div className="cb-craft-surface__jade-veins cb-craft-surface__jade-veins--lit" aria-hidden />
                  <div className="cbc-mcard__mote-field cbc-mcard__mote-field--deep" aria-hidden>
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <span key={`d${n}`} className={`cbc-mcard__mote cbc-mcard__mote--d${n}`} />
                    ))}
                  </div>
                  <div className="cbc-mcard__mote-field cbc-mcard__mote-field--near cbc-mcard__mote-field--lit" aria-hidden>
                    {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                      <span key={`n${n}`} className={`cbc-mcard__mote cbc-mcard__mote--n${n}`} />
                    ))}
                  </div>
                  <div className="cb-craft-surface__jade-luster" aria-hidden />
                  <div className="cb-craft-surface__jade-edge-bleed" aria-hidden />
                  <div className="cb-centurion-frame" aria-hidden />
                  <div className="cb-craft-surface__trace" aria-hidden />
                  <div className="cb-craft-surface__rim" aria-hidden />
                </>
              )}

          <div className="cbc-mcard__top">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="cbc-mcard__eyebrow">{t('member.brand')}</span>
                {isPreviewing && (
                  <span className="rounded-full bg-black/15 px-2 py-0.5 text-[10.5px] font-semibold">
                    {t('member.previewing')}
                  </span>
                )}
              </div>
              <div className="cbc-mcard__title-row">
                <h2 className="cbc-mcard__tier">{heading}</h2>
                {specialBadgeText && <span className="cbc-mcard__disc-chip">{specialBadgeText}</span>}
                {discountLabel && <span className="cbc-mcard__disc-chip">{discountLabel}</span>}
                {viewCode !== 'L0' && (isPreviewing || membership.eligible) && (
                  <span className="cbc-mcard__disc-chip">{t('member.permanent')}</span>
                )}
              </div>
              {!isPreviewing && days && sinceDate && (
                <p className="cbc-mcard__tenure">
                  {t('member.tenureSince', { date: sinceDate, days })}
                </p>
              )}
            </div>

            <div className="cbc-mcard__right-top">
              {isPreviewing ? (
                <button
                  type="button"
                  className="cbc-mcard__action-btn"
                  onClick={() => setPreviewCode(null)}
                >
                  {t('member.backCurrent')}
                </button>
              ) : (
                canRecharge && (
                  <button type="button" className="cbc-mcard__action-btn" onClick={onRecharge}>
                    {t('member.goRecharge')}
                  </button>
                )
              )}
            </div>
          </div>

          <div className="cbc-mcard__value-band">
            {!isPreviewing && savingsTotal >= 0.01 ? (
              <div>
                <div className="text-[11px] opacity-70">{t('member.savingsTotal')}</div>
                <div className="mt-0.5 flex items-baseline gap-2.5">
                  <strong className="cbc-mcard__savings-num cb-land">{dollars(savingsTotal)}</strong>
                  {savings30d >= 0.01 && (
                    <span className="text-[12px] opacity-80">
                      {t('member.savings30d', { amount: dollars(savings30d) })}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="cbc-mcard__perks-row">
                <span className="cbc-mcard__perk-chip">
                  {t('member.perkHistory', { days: viewPerks.usage_history_days })}
                </span>
                <span className="cbc-mcard__perk-chip">
                  {t('member.perkPats', { n: viewPerks.max_agent_pats })}
                </span>
                {viewPerks.max_webhook_channels > 0 && (
                  <span className="cbc-mcard__perk-chip">
                    {t('member.perkWebhooks', { n: viewPerks.max_webhook_channels })}
                  </span>
                )}
                {viewPerks.usage_export_csv && (
                  <span className="cbc-mcard__perk-chip">{t('member.perkCsv')}</span>
                )}
                {viewPerks.monthly_statement_export && (
                  <span className="cbc-mcard__perk-chip">{t('member.perkStatement')}</span>
                )}
                {showChargeLineChip && (
                  <span className="cbc-mcard__perk-chip">{t('member.perkCreditReserve')}</span>
                )}
                {promoConc > 0 && (
                  <span className="cbc-mcard__perk-chip">
                    {t('member.perkPromoConc', { n: promoConc })}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="cbc-mcard__footer">
            <div className="cbc-mcard__spec">
              <span className="cbc-mcard__spec-label">{t('member.qualifiedRecharge')}</span>
              <span className="cbc-mcard__spec-val">{cny(membership.qualified_recharge_total, true)}</span>
            </div>
            <div className="cbc-mcard__spec">
              <span className="cbc-mcard__spec-label">{t('member.concurrency')}</span>
              <span className="cbc-mcard__spec-val">
                {membership.concurrency <= 0 ? '∞' : membership.concurrency}
                {membership.auto_concurrency_granted > 0 && (
                  <small className="ml-1.5 text-[11px] font-normal opacity-75">
                    {t('member.autoGranted', { n: membership.auto_concurrency_granted })}
                  </small>
                )}
              </span>
            </div>
            {canFlip ? (
              <button
                type="button"
                className="cbc-mcard__spec cbc-mcard__spec--charge"
                data-tone={isLiveChargeLine ? odTone : 'gold'}
                aria-pressed={isFlipped}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFlip();
                }}
              >
                <span className="cbc-mcard__charge-head">
                  <span className="cbc-mcard__spec-label">
                    {isLiveChargeLine && overdraft && overdraft.total_due > 0
                      ? t('wallet.credit.due')
                      : t('wallet.credit.title')}
                  </span>
                  <span className="cbc-mcard__charge-pill">
                    <span className="cbc-mcard__charge-dot" aria-hidden />
                    {isLiveChargeLine ? odStatus : t('wallet.credit.previewBadge')}
                  </span>
                  <span className="cbc-mcard__flip-cue" aria-hidden>
                    {isLiveChargeLine ? t('wallet.credit.flipToManage') : t('wallet.credit.flipToPreview')} ↻
                  </span>
                </span>
                <span className="cbc-mcard__spec-val cbc-mcard__charge-val">
                  {isLiveChargeLine && overdraft
                    ? dollars(Math.max(0, overdraft.total_due > 0 ? overdraft.total_due : overdraft.available_credit))
                    : t('wallet.credit.previewValue', { hours: graceHours })}
                </span>
              </button>
            ) : (
              <div className="cbc-mcard__spec">
                <span className="cbc-mcard__spec-label">{t('member.perksMatrix')}</span>
                <span className="cbc-mcard__spec-val text-[13px]">
                  {t('member.perkEmails', { n: viewPerks.max_notify_emails })} · {t('member.perkHistory', { days: viewPerks.usage_history_days })}
                </span>
              </div>
            )}
          </div>
            </div>

            {canFlip && (
              <div
                className="cbc-mcard cbc-mcard--back cb-craft-surface"
                data-tier="L3"
                data-tone={isLiveChargeLine ? odTone : 'gold'}
                aria-hidden={!isFlipped || undefined}
                inert={!isFlipped || undefined}
              >
                <div className="cb-craft-surface__jade-deep cbc-mcard-back__jade-deep" aria-hidden />
                <div className="cb-craft-surface__jade-veins cb-craft-surface__jade-veins--base cbc-mcard-back__veins-base" aria-hidden />
                <div className="cb-craft-surface__jade-veins cb-craft-surface__jade-veins--lit cbc-mcard-back__veins-lit" aria-hidden />
                <div className="cb-craft-surface__rim cbc-mcard-back__rim" aria-hidden />
                <div className="cb-centurion-frame opacity-55" aria-hidden />

                <div className="cbc-mcard-back__stripe">
                  <button
                    type="button"
                    className="cbc-mcard-back__return"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFlip();
                    }}
                  >
                    ← {t('wallet.credit.flipBack')}
                  </button>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="cb-tier-tag cb-tier-tag--compact" data-tier="L3">L3</span>
                    <strong className="truncate text-[13.5px] font-bold text-[#faf0dc]">
                      {isLiveChargeLine ? t('wallet.credit.title') : t('wallet.credit.previewTitle')}
                    </strong>
                    <span className="cbc-mcard-back__pill">
                      {isLiveChargeLine ? odStatus : t('wallet.credit.previewBadge')}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {isLiveChargeLine && overdraft ? (
                      <>
                        {overdraft.read_only && onSwitchToGlobal && (
                          <button type="button" className="cbc-mcard-back__link" onClick={onSwitchToGlobal}>
                            {t('wallet.credit.manageOnGlobal')} ↗
                          </button>
                        )}
                        {canConfigure && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={overdraft.user_enabled}
                            aria-label={t('wallet.credit.toggle')}
                            className="cbc-mcard-back__switch"
                            disabled={savingOd}
                            onClick={() => {
                              const current = latestOdRef.current;
                              if (current) void saveOverdraft(!current.user_enabled, current.user_self_cap);
                            }}
                          />
                        )}
                      </>
                    ) : null}
                  </div>
                </div>

                <div className="cbc-mcard-back__body">
                  <div className="flex items-center justify-between gap-2">
                    <span className="cbc-mcard-back__tagline">
                      VALID FOR API CONTINUITY · {graceHours}H GRACE
                    </span>
                    {isLiveChargeLine && (
                      <span className="cbc-mcard-back__usage tabular-nums">
                        {t('wallet.credit.usedSummary', { amount: dollars(used), pct: usedPct })}
                      </span>
                    )}
                  </div>

                  {isLiveChargeLine && overdraft ? (
                    <>
                      <div className="cbc-mcard-back__grid">
                        <div className="cbc-mcard-back__stat">
                          <span>{t('wallet.credit.available')}</span>
                          <strong className="tabular-nums">{dollars(Math.max(0, overdraft.available_credit))}</strong>
                        </div>
                        <div className="cbc-mcard-back__stat">
                          <span>
                            {t('wallet.credit.limit')}
                            {overdraft.user_self_cap !== null && overdraft.user_self_cap !== undefined && (
                              <em> · {t('wallet.credit.selfCapped')}</em>
                            )}
                          </span>
                          <strong className="tabular-nums">{dollars(Math.max(0, overdraft.effective_limit))}</strong>
                          {overdraft.snapshot_week_start && (
                            <small className="tabular-nums">
                              {t('wallet.credit.weeklyBase', { amount: dollars(Math.max(0, overdraft.weekly_paid_spend)) })}
                            </small>
                          )}
                        </div>
                        <div className="cbc-mcard-back__stat">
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

                      <div
                        className="cbc-mcard-back__bar"
                        role="progressbar"
                        aria-valuenow={availablePct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={t('wallet.credit.availableBarLabel', { pct: availablePct })}
                        title={t('wallet.credit.availableBarLabel', { pct: availablePct })}
                      >
                        <div className="cbc-mcard-back__bar-fill" style={{ width: `${availablePct}%` }} />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="cbc-mcard-back__note">{odNote}</p>
                        <div className="flex shrink-0 items-center gap-3">
                          {canConfigure && overdraft.user_enabled && !editingCap && (
                            <button
                              type="button"
                              className="cbc-mcard-back__link"
                              disabled={savingOd}
                              onClick={() => {
                                const current = latestOdRef.current;
                                setCapInput(current?.user_self_cap !== null && current?.user_self_cap !== undefined ? String(current.user_self_cap) : '');
                                setEditingCap(true);
                              }}
                            >
                              {t('wallet.credit.setCap')}
                            </button>
                          )}
                          {overdraft.total_due > 0 && canRecharge && (
                            <button type="button" className="cbc-mcard-back__repay" onClick={onRecharge}>
                              {t('wallet.credit.repayNow')}
                            </button>
                          )}
                        </div>
                      </div>

                      {canConfigure && overdraft.user_enabled && editingCap && (
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-[#f0d498]/75">$</span>
                          <input
                            ref={capInputRef}
                            type="number"
                            min="0"
                            max="1000000"
                            step="0.01"
                            className="cbc-mcard-back__cap-input tabular-nums"
                            placeholder={t('wallet.credit.capPlaceholder', { base: dollars(Math.max(0, overdraft.base_limit)) })}
                            value={capInput}
                            onChange={(e) => setCapInput(e.target.value)}
                          />
                          <button type="button" className="cbc-mcard-back__cap-save" disabled={savingOd} onClick={handleSaveCap}>
                            {t('wallet.credit.save')}
                          </button>
                          <button type="button" className="cbc-mcard-back__cap-cancel" disabled={savingOd} onClick={() => setEditingCap(false)}>
                            {t('common.cancel')}
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="cbc-mcard-back__grid">
                        <div className="cbc-mcard-back__stat">
                          <span>{t('wallet.credit.limit')}</span>
                          <strong>{t('wallet.credit.previewLimitVal', { ratio: previewRatio })}</strong>
                          <small>{t('wallet.credit.previewLimitSub', { cap: previewCap })}</small>
                        </div>
                        <div className="cbc-mcard-back__stat">
                          <span>{t('wallet.credit.previewGraceLabel')}</span>
                          <strong>{t('wallet.credit.previewGraceVal', { hours: graceHours })}</strong>
                          <small>{t('wallet.credit.previewGraceSub')}</small>
                        </div>
                        <div className="cbc-mcard-back__stat">
                          <span>{t('wallet.credit.previewControlLabel')}</span>
                          <strong>{t('wallet.credit.previewControlVal')}</strong>
                          <small>{t('wallet.credit.previewControlSub')}</small>
                        </div>
                      </div>
                      <div className="cbc-mcard-back__bar" aria-hidden>
                        <div className="cbc-mcard-back__bar-fill" style={{ width: '100%', opacity: 0.34 }} />
                      </div>
                      <p className="cbc-mcard-back__note">{odNote}</p>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {needsAttention && overdraft && (
          <div className="cbc-mcard-alert" data-tone={odTone} role="status">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <span className="cbc-mcard-alert__pill">{odStatus}</span>
              {overdraft.total_due > 0 && (
                <strong className="text-[12.5px] font-bold tabular-nums">
                  {t('wallet.credit.homeDue', { amount: dollars(overdraft.total_due) })}
                </strong>
              )}
              <span className="text-[12px] opacity-90">{odNote}</span>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <button type="button" className="cbc-mcard-alert__link" onClick={openManageFromAlert}>
                {isFlipped && !isPreviewing ? t('wallet.credit.flipBack') : t('wallet.credit.flipToManage')}
              </button>
              {overdraft.total_due > 0 && canRecharge && (
                <button type="button" className="btn btn-primary h-7 px-2.5 text-[11.5px]" onClick={onRecharge}>
                  {t('wallet.credit.repayNow')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Progress to next tier (retail progression only) or special identity status */}
      {membership.eligible ? (
        <div className="mt-4 space-y-2">
          <div className="flex items-center justify-between gap-2 text-[13px]">
            <span className="font-medium text-ink">
              {effectiveNextTier
                ? t('member.nextTierNeed', {
                    amount: cny(nextGap, true),
                    tier: getTierDisplayName(effectiveNextTier, zh),
                  })
                : t('member.topTierReached')}
            </span>
            {effectiveNextTier && <span className="tabular-nums text-ink-2">{nextPct}%</span>}
          </div>
          <div className="cb-tier-bar h-2">
            <div className="cb-tier-bar__fill" data-tier={currentCode} style={{ width: `${nextPct}%` }} />
          </div>
        </div>
      ) : (
        specialNoteText && <p className="mt-3.5 text-[12.5px] font-medium text-ink-2">{specialNoteText}</p>
      )}

      {/* 4-Color Micro-Material Swatch Ladder */}
      {tiers.length > 0 && (
        <div className="cbc-ladder" role="tablist" aria-label={t('member.perksMatrix')}>
          {tiers.map((tier) => {
            const tc = normalizeTierCode(tier.code);
            const selected = viewCode === tc;
            const isCurrent = currentCode === tc;
            const unlocked = resolved.unlockAllPreviews || tierRank(currentCode) >= tierRank(tc);
            const gap = ceilGapCny(tier.min_recharge_cny, membership.qualified_recharge_total);
            const tileDiscPct = isCurrent ? getActiveCardDiscountPercent(membership) : tier.discount_percent;
            const disc = formatMembershipDiscount(tileDiscPct, zh);
            return (
              <button
                key={tc}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`cbc-ladder-tile ${selected ? 'is-selected' : ''}`}
                data-tier={tc}
                onClick={() => setPreviewCode(tc === currentCode ? null : tc)}
              >
                <div className="flex items-center justify-between gap-1">
                  <b className="text-[13.5px] font-semibold">{getTierDisplayName(tier, zh)}</b>
                  <span className="cb-tier-tag cb-tier-tag--compact" data-tier={tc}>
                    {isCurrent
                      ? t('member.currentChip')
                      : !membership.eligible
                        ? t('member.previewChip')
                        : unlocked
                          ? t('member.unlockedChip')
                          : t('member.needChip', { amount: cny(gap, true) })}
                  </span>
                </div>
                <span className="text-[12px] text-ink-2 tabular-nums">
                  {isCurrent && !membership.eligible
                    ? disc || (resolved.specialBadge === 'admin'
                        ? t('member.adminBadge')
                        : resolved.specialBadge === 'vip'
                          ? t('member.vipBadge')
                          : resolved.specialBadge === 'partner'
                            ? t('member.partnerBadge')
                            : '¥0')
                    : `${tier.min_recharge_cny > 0 ? cny(tier.min_recharge_cny, true) : '¥0'}${disc ? ` · ${disc}` : ''}`}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Single-row Exclusive Channels synchronized with active/previewed tier */}
      {tierGroups.length > 0 && (
        <div className="cbc-exclusive-strip">
          <span className="text-[12px] font-semibold text-ink-3">{t('member.exclusiveChannels')}</span>
          {tierGroups.map((g) => (
            <button
              key={g.id}
              type="button"
              className={`cbc-exclusive-chip ${g.unlocked ? '' : 'locked'}`}
              title={g.description || undefined}
              onClick={() => (g.unlocked ? onCreateKeyForGroup(g.id) : canRecharge ? onRecharge() : undefined)}
            >
              {!g.unlocked && <Icon name="lock" className="size-3 text-ink-3" />}
              <BrandMark platform={g.platform} />
              <span>{g.name}</span>
              <span className="text-[11px] text-ink-3 tabular-nums">×{g.rate_multiplier}</span>
            </button>
          ))}
        </div>
      )}

    </section>
  );
}
