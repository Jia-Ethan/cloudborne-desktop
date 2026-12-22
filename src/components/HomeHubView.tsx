import { useMemo, useState, type CSSProperties } from 'react';
import {
  api,
  type ApiKey,
  type PublicStatusLevel,
  type PublicStatusV2,
  type Rates,
  type ToolId,
  type ToolStatus,
  type User,
  type UserMembershipInfo,
} from '../api';
import { BRANDS } from '../brands';
import { dollars } from '../format';
import { useI18n } from '../i18n';
import { getOmniKeyEntitlement } from '../membership';
import type { Updater } from '../update';
import type { Agent } from '../useAgent';
import { DiscountBar } from './DiscountBar';
import { Icon } from './Icon';
import { MemberDailyWelcomeBanner } from './MemberDailyWelcomeBanner';
import { OmniKeyBanner } from './OmniKeyBanner';
import { ToolCard } from './ToolCard';
import { VENDOR_OF_TOOL } from './ToolGlyph';
import { UpdateButton } from './UpdateButton';

function formatPlatformDiscount(platform: string, rates: Rates | null, isZh: boolean): string | null {
  if (!rates) return null;
  const hit = rates.rates.find((r) => r.platform === platform);
  if (!hit || hit.rate <= 0) return null;
  const meta = BRANDS[platform];
  const cnyRate = rates.cny_per_usd > 0 ? rates.cny_per_usd : 7.2;
  const fold = meta?.cny ? hit.rate * 10 : (hit.rate / cnyRate) * 10;
  if (fold >= 9.95) return null;
  if (isZh) {
    const rounded = fold >= 1 ? Math.ceil(fold * 10) / 10 : Math.ceil(fold * 100) / 100;
    return `${rounded}折`;
  }
  const off = Math.max(1, Math.round((1 - fold / 10) * 100));
  return `${off}% off`;
}

