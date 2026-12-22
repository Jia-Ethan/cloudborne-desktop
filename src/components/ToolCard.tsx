import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  api,
  errorText,
  type ApiKey,
  type ConnectScope,
  type Group,
  type PublicStatusLevel,
  type ToolStatus,
  type UserMembershipInfo,
} from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { GroupPicker } from './GroupPicker';
import { Icon } from './Icon';
import { VENDOR_OF_TOOL, VendorHarnessGlyph } from './ToolGlyph';

type Phase = 'idle' | 'picking' | 'working' | 'confirm-disconnect';

const TOOL_PLATFORMS: Record<string, string[]> = {
  codex: ['openai'],
  claude: ['anthropic'],
  antigravity: ['antigravity', 'gemini'],
  zcode: ['zhipu', 'deepseek', 'kimi', 'minimax', 'anthropic', 'openai'],
  grok: ['grok', 'openai'],
  pi: ['anthropic', 'openai', 'gemini', 'grok', 'deepseek', 'zhipu', 'kimi', 'minimax'],
  dsh: ['deepseek', 'zhipu', 'kimi', 'minimax', 'anthropic', 'openai'],
};

const CONNECT_STEPS: MessageKey[] = ['hub.connectStepKey', 'hub.connectStepWrite', 'hub.connectStepVerify'];

