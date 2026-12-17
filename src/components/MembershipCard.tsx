import { useMemo, useState } from 'react';
import type { UserMembershipInfo } from '../api';
import { cny, dollars } from '../format';
import { useI18n } from '../i18n';
import {
  ceilGapCny,
  formatMembershipDiscount,
  getEffectiveMemberIdentity,
  getTierDisplayName,
  getTierPerks,
  getTierSealChar,
  isMembershipActive,
  normalizeTierCode,
  tenureDays,
  tierRank,
  useCardTilt,
  type TierCode,
} from '../membership';
import { BrandMark } from './BrandMark';
import { Icon } from './Icon';
import { MemberIdentityModal } from './MemberIdentityModal';
import { MemberSeal } from './MemberSeal';
import { SongMountainBackdrop } from './SongMountainBackdrop';

export function MembershipCard({
  membership,
  canRecharge,
  onRecharge,
  onCreateKeyForGroup,
  onIdentityUpdated,
}: {
  membership: UserMembershipInfo | null;
  canRecharge: boolean;
  onRecharge: () => void;
  onCreateKeyForGroup: (groupId: number) => void;
  onIdentityUpdated: () => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh-CN';
  const [previewCode, setPreviewCode] = useState<TierCode | null>(null);
  const [editingIdentity, setEditingIdentity] = useState(false);
  const tilt = useCardTilt(4.0);

  const active = isMembershipActive(membership);
  const currentCode: TierCode = normalizeTierCode(membership?.current_tier?.code);
  const viewCode: TierCode = previewCode ?? currentCode;
  const isPreviewing = previewCode !== null && previewCode !== currentCode;

  const tiers = useMemo(
    () => [...(membership?.tiers ?? [])].sort((a, b) => a.min_recharge_cny - b.min_recharge_cny),
    [membership],
  );

  if (!active || !membership) return null;

  const viewTier = tiers.find((x) => normalizeTierCode(x.code) === viewCode) ?? membership.current_tier;
  const viewPerks = getTierPerks(viewTier);
  const identity = getEffectiveMemberIdentity(membership, zh);
  const heading = isPreviewing ? getTierDisplayName(viewTier, zh) : identity.displayName;
  const sealChar = isPreviewing ? getTierSealChar(viewCode, zh) : identity.sealChar;
  const discountLabel = formatMembershipDiscount(viewTier.discount_percent, zh);
  const savingsTotal = membership.member_savings_total_usd ?? 0;
  const savings30d = membership.member_savings_30d_usd ?? 0;
  const days = tenureDays(membership.member_since);
  const sinceDate = membership.member_since ? new Date(membership.member_since).toLocaleDateString(lang) : '';

  const nextGap = membership.next_tier
    ? ceilGapCny(membership.next_tier.min_recharge_cny, membership.qualified_recharge_total)
    : 0;
  const nextPct = membership.next_tier
    ? Math.min(
        nextGap > 0 ? 99 : 100,
        Math.floor((membership.qualified_recharge_total / Math.max(1, membership.next_tier.min_recharge_cny)) * 100),
      )
    : 100;

  const canCustomize = currentCode === 'L2' || currentCode === 'L3';
  const tierGroups = (membership.tier_exclusive_groups ?? []).filter(
    (g) => g.min_membership_tier === viewCode,
  );

  return (
    <section className="card p-5">
      <div className="cbc-mcard-stage">
        <div
          key={viewCode}
          className="cbc-mcard cb-craft-surface cb-craft-settle"
          data-tier={viewCode}
          style={tilt.style}
          onPointerMove={tilt.onPointerMove}
          onPointerLeave={tilt.onPointerLeave}
          onPointerCancel={tilt.onPointerLeave}
        >
          <SongMountainBackdrop className="cbc-mcard__mountain" />
          <div className="cb-craft-surface__craft" aria-hidden />
          <div className="cb-craft-surface__grain" aria-hidden />
          <div className="cb-craft-surface__sheen" aria-hidden />
          {(viewCode === 'L2' || viewCode === 'L3') && <div className="cb-craft-surface__foil" aria-hidden />}
          {viewCode === 'L3' && <div className="cb-centurion-frame" aria-hidden />}
          {viewCode === 'L3' && <div className="cb-craft-surface__trace" aria-hidden />}
          <div className="cb-craft-surface__rim" aria-hidden />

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
                {discountLabel && <span className="cbc-mcard__disc-chip">{discountLabel}</span>}
                {viewCode !== 'L0' && <span className="cbc-mcard__disc-chip">{t('member.permanent')}</span>}
              </div>
              {!isPreviewing && days && sinceDate && (
                <p className="cbc-mcard__tenure">
                  {t('member.tenureSince', { date: sinceDate, days })}
                </p>
              )}
            </div>

            <div className="cbc-mcard__right-top">
              <MemberSeal tier={viewCode} label={sealChar} size="md" variant="card" />
              {isPreviewing ? (
                <button
                  type="button"
                  className="cbc-mcard__action-btn"
                  onClick={() => setPreviewCode(null)}
                >
                  {t('member.backCurrent')}
                </button>
              ) : (
                <>
                  {canCustomize && (
                    <button
                      type="button"
                      className="cbc-mcard__action-btn"
                      onClick={() => setEditingIdentity(true)}
                    >
                      {currentCode === 'L3' ? t('member.customizeL3') : t('member.customizeL2')}
                    </button>
                  )}
                  {canRecharge && (
                    <button type="button" className="cbc-mcard__action-btn" onClick={onRecharge}>
                      {t('member.goRecharge')}
                    </button>
                  )}
                </>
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
                {viewCode === 'L3' && (
                  <span className="cbc-mcard__perk-chip">{t('member.perkCreditReserve')}</span>
                )}
                {(viewTier.promotion_concurrency_bonus ?? viewPerks.promotion_concurrency_bonus) > 0 && (
                  <span className="cbc-mcard__perk-chip">
                    {t('member.perkPromoConc', {
                      n: viewTier.promotion_concurrency_bonus ?? viewPerks.promotion_concurrency_bonus,
                    })}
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
            <div className="cbc-mcard__spec">
              <span className="cbc-mcard__spec-label">{t('member.perksMatrix')}</span>
              <span className="cbc-mcard__spec-val text-[13px]">
                {t('member.perkEmails', { n: viewPerks.max_notify_emails })} · {t('member.perkHistory', { days: viewPerks.usage_history_days })}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Progress to next tier */}
      <div className="mt-4 space-y-2">
        <div className="flex items-center justify-between gap-2 text-[13px]">
          <span className="font-medium text-ink">
            {membership.next_tier
              ? t('member.nextTierNeed', {
                  amount: cny(nextGap, true),
                  tier: getTierDisplayName(membership.next_tier, zh),
                })
              : t('member.topTierReached')}
          </span>
          {membership.next_tier && <span className="tabular-nums text-ink-2">{nextPct}%</span>}
        </div>
        <div className="cb-tier-bar h-2">
          <div className="cb-tier-bar__fill" data-tier={currentCode} style={{ width: `${nextPct}%` }} />
        </div>
      </div>

      {/* 4-Color Micro-Material Swatch Ladder */}
      {tiers.length > 0 && (
        <div className="cbc-ladder" role="tablist" aria-label={t('member.perksMatrix')}>
          {tiers.map((tier) => {
            const tc = normalizeTierCode(tier.code);
            const selected = viewCode === tc;
            const isCurrent = currentCode === tc;
            const unlocked = tierRank(currentCode) >= tierRank(tc);
            const gap = ceilGapCny(tier.min_recharge_cny, membership.qualified_recharge_total);
            const disc = formatMembershipDiscount(tier.discount_percent, zh);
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
                      : unlocked
                        ? t('member.unlockedChip')
                        : t('member.needChip', { amount: cny(gap, true) })}
                  </span>
                </div>
                <span className="text-[12px] text-ink-2 tabular-nums">
                  {tier.min_recharge_cny > 0 ? cny(tier.min_recharge_cny, true) : '¥0'}
                  {disc ? ` · ${disc}` : ''}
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

      {editingIdentity && (
        <MemberIdentityModal
          membership={membership}
          onClose={() => setEditingIdentity(false)}
          onSaved={onIdentityUpdated}
        />
      )}
    </section>
  );
}
