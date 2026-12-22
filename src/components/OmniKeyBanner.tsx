import { useMemo, useState, type CSSProperties } from 'react';
import {
  api,
  errorText,
  type ApiKey,
  type ToolId,
  type ToolStatus,
  type User,
  type UserMembershipInfo,
} from '../api';
import { useI18n } from '../i18n';
import { maskKey } from '../keys';
import { getOmniKeyEntitlement } from '../membership';
import { Icon } from './Icon';
import { Logo, type LogoId } from './Logo';
import { ToolGlyph } from './ToolGlyph';

const OMNI_VENDORS: LogoId[] = ['deepseek', 'claude', 'openai', 'gemini', 'grok', 'zhipu', 'kimi', 'qwen'];

export function OmniKeyBanner({
  user,
  membership,
  keys,
  tools,
  isCnStation,
  onKeysChanged,
  onToolsChanged,
  onUpgrade,
  onToast,
  compact = false,
}: {
  user: User;
  membership?: UserMembershipInfo | null;
  keys: ApiKey[];
  tools?: ToolStatus[];
  isCnStation?: boolean;
  onKeysChanged: () => Promise<void> | void;
  onToolsChanged?: () => Promise<void> | void;
  onUpgrade: () => void;
  onToast: (msg: string) => void;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const entitlement = useMemo(() => getOmniKeyEntitlement(membership, user.role), [membership, user.role]);
  const omniKeys = useMemo(() => keys.filter((k) => k.is_omni), [keys]);
  const activeOmniKeys = useMemo(() => omniKeys.filter((k) => k.status === 'active'), [omniKeys]);

  const [creating, setCreating] = useState(false);
  const [mountingKeyId, setMountingKeyId] = useState<number | null>(null);
  const [mountingTool, setMountingTool] = useState<ToolId | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const canCreateMore = entitlement.maxKeys > 0 && omniKeys.length < entitlement.maxKeys;
  const visibleLogos = isCnStation
    ? (['deepseek', 'zhipu', 'kimi', 'qwen', 'minimax'] as LogoId[])
    : OMNI_VENDORS;

  async function handleCreate() {
    if (creating) return;
    setCreating(true);
    try {
      const idx = omniKeys.length + 1;
      const name = idx === 1 ? 'Cloudborne Omni Key' : `Cloudborne Omni Key #${idx}`;
      await api.omniKeyCreate(name);
      onToast(t('omni.createdToast'));
      await onKeysChanged();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy(k: ApiKey) {
    if (!entitlement.externalAllowed) return;
    try {
      await navigator.clipboard.writeText(k.key);
      setCopiedId(k.id);
      setTimeout(() => setCopiedId((cur) => (cur === k.id ? null : cur)), 1500);
      onToast(t('common.copied'));
    } catch {
      onToast(t('agentAccess.copyFailed'));
    }
  }

  async function handleMountTool(k: ApiKey, tool: ToolStatus) {
    if (mountingTool) return;
    setMountingTool(tool.id);
    try {
      await api.connect(tool.id, null, { apiKeyId: k.id, scope: 'all' });
      onToast(t('toast.connected', { tool: tool.name, group: t('omni.title') }));
      setMountingKeyId(null);
      await onToolsChanged?.();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setMountingTool(null);
    }
  }

  const mountableTools = useMemo(() => {
    const list = tools ?? [];
    if (!isCnStation) return list;
    const overseas = new Set<ToolId>(['codex', 'claude', 'antigravity', 'grok']);
    return list.filter((x) => !overseas.has(x.id));
  }, [tools, isCnStation]);

  return (
    <section
      className={`cb-omni-card rise ${entitlement.maxKeys === 0 ? 'is-locked' : ''} ${compact ? 'is-compact' : ''}`}
      style={{ '--i': 1 } as CSSProperties}
    >
      <div className="cb-omni-head">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cb-omni-glyph" aria-hidden>
              <Icon name="key" className="size-4" />
            </span>
            <h3 className="text-[15px] font-semibold tracking-tight">{t('omni.title')}</h3>
            <span className="cb-omni-pill">{t('omni.badge')}</span>
            <div className="cb-omni-vendors" aria-hidden>
              {visibleLogos.map((id) => (
                <span key={id} className="cb-omni-vendor-dot">
                  <Logo id={id} className="size-3.5" />
                </span>
              ))}
            </div>
          </div>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-2">
            {entitlement.maxKeys === 0
              ? t('omni.descL0L1')
              : !entitlement.externalAllowed
                ? t('omni.descL2')
                : t('omni.descL3', { used: omniKeys.length, max: entitlement.maxKeys })}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {entitlement.maxKeys === 0 ? (
            <button type="button" className="btn btn-quiet h-9 px-3.5 text-xs" onClick={onUpgrade}>
              <Icon name="lock" className="size-3.5" />
              {t('omni.upgradeToL2')}
            </button>
          ) : canCreateMore ? (
            <button
              type="button"
              className="btn btn-primary h-9 px-3.5 text-xs"
              disabled={creating}
              onClick={handleCreate}
            >
              <Icon name={creating ? 'refresh' : 'sparkle'} className={`size-3.5 ${creating ? 'animate-spin' : ''}`} />
              {creating ? t('omni.creating') : t('omni.createOneClick')}
            </button>
          ) : !entitlement.externalAllowed ? (
            <button type="button" className="btn btn-quiet h-8 px-3 text-xs" onClick={onUpgrade}>
              {t('omni.upgradeToL3')}
            </button>
          ) : null}
        </div>
      </div>

      {activeOmniKeys.length > 0 && (
        <div className="cb-omni-list">
          {activeOmniKeys.map((k) => (
            <div key={k.id} className="cb-omni-row">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="size-2 shrink-0 rounded-full bg-ok" aria-hidden />
                <span className="truncate text-[13px] font-medium">{k.name}</span>
                {entitlement.externalAllowed ? (
                  <button
                    type="button"
                    className="cb-omni-code"
                    title={t('keys.copy')}
                    onClick={() => void handleCopy(k)}
                  >
                    <code>{maskKey(k.key)}</code>
                    <Icon name={copiedId === k.id ? 'check' : 'copy'} className="size-3" />
                  </button>
                ) : (
                  <span className="cb-omni-bound">
                    <Icon name="shield" className="size-3" />
                    {t('omni.desktopBound')}
                  </span>
                )}
              </div>

              {entitlement.externalAllowed && mountableTools.length > 0 && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    className="btn btn-quiet h-7 px-2.5 text-xs"
                    onClick={() => setMountingKeyId((cur) => (cur === k.id ? null : k.id))}
                  >
                    <Icon name="plug" className="size-3" />
                    {t('omni.mountExternal')}
                  </button>
                </div>
              )}

              {entitlement.externalAllowed && mountingKeyId === k.id && mountableTools.length > 0 && (
                <div className="cb-omni-mount-panel slide-in">
                  <div className="mb-2 flex items-center justify-between text-xs text-ink-2">
                    <span>{t('omni.mountPick')}</span>
                    <button
                      type="button"
                      className="text-ink-3 hover:text-ink"
                      onClick={() => setMountingKeyId(null)}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {mountableTools.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        disabled={mountingTool !== null}
                        className="cb-omni-tool-chip"
                        onClick={() => void handleMountTool(k, tool)}
                      >
                        <ToolGlyph id={tool.id} size="xs" />
                        <span>{tool.name}</span>
                        {tool.connected && <span className="size-1.5 rounded-full bg-ok" />}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
