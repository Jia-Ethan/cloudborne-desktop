import { lazy, Suspense, useEffect, useState } from 'react';
import type { PublicSettings, User, UserMembershipInfo } from '../api';
import { useI18n } from '../i18n';
import { Icon } from './Icon';
import { UsageView } from './UsageView';
import type { WalletTab } from './WalletView';

const WalletView = lazy(() => import('./WalletView').then((m) => ({ default: m.WalletView })));

export type WalletUsageSection = 'wallet' | 'usage';

export function WalletUsageHubView({
  scopeKey,
  user,
  membership,
  publicSettings,
  initialSection = 'wallet',
  initialWalletTab,
  onInitialTabConsumed,
  onBalanceChanged,
  onSwitchToGlobal,
  onOpenMembership,
  onToast,
}: {
  scopeKey: string;
  user: User;
  membership: UserMembershipInfo | null;
  publicSettings: PublicSettings | null;
  initialSection?: WalletUsageSection;
  initialWalletTab: WalletTab | null;
  onInitialTabConsumed: () => void;
  onBalanceChanged: () => Promise<void> | void;
  onSwitchToGlobal?: () => void;
  onOpenMembership: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [section, setSection] = useState<WalletUsageSection>(initialWalletTab ? 'wallet' : initialSection);

  useEffect(() => {
    if (initialWalletTab) setSection('wallet');
  }, [initialWalletTab]);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  return (
    <div className="cb-hub-shell">
      <div className="cb-hub-topbar">
        <div className="cb-hub-topbar-inner">
          <div className="seg">
            <button type="button" className={section === 'wallet' ? 'on' : ''} onClick={() => setSection('wallet')}>
              <Icon name="wallet" className="mr-1.5 size-3.5" />
              {t('walletHub.tabWallet')}
            </button>
            <button type="button" className={section === 'usage' ? 'on' : ''} onClick={() => setSection('usage')}>
              <Icon name="chart" className="mr-1.5 size-3.5" />
              {t('walletHub.tabUsage')}
            </button>
          </div>
        </div>
      </div>

      <div className="cb-hub-content">
        {section === 'wallet' ? (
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
              onOpenMembership={onOpenMembership}
              onToast={onToast}
            />
          </Suspense>
        ) : (
          <UsageView
            membership={membership}
            publicSettings={publicSettings}
            onOpenMembership={onOpenMembership}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}
