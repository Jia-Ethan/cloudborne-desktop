import { lazy, Suspense, useEffect } from 'react';
import type {
  MembershipOverdraftStatus,
  PublicSettings,
  User,
  UserMembershipInfo,
} from '../api';
import { useI18n } from '../i18n';
import { canDisplayMembershipCard } from '../membership';
import { canUseOnlineTopup } from '../paymentAccess';
import { Icon } from './Icon';
import { Mark } from './Mark';
import { MembershipCard } from './MembershipCard';
import { UsageView } from './UsageView';
import type { WalletTab } from './WalletView';

const WalletView = lazy(() => import('./WalletView').then((m) => ({ default: m.WalletView })));

export type WalletUsageSection = 'wallet' | 'usage' | 'membership';

export function WalletUsageHubView({
  scopeKey,
  user,
  membership,
  publicSettings,
  section,
  onSectionChange,
  initialWalletTab,
  onInitialTabConsumed,
  onBalanceChanged,
  onRefreshMembership,
  onOverdraftUpdated,
  onCreateKeyForGroup,
  onSwitchToGlobal,
  onOpenMembership,
  onToast,
}: {
  scopeKey: string;
  user: User;
  membership: UserMembershipInfo | null;
  publicSettings: PublicSettings | null;
  section: WalletUsageSection;
  onSectionChange: (next: WalletUsageSection) => void;
  initialWalletTab: WalletTab | null;
  onInitialTabConsumed: () => void;
  onBalanceChanged: () => Promise<void> | void;
  onRefreshMembership?: () => Promise<void> | void;
  onOverdraftUpdated?: (next: MembershipOverdraftStatus) => void;
  onCreateKeyForGroup?: (groupId: number) => void;
  onSwitchToGlobal?: () => void;
  onOpenMembership: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const showCardTab = canDisplayMembershipCard(membership, user.role);
  const activeSection: WalletUsageSection =
    initialWalletTab ? 'wallet' : section === 'membership' && !showCardTab ? 'wallet' : section;

  useEffect(() => {
    if (initialWalletTab && section !== 'wallet') onSectionChange('wallet');
  }, [initialWalletTab, section, onSectionChange]);

  useEffect(() => {
    if (membership !== null && section === 'membership' && !showCardTab) {
      onSectionChange('wallet');
    }
  }, [membership, section, showCardTab, onSectionChange]);

  return (
    <div className="cb-hub-shell">
      <div className="cb-hub-topbar">
        <div className="cb-hub-topbar-inner">
          <div className="seg">
            <button
              type="button"
              className={activeSection === 'wallet' ? 'on' : ''}
              onClick={() => onSectionChange('wallet')}
            >
              <Icon name="wallet" className="mr-1.5 size-3.5" />
              {t('walletHub.tabWallet')}
            </button>
            <button
              type="button"
              className={activeSection === 'usage' ? 'on' : ''}
              onClick={() => onSectionChange('usage')}
            >
              <Icon name="chart" className="mr-1.5 size-3.5" />
              {t('walletHub.tabUsage')}
            </button>
            {showCardTab && (
              <button
                type="button"
                className={activeSection === 'membership' ? 'on' : ''}
                onClick={() => onSectionChange('membership')}
              >
                <span className="mr-1.5 grid size-3.5 place-items-center">
                  <Mark className="h-[10.5px]" />
                </span>
                {t('walletHub.tabMembership')}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="cb-hub-content">
        {activeSection === 'wallet' ? (
          <Suspense fallback={<div className="main-scroll" />}>
            <WalletView
              scopeKey={scopeKey}
              user={user}
              membership={membership}
              publicSettings={publicSettings}
              initialTab={initialWalletTab}
              onInitialTabConsumed={onInitialTabConsumed}
              onBalanceChanged={onBalanceChanged}
              onSwitchToGlobal={onSwitchToGlobal}
              onOpenMembership={() => (showCardTab ? onSectionChange('membership') : onOpenMembership())}
              onToast={onToast}
            />
          </Suspense>
        ) : activeSection === 'membership' && showCardTab ? (
          <div className="main-scroll">
            <div className="main-column">
              <MembershipCard
                membership={membership}
                userRole={user.role}
                canRecharge={canUseOnlineTopup(publicSettings, user)}
                onRecharge={() => {
                  onSectionChange('wallet');
                }}
                onCreateKeyForGroup={(gid) => onCreateKeyForGroup?.(gid)}
                onSwitchToGlobal={onSwitchToGlobal}
                onToast={onToast}
                onOverdraftUpdated={onOverdraftUpdated}
                onRefresh={() => {
                  void onRefreshMembership?.();
                  void onBalanceChanged();
                }}
              />
            </div>
          </div>
        ) : (
          <UsageView
            membership={membership}
            publicSettings={publicSettings}
            onOpenMembership={() => (showCardTab ? onSectionChange('membership') : onOpenMembership())}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}
