import type { Group, UserMembershipExclusiveGroup } from '../api';
import { useI18n } from '../i18n';
import { normalizeTierCode } from '../membership';
import { BrandMark } from './BrandMark';
import { Icon } from './Icon';

/**
 * Minimalist Song-Craft Group Selector (aligned with Relay v203):
 * 1) Member Exclusive groups (with mineral tier tags)
 * 2) Public groups
 * 3) Bottom "Upgrade to unlock" teaser for locked tier-gated groups
 */
export function GroupPicker({
  groups,
  selectedId,
  lockedGroups = [],
  onSelect,
  onUpgrade,
}: {
  groups: Group[];
  selectedId: number | null;
  lockedGroups?: UserMembershipExclusiveGroup[];
  onSelect: (g: Group) => void;
  onUpgrade?: () => void;
}) {
  const { t } = useI18n();

  const exclusive = groups.filter((g) => Boolean(g.min_membership_tier) || g.is_exclusive);
  const regular = groups.filter((g) => !g.min_membership_tier && !g.is_exclusive);
  const locked = lockedGroups.filter((g) => !g.unlocked);

  const tierLabel = (tier?: string | null) => {
    const code = normalizeTierCode(tier);
    return t(`member.tier.${code}`);
  };

  const renderGroup = (g: Group) => {
    const on = selectedId === g.id;
    const minTier = g.min_membership_tier;
    return (
      <button
        key={g.id}
        type="button"
        role="radio"
        aria-checked={on}
        title={g.description || undefined}
        className={`cb-gpick-item ${on ? 'on' : ''}`}
        onClick={() => onSelect(g)}
      >
        <BrandMark platform={g.platform} />
        <span className="min-w-0 flex-1 truncate font-medium">{g.name}</span>
        {minTier && (
          <span className="cb-tier-tag cb-tier-tag--compact" data-tier={minTier}>
            {t('member.exclusiveTag', { tier: tierLabel(minTier) })}
          </span>
        )}
        {g.rate_multiplier > 0 && (
          <span className="cb-gpick-item__rate">×{g.rate_multiplier}</span>
        )}
      </button>
    );
  };

  return (
    <div className="cb-gpick" role="radiogroup">
      {exclusive.length > 0 && (
        <div>
          <div className="cb-gpick-sec-title">{t('groups.sectionExclusive')}</div>
          <div className="cb-gpick-grid">{exclusive.map(renderGroup)}</div>
        </div>
      )}
      {regular.length > 0 && (
        <div>
          {exclusive.length > 0 && <div className="cb-gpick-sec-title">{t('groups.sectionPublic')}</div>}
          <div className="cb-gpick-grid">{regular.map(renderGroup)}</div>
        </div>
      )}
      {locked.length > 0 && (
        <div className="cb-gpick-locked">
          <div className="cb-gpick-locked__head">
            <span>{t('groups.sectionLocked')}</span>
            {onUpgrade && (
              <button type="button" className="cb-gpick-locked__cta" onClick={onUpgrade}>
                {t('groups.unlockAction')} →
              </button>
            )}
          </div>
          <div className="cb-gpick-locked__rows">
            {locked.map((item) => (
              <button
                key={item.id}
                type="button"
                className="cb-gpick-locked__pill"
                title={item.description || undefined}
                onClick={onUpgrade}
              >
                <Icon name="lock" className="size-3 opacity-70" />
                <BrandMark platform={item.platform} />
                <span className="truncate">{item.name}</span>
                <span className="cb-tier-tag cb-tier-tag--compact" data-tier={item.min_membership_tier}>
                  {t('member.exclusiveTag', { tier: tierLabel(item.min_membership_tier) })}
                </span>
                <span className="text-[11px] tabular-nums opacity-75">×{item.rate_multiplier}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