export function ToolCard({
  tool,
  index,
  membership,
  omniKey,
  canUseExternalOmni,
  discountLabel,
  healthLevel,
  onOpenWorkbench,
  onUpgrade,
  onChanged,
}: {
  tool: ToolStatus;
  index: number;
  membership?: UserMembershipInfo | null;
  omniKey?: ApiKey | null;
  canUseExternalOmni?: boolean;
  discountLabel?: string | null;
  healthLevel?: PublicStatusLevel | null;
  onOpenWorkbench?: (toolId: ToolStatus['id']) => void;
  onUpgrade?: () => void;
  onChanged: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>('idle');
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [stepIdx, setStepIdx] = useState(0);

  const hasDualSurface = Boolean(tool.supports_desktop);
  const defaultScope: ConnectScope = useMemo(() => {
    if (!hasDualSurface) return 'all';
    if (tool.cli_installed && !tool.desktop_installed) return 'all';
    if (!tool.cli_installed && tool.desktop_installed) return 'desktop';
    return 'all';
  }, [hasDualSurface, tool.cli_installed, tool.desktop_installed]);
  const [scope, setScope] = useState<ConnectScope>(defaultScope);

  useEffect(() => {
    setScope(defaultScope);
  }, [defaultScope]);

  // Step text ticker while connecting for clear 3-stage progress feedback.
  useEffect(() => {
    if (phase !== 'working') {
      setStepIdx(0);
      return;
    }
    const id = setInterval(() => {
      setStepIdx((s) => (s < CONNECT_STEPS.length - 1 ? s + 1 : s));
    }, 360);
    return () => clearInterval(id);
  }, [phase]);

  async function run(fn: () => Promise<string>) {
    setPhase('working');
    setError('');
    try {
      onChanged(await fn());
      setPhase('idle');
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
      setPhase('idle');
    }
  }

  async function startConnect() {
    setError('');
    setHint('');
    setPhase('working');
    try {
      const gs = await api.groupsFor(tool.id);
      if (gs.length === 0 && !(canUseExternalOmni && omniKey)) {
        setError(t('tool.noGroups'));
        setPhase('idle');
      } else if (gs.length === 1 && !hasDualSurface && !(canUseExternalOmni && omniKey)) {
        await connectGroup(gs[0]);
      } else {
        setGroups(gs);
        setPhase('picking');
      }
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
      setPhase('idle');
    }
  }

  function applyConnectResult(res: { restart_hint?: string | null; warning?: string | null }, baseMsg: string) {
    if (res.restart_hint) setHint(res.restart_hint);
    if (res.warning) return `${baseMsg} · ${res.warning}`;
    return baseMsg;
  }

  function connectGroup(g: Group) {
    return run(async () => {
      const res = await api.connect(tool.id, g.id, { scope: hasDualSurface ? scope : 'all' });
      return applyConnectResult(res, t('toast.connected', { tool: tool.name, group: g.name }));
    });
  }

  function connectOmni(k: ApiKey) {
    return run(async () => {
      const res = await api.connect(tool.id, null, {
        apiKeyId: k.id,
        scope: hasDualSurface ? scope : 'all',
      });
      return applyConnectResult(res, t('toast.connected', { tool: tool.name, group: t('omni.title') }));
    });
  }

  function install() {
    return run(async () => {
      const r = await api.install(tool.id);
      if (r.kind === 'needs_node') return t('toast.needsNode');
      if (r.kind === 'package') return t('toast.package', { path: r.path });
      return t('toast.terminal', { tool: tool.name });
    });
  }

  const status = tool.error
    ? { text: t('tool.badConfig'), dot: 'bg-warn' }
    : tool.connected
      ? { text: t('hub.verifiedBadge'), dot: 'bg-ok' }
      : tool.installed
        ? { text: t('tool.installed'), dot: 'bg-ink-3' }
        : { text: t('tool.notInstalled'), dot: 'bg-ink-3/40' };

  const busy = phase === 'working';

  const wasConnected = useRef(tool.connected);
  const [justConnected, setJustConnected] = useState(false);
  useEffect(() => {
    if (tool.connected && !wasConnected.current) {
      setJustConnected(true);
      const timer = setTimeout(() => setJustConnected(false), 1100);
      wasConnected.current = tool.connected;
      return () => clearTimeout(timer);
    }
    wasConnected.current = tool.connected;
  }, [tool.connected]);

  const meta = VENDOR_OF_TOOL[tool.id];
  const vendorTitleKey = `harness.${tool.id}.vendor` as MessageKey;
  const taglineKey = `harness.${tool.id}.tagline` as MessageKey;

  const healthDot =
    healthLevel === 'disrupted'
      ? 'bg-[#dc2626]'
      : healthLevel === 'degraded'
        ? 'bg-warn'
        : healthLevel === 'operational'
          ? 'bg-ok'
          : null;

  const canLaunchInWorkbench =
    onOpenWorkbench && (tool.id === 'dsh' || tool.id === 'claude' || tool.id === 'codex' || tool.id === 'antigravity' || tool.id === 'pi');

  return (
    <div
      className={`card cb-bento-card rise lift ${tool.connected ? 'is-connected' : ''} ${
        justConnected ? 'is-just-connected' : ''
      }`}
      style={{ '--i': index, '--card-accent': meta.accent } as CSSProperties}
    >
      {justConnected && <span className="cb-connect-ripple" aria-hidden />}

      <div className="flex items-start justify-between gap-3">
        <VendorHarnessGlyph
          id={tool.id}
          connecting={busy}
          connected={tool.connected}
          justConnected={justConnected}
        />

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {discountLabel && <span className="cb-bento-discount">{discountLabel}</span>}
          <span className={`cb-bento-status ${tool.connected ? 'is-ok' : ''}`}>
            {tool.connected && !tool.error ? (
              <Icon name="check" className={`size-3 ${justConnected ? 'dot-pop' : ''}`} />
            ) : (
              <span
                className={`size-1.5 rounded-full ${healthDot && tool.connected ? healthDot : status.dot} ${
                  justConnected ? 'dot-pop' : ''
                }`}
              />
            )}
            {status.text}
          </span>
        </div>
      </div>

      <div className="mt-3.5 min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-1.5">
          <span className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-3">
            {t(vendorTitleKey)}
          </span>
          <span className="text-ink-3/50">×</span>
          <h3 className="text-[16.5px] font-semibold tracking-tight text-ink">{tool.name}</h3>
        </div>
        <p className="mt-1 text-[12.5px] leading-snug text-ink-2">{t(taglineKey)}</p>

        {/* Dual CLI & Desktop surface indicators */}
        {hasDualSurface && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <span className={`cb-surface-tag ${tool.cli_connected ? 'is-on' : tool.cli_installed ? 'is-ready' : ''}`}>
              <Icon name="terminal" className="size-3" />
              {t('hub.surfaceCli')}
              {tool.cli_connected && <Icon name="check" className="size-2.5" />}
            </span>
            <span className={`cb-surface-tag ${tool.desktop_connected ? 'is-on' : tool.desktop_installed ? 'is-ready' : ''}`}>
              <Icon name="monitor" className="size-3" />
              {t('hub.surfaceDesktop')}
              {tool.desktop_connected && <Icon name="check" className="size-2.5" />}
            </span>
          </div>
        )}
      </div>

      {/* Action Footer */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {canLaunchInWorkbench ? (
            <button
              type="button"
              className={`btn h-8 px-3 text-xs ${tool.connected ? 'cb-bento-launch-connected' : 'btn-quiet'}`}
              onClick={() => onOpenWorkbench(tool.id)}
            >
              <Icon name="code" className="size-3.5" />
              {t('hub.openInWorkbench')}
            </button>
          ) : tool.connected ? (
            <span className="cb-bento-ready-note">
              <span className="size-1.5 rounded-full bg-ok" aria-hidden />
              {t('hub.connectedActive')}
            </span>
          ) : null}
          {!tool.installed && !tool.connected && (
            <button
              type="button"
              className="text-[12px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
              disabled={busy}
              onClick={startConnect}
            >
              {t('hub.forceWriteConfig')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {tool.connected ? (
            <>
              <button className="btn btn-quiet h-8 px-2.5 text-xs" disabled={busy} onClick={startConnect}>
                <Icon name="sliders" className="size-3.5 text-ink-2" />
                {busy ? t(CONNECT_STEPS[stepIdx]) : t('hub.reconfigure')}
              </button>
              <button
                className="cb-disconnect-btn"
                disabled={busy}
                onClick={() => setPhase('confirm-disconnect')}
              >
                {t('tool.disconnect')}
              </button>
            </>
          ) : tool.installed || tool.id === 'codex' ? (
            <>
              {!tool.installed && (
                <button className="btn btn-quiet h-8 px-2.5 text-xs" disabled={busy} onClick={install}>
                  {t('tool.installCli')}
                </button>
              )}
              <button className="btn btn-primary h-8 px-3.5 text-xs" disabled={busy} onClick={startConnect}>
                {busy ? t(CONNECT_STEPS[stepIdx]) : t('tool.connectCta')}
              </button>
            </>
          ) : (
            <button className="btn btn-primary h-8 px-3.5 text-xs" disabled={busy} onClick={install}>
              {busy ? t('tool.working') : t('tool.install')}
            </button>
          )}
        </div>
      </div>

      {/* Picking Target Surface + Omni Key / Group */}
      {phase === 'picking' && (
        <div className="slide-in mt-3.5 space-y-3 border-t border-line pt-3.5">
          {hasDualSurface && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium text-ink-2">{t('hub.scopeLabel')}</span>
              <div className="seg seg-sm" role="radiogroup" aria-label={t('hub.scopeLabel')}>
                {(['all', 'cli', 'desktop'] as ConnectScope[]).map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    role="radio"
                    aria-checked={scope === sc}
                    className={scope === sc ? 'on' : ''}
                    onClick={() => setScope(sc)}
                  >
                    {t(sc === 'all' ? 'hub.scopeAll' : sc === 'cli' ? 'hub.scopeCli' : 'hub.scopeDesktop')}
                  </button>
                ))}
              </div>
            </div>
          )}

          {canUseExternalOmni && omniKey && (
            <div className="space-y-2">
              <button
                type="button"
                className="cb-omni-fast-btn"
                onClick={() => void connectOmni(omniKey)}
              >
                <Icon name="sparkle" className="size-3.5 text-amber-500" />
                <span className="flex-1 text-left font-medium">{t('hub.useOmniFast')}</span>
                <Icon name="chevronRight" className="size-3.5 text-ink-3" />
              </button>
              {groups.length > 0 && (
                <p className="text-[11.5px] text-ink-3">{t('hub.orPickGroup')}</p>
              )}
            </div>
          )}

          {groups.length > 0 && (
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-[12.5px] text-ink-2">{t('tool.pickGroup')}</p>
                <button className="btn btn-quiet h-6 px-2 text-xs" onClick={() => setPhase('idle')}>
                  {t('common.cancel')}
                </button>
              </div>
              <GroupPicker
                groups={groups}
                selectedId={null}
                lockedGroups={(membership?.tier_exclusive_groups ?? []).filter((g) => {
                  const allowed = TOOL_PLATFORMS[tool.id];
                  return !allowed || allowed.includes(g.platform.toLowerCase());
                })}
                onSelect={(g) => void connectGroup(g)}
                onUpgrade={onUpgrade}
              />
            </div>
          )}
        </div>
      )}

      {/* Disconnect Confirmation (respects Dual Surface choice) */}
      {phase === 'confirm-disconnect' && (
        <div className="slide-in mt-3.5 space-y-2.5 border-t border-line pt-3.5">
          {hasDualSurface && (tool.cli_connected || tool.desktop_connected) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] text-ink-2">{t('hub.scopeLabel')}</span>
              <div className="seg seg-sm" role="radiogroup">
                {(['all', 'cli', 'desktop'] as ConnectScope[]).map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    role="radio"
                    aria-checked={scope === sc}
                    className={scope === sc ? 'on' : ''}
                    onClick={() => setScope(sc)}
                  >
                    {t(sc === 'all' ? 'hub.scopeAll' : sc === 'cli' ? 'hub.scopeCli' : 'hub.scopeDesktop')}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <p className="mr-auto text-[12.5px] text-ink-2">{t('tool.disconnectAsk')}</p>
            <button
              className="btn btn-quiet h-8 px-3 text-xs"
              onClick={() =>
                void run(
                  async () => (
                    await api.disconnect(tool.id, false, hasDualSurface ? scope : 'all'),
                    t('toast.disconnected', { tool: tool.name })
                  ),
                )
              }
            >
              {t('tool.disconnectOnly')}
            </button>
            <button
              className="btn btn-primary h-8 px-3 text-xs"
              onClick={() =>
                void run(async () => {
                  const res = await api.disconnect(tool.id, true, hasDualSurface ? scope : 'all');
                  const keyDeleted = Array.isArray(res) ? true : Boolean(res?.key_deleted);
                  return keyDeleted
                    ? t('toast.disconnectedDeleted', { tool: tool.name })
                    : t('hub.disconnectedKeyRetained', { tool: tool.name });
                })
              }
            >
              {t('tool.disconnectAndDelete')}
            </button>
            <button className="btn h-8 px-2 text-xs text-ink-3" onClick={() => setPhase('idle')}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {hint && !error && (
        <div className="cb-restart-notice">
          <Icon name="info" className="size-3.5 shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1">{hint}</span>
          <button
            type="button"
            className="text-ink-3 hover:text-ink"
            aria-label={t('common.close')}
            onClick={() => setHint('')}
          >
            <Icon name="close" className="size-3" />
          </button>
        </div>
      )}
      {tool.env_warning && !error && <p className="mt-2 text-[12px] text-warn">{tool.env_warning}</p>}
      {(error || tool.error) && <p className="mt-2.5 text-[12.5px] text-[#c2410c]">{error || tool.error}</p>}
    </div>
  );
}