function basenameOf(p: string | null): string {
  if (!p) return '';
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function HomeHubView({
  accountScopeKey,
  user,
  membership,
  rates,
  tools,
  keys,
  statusV2,
  isCnStation,
  canQuickRecharge,
  refreshing,
  updater,
  agent,
  onRefresh,
  onReloadTools,
  onReloadKeys,
  onOpenRecharge,
  onOpenMembership,
  onLaunchWorkbench,
  onToast,
}: {
  accountScopeKey: string | null;
  user: User;
  membership: UserMembershipInfo | null;
  rates: Rates | null;
  tools: ToolStatus[];
  keys: ApiKey[];
  statusV2: PublicStatusV2 | null;
  isCnStation: boolean;
  canQuickRecharge: boolean;
  refreshing: boolean;
  updater: Updater;
  agent: Agent;
  onRefresh: () => void;
  onReloadTools: () => Promise<void> | void;
  onReloadKeys: () => Promise<void> | void;
  onOpenRecharge: () => void;
  onOpenMembership: () => void;
  onLaunchWorkbench: (opts?: { prompt?: string; harness?: string }) => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');
  const [quickPrompt, setQuickPrompt] = useState('');

  const entitlement = useMemo(() => getOmniKeyEntitlement(membership, user.role), [membership, user.role]);
  const activeOmniKey = useMemo(
    () => keys.find((k) => k.is_omni && k.status === 'active') ?? null,
    [keys],
  );

  const orderedTools = useMemo(() => {
    const order: ToolId[] = isCnStation
      ? ['dsh', 'zcode', 'pi']
      : ['claude', 'codex', 'antigravity', 'dsh', 'zcode', 'grok', 'pi'];
    const rank = (id: ToolId) => {
      const idx = order.indexOf(id);
      return idx === -1 ? 99 : idx;
    };
    return [...tools].sort((a, b) => rank(a.id) - rank(b.id));
  }, [tools, isCnStation]);

  const providerHealth = useMemo(() => {
    const map = new Map<string, PublicStatusLevel>();
    for (const p of statusV2?.providers ?? []) {
      map.set(p.provider.toLowerCase(), p.status);
    }
    return map;
  }, [statusV2]);

  async function handlePickFolder() {
    const picked = await api.workbenchPickFolder().catch(() => null);
    if (picked) agent.setWorkdir(picked);
  }

  function submitQuickStart() {
    const text = quickPrompt.trim();
    setQuickPrompt('');
    onLaunchWorkbench({ prompt: text || undefined });
  }

  return (
    <div className="main-scroll">
      <div className="main-column cb-hub-column">
        {accountScopeKey && (
          <MemberDailyWelcomeBanner
            key={accountScopeKey}
            membership={membership}
            scopeKey={accountScopeKey}
            onOpenMembership={onOpenMembership}
          />
        )}

        {/* Top Balance & Live Discount Bar — locked single-row layout */}
        <div className="balance-row rise" style={{ '--i': 0 } as CSSProperties}>
          <div className="wallet">
            <span className="wallet-label">{t('home.balance')}</span>
            <span className={`wallet-amount ${user.balance < 0 ? 'text-err' : ''}`}>{dollars(user.balance)}</span>
            {membership?.overdraft &&
              (membership.overdraft.total_due > 0 ||
                (membership.overdraft.enabled && membership.overdraft.available_credit > 0 && user.balance <= 0)) && (
                <button
                  type="button"
                  className={`cb-credit-pill ${
                    membership.overdraft.total_due > 0 && !membership.overdraft.in_grace_period ? 'is-warn' : ''
                  }`}
                  onClick={onOpenRecharge}
                >
                  {membership.overdraft.total_due > 0
                    ? t('wallet.credit.homeDue', { amount: dollars(membership.overdraft.total_due) })
                    : t('wallet.credit.homeAvail', { amount: dollars(membership.overdraft.available_credit) })}
                </button>
              )}
            <button
              className="wallet-refresh"
              title={t('home.refresh')}
              aria-label={t('home.refresh')}
              disabled={refreshing}
              onClick={onRefresh}
            >
              <Icon name="refresh" className={`size-[14px] ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            {canQuickRecharge && (
              <button type="button" className="cb-recharge-btn" onClick={onOpenRecharge}>
                <Icon name="wallet" className="size-3.5" />
                {t('wallet.quickRecharge')}
              </button>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-2.5">
            <UpdateButton updater={updater} />
            <DiscountBar rates={rates} />
          </div>
        </div>

        {/* Direct Coding Quick-Launch Bar */}
        <div className="card cb-quick-launch rise mt-4" style={{ '--i': 1 } as CSSProperties}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="cb-quick-badge">
                <Icon name="code" className="size-3.5" />
              </span>
              <h2 className="text-[14.5px] font-semibold tracking-tight">{t('hub.quickTitle')}</h2>
              <span className="text-[12px] text-ink-3">
                {agent.model ? `· ${agent.model}` : isCnStation ? '· DeepSeek' : ''}
              </span>
            </div>
            <button
              type="button"
              className="cb-folder-chip"
              onClick={() => void handlePickFolder()}
            >
              <Icon name="folder" className="size-3.5" />
              <span className="max-w-[200px] truncate">
                {agent.workdir ? basenameOf(agent.workdir) : t('hub.quickFolder')}
              </span>
            </button>
          </div>
          <div className="mt-2.5 flex items-center gap-2">
            <input
              type="text"
              className="field h-10 flex-1 text-[13.5px]"
              value={quickPrompt}
              placeholder={t('hub.quickPlaceholder')}
              onChange={(e) => setQuickPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submitQuickStart();
                }
              }}
            />
            <button type="button" className="btn btn-primary h-10 px-4 text-[13px]" onClick={submitQuickStart}>
              <Icon name="arrowUp" className="size-4 rotate-45" />
              {t('hub.quickStart')}
            </button>
          </div>
        </div>

        {/* One-Click Omni Key Card */}
        <div className="mt-3.5">
          <OmniKeyBanner
            user={user}
            membership={membership}
            keys={keys}
            tools={tools}
            isCnStation={isCnStation}
            onKeysChanged={onReloadKeys}
            onToolsChanged={onReloadTools}
            onUpgrade={onOpenMembership}
            onToast={onToast}
            compact
          />
        </div>

        {/* Vendor × Coding Harness Matrix */}
        <div
          className="rise mb-3 mt-6 flex flex-wrap items-baseline justify-between gap-2 px-1"
          style={{ '--i': 2 } as CSSProperties}
        >
          <div>
            <h2 className="text-[15.5px] font-semibold tracking-tight">{t('hub.matrixTitle')}</h2>
            <p className="mt-0.5 text-[12px] text-ink-3">{t('hub.matrixHint')}</p>
          </div>
          <button
            className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-3 transition-colors hover:text-ink"
            onClick={() => void onReloadTools()}
          >
            <Icon name="refresh" className="size-3.5" />
            {t('home.recheck')}
          </button>
        </div>

        <div className="cb-bento-grid">
          {orderedTools.map((tool, i) => {
            const meta = VENDOR_OF_TOOL[tool.id];
            const discount = formatPlatformDiscount(meta.statusPlatform, rates, isZh);
            const health =
              providerHealth.get(meta.statusPlatform) ??
              (tool.id === 'antigravity' ? providerHealth.get('antigravity') : undefined) ??
              null;
            return (
              <ToolCard
                key={tool.id}
                index={i + 3}
                tool={tool}
                membership={membership}
                omniKey={activeOmniKey}
                canUseExternalOmni={entitlement.externalAllowed}
                discountLabel={discount}
                healthLevel={health}
                onOpenWorkbench={(toolId) => {
                  const mapHarness: Record<string, string> = {
                    dsh: 'builtin',
                    claude: 'claude',
                    codex: 'codex',
                    antigravity: 'antigravity',
                    pi: 'pi',
                  };
                  onLaunchWorkbench({ harness: mapHarness[toolId] ?? 'builtin' });
                }}
                onUpgrade={onOpenMembership}
                onChanged={(msg) => {
                  onToast(msg);
                  void onReloadTools();
                  void onReloadKeys();
                }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
