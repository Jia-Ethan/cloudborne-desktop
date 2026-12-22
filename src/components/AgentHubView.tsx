import { lazy, Suspense, useEffect, useState } from 'react';
import type {
  ApiKey,
  PublicSettings,
  PublicStatusLevel,
  ToolStatus,
  User,
  UserMembershipInfo,
} from '../api';
import { useI18n } from '../i18n';
import { AgentAccessView } from './AgentAccessView';
import { Icon } from './Icon';
import { KeysView } from './KeysView';
import { OmniKeyBanner } from './OmniKeyBanner';
import { StatusView } from './StatusView';

const ModelPlazaView = lazy(() =>
  import('./ModelPlazaView').then((m) => ({ default: m.ModelPlazaView })),
);

export type AgentHubTab = 'keys' | 'mcp' | 'models' | 'status';

export function AgentHubView({
  user,
  membership,
  publicSettings,
  keys,
  tools,
  isCnStation,
  overallStatus,
  initialTab = 'keys',
  initialGroupId,
  onInitialGroupConsumed,
  onReloadKeys,
  onReloadTools,
  onUpgrade,
  onToast,
}: {
  user: User;
  membership?: UserMembershipInfo | null;
  publicSettings: PublicSettings | null;
  keys: ApiKey[];
  tools: ToolStatus[];
  isCnStation: boolean;
  overallStatus?: PublicStatusLevel | null;
  initialTab?: AgentHubTab;
  initialGroupId?: number | null;
  onInitialGroupConsumed?: () => void;
  onReloadKeys: () => Promise<void> | void;
  onReloadTools: () => Promise<void> | void;
  onUpgrade: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<AgentHubTab>(initialGroupId ? 'keys' : initialTab);

  useEffect(() => {
    if (initialGroupId) setTab('keys');
  }, [initialGroupId]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const statusDot =
    overallStatus === 'disrupted'
      ? 'bg-[#dc2626]'
      : overallStatus === 'degraded'
        ? 'bg-warn'
        : 'bg-ok';

  return (
    <div className="cb-hub-shell">
      <div className="cb-hub-topbar">
        <div className="cb-hub-topbar-inner">
          <div className="seg">
            <button type="button" className={tab === 'keys' ? 'on' : ''} onClick={() => setTab('keys')}>
              <Icon name="key" className="mr-1.5 size-3.5" />
              {t('agentHub.tabKeys')}
            </button>
            <button type="button" className={tab === 'mcp' ? 'on' : ''} onClick={() => setTab('mcp')}>
              <Icon name="plug" className="mr-1.5 size-3.5" />
              {t('agentHub.tabMcp')}
            </button>
            {publicSettings?.model_plaza_enabled !== false && (
              <button type="button" className={tab === 'models' ? 'on' : ''} onClick={() => setTab('models')}>
                <Icon name="layers" className="mr-1.5 size-3.5" />
                {t('agentHub.tabModels')}
              </button>
            )}
            <button type="button" className={tab === 'status' ? 'on' : ''} onClick={() => setTab('status')}>
              <span className={`mr-1.5 size-2 rounded-full ${statusDot}`} />
              {t('agentHub.tabStatus')}
            </button>
          </div>
        </div>
      </div>

      <div className="cb-hub-content">
        {tab === 'keys' ? (
          <KeysView
            user={user}
            membership={membership}
            publicSettings={publicSettings}
            initialGroupId={initialGroupId}
            onInitialGroupConsumed={onInitialGroupConsumed}
            onUpgrade={onUpgrade}
            onToast={onToast}
            headerSlot={
              <div className="mb-4">
                <OmniKeyBanner
                  user={user}
                  membership={membership}
                  keys={keys}
                  tools={tools}
                  isCnStation={isCnStation}
                  onKeysChanged={onReloadKeys}
                  onToolsChanged={onReloadTools}
                  onUpgrade={onUpgrade}
                  onToast={onToast}
                />
              </div>
            }
            onAfterChange={onReloadKeys}
          />
        ) : tab === 'mcp' ? (
          <AgentAccessView membership={membership} onToast={onToast} />
        ) : tab === 'models' ? (
          <Suspense fallback={<div className="main-scroll" />}>
            <ModelPlazaView
              publicSettings={publicSettings}
              onCreateKeyForGroup={() => setTab('keys')}
            />
          </Suspense>
        ) : (
          <StatusView publicSettings={publicSettings} />
        )}
      </div>
    </div>
  );
}
