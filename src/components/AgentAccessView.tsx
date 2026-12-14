import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  api,
  errorCode,
  errorText,
  type AgentToken,
  type AgentTokenAuditLog,
  type McpToolId,
  type McpToolStatus,
  type UserMembershipInfo,
} from '../api';
import { getEffectiveUserPerks } from '../membership';
import {
  AGENT_SCOPES,
  buildClaudeCliCommand,
  buildCodexTomlSnippet,
  buildMcpJsonSnippet,
  buildMcpPrompt,
  buildRestPrompt,
  detectPreset,
  mcpEndpoint,
  openApiEndpoint,
  parseAllowedIps,
  READONLY_SCOPES,
  scopeLabel,
  scopesForPreset,
  type AgentScope,
  type AgentScopePreset,
  type PromptLang,
} from '../agentAccess';
import { useI18n } from '../i18n';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { ToolGlyph } from './ToolGlyph';

type ExpiryChoice = '30' | '90' | '365' | 'never';
type GuideState = {
  title: string;
  token?: string | null;
  scopes: string[];
};

const EXPIRY_OPTIONS: ExpiryChoice[] = ['30', '90', '365', 'never'];

function expiryDays(choice: ExpiryChoice): number | null {
  return choice === 'never' ? null : Number(choice);
}

function formatDateTime(iso: string | null | undefined, lang: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(lang === 'zh-CN' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function useCopied(onError?: () => void): [boolean, (v: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return [
    copied,
    async (v) => {
      try {
        if (!navigator.clipboard?.writeText) {
          throw new Error('Clipboard API unavailable');
        }
        await navigator.clipboard.writeText(v);
        setCopied(true);
      } catch {
        setCopied(false);
        onError?.();
      }
    },
  ];
}

export function AgentAccessView({
  membership,
  onToast,
}: {
  membership?: UserMembershipInfo | null;
  onToast: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const promptDefaultLang: PromptLang = lang === 'zh-CN' ? 'zh' : 'en';
  const perks = getEffectiveUserPerks(membership);

  const [origin, setOrigin] = useState('https://api.cloudborne.cn');
  const [mcpTools, setMcpTools] = useState<McpToolStatus[]>([]);
  const [tokens, setTokens] = useState<AgentToken[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [connectingTool, setConnectingTool] = useState<McpToolId | null>(null);
  const [disconnectingTool, setDisconnectingTool] = useState<McpToolId | null>(null);
  const [toolWorking, setToolWorking] = useState<McpToolId | null>(null);
  const [connectPreset, setConnectPreset] = useState<'readonly' | 'key_manager'>('readonly');
  const [connectExpiry, setConnectExpiry] = useState<ExpiryChoice>('90');

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AgentToken | null>(null);
  const [guide, setGuide] = useState<GuideState | null>(null);
  const [auditToken, setAuditToken] = useState<AgentToken | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<number | null>(null);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [stepUpRetry, setStepUpRetry] = useState<(() => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    const [origRes, toolsRes, tokensRes] = await Promise.allSettled([
      api.relayOrigin(),
      api.mcpToolsStatus(),
      api.agentTokens(),
    ]);
    if (origRes.status === 'fulfilled' && origRes.value) {
      setOrigin(origRes.value);
    }
    if (toolsRes.status === 'fulfilled') {
      setMcpTools(toolsRes.value);
    }
    if (tokensRes.status === 'fulfilled') {
      setTokens(tokensRes.value);
      setError('');
    } else {
      setError(errorText(tokensRes.reason, t('common.genericError')));
    }
    setBusy(false);
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleConnectTool(toolId: McpToolId) {
    setToolWorking(toolId);
    try {
      const res = await api.mcpConnectTool(toolId, connectPreset, expiryDays(connectExpiry));
      if (res.warning) {
        onToast(res.warning);
      } else {
        onToast(t('agentAccess.mcpConnectedToast', { tool: res.tool.name }));
      }
      setConnectingTool(null);
      await load();
    } catch (e) {
      const code = errorCode(e);
      if (code === 'STEP_UP_REQUIRED') {
        setStepUpRetry(() => () => handleConnectTool(toolId));
      } else if (code === 'STEP_UP_TOTP_NOT_ENABLED') {
        onToast(t('stepUp.totpNotEnabled'));
      } else {
        onToast(errorText(e, t('common.genericError')));
      }
    } finally {
      setToolWorking(null);
    }
  }

  async function handleDisconnectTool(tool: McpToolStatus, revokeToken: boolean) {
    setToolWorking(tool.id);
    try {
      const res = await api.mcpDisconnectTool(tool.id, revokeToken);
      if (revokeToken && !res.token_revoked) {
        onToast(
          t('agentAccess.mcpDisconnectRevokeFailedToast', {
            tool: tool.name,
            reason: res.revoke_error ?? t('common.genericError'),
          }),
        );
      } else {
        onToast(
          t(res.token_revoked ? 'agentAccess.mcpDisconnectedRevokedToast' : 'agentAccess.mcpDisconnectedToast', {
            tool: tool.name,
          }),
        );
      }
      setDisconnectingTool(null);
      await load();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setToolWorking(null);
    }
  }

  async function handleRevoke(tok: AgentToken) {
    setRevokingId(tok.id);
    try {
      await api.agentTokenRevoke(tok.id);
      onToast(t('agentAccess.revokedToast', { name: tok.name }));
      setConfirmRevoke(null);
      await load();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setRevokingId(null);
    }
  }

  const sourceLabel = (source: string) => {
    if (source === 'desktop_local_mcp') return t('agentAccess.sourceLocalMcp');
    if (source === 'desktop_assistant') return t('agentAccess.sourceAssistant');
    return t('agentAccess.sourceManual');
  };

  const statusLabel = (status: string) => {
    if (status === 'expired') return t('agentAccess.statusExpired');
    if (status === 'revoked') return t('agentAccess.statusRevoked');
    return t('agentAccess.statusActive');
  };

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise" style={{ '--i': 0 } as CSSProperties}>
          <div className="min-w-0">
            <h1 className="text-[18px] font-semibold tracking-tight">{t('agentAccess.title')}</h1>
            <p className="mt-0.5 text-[13px] text-ink-2">{t('agentAccess.subtitle')}</p>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              className="btn btn-quiet"
              onClick={() =>
                setGuide({
                  title: t('agentAccess.genericGuideTitle'),
                  scopes: READONLY_SCOPES,
                })
              }
            >
              <Icon name="code" className="size-4" />
              {t('agentAccess.guideButton')}
            </button>
            <button className="btn btn-primary" onClick={() => setCreating(true)}>
              <Icon name="plus" className="size-4" />
              {t('agentAccess.createToken')}
            </button>
            <button
              className="usage-refresh"
              title={t('keys.refresh')}
              aria-label={t('keys.refresh')}
              disabled={busy}
              onClick={load}
            >
              <Icon name="refresh" className={`size-[15px] ${busy ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Built-in assistant automatic MCP notice */}
        <div
          className="card rise mb-5 flex items-start gap-3 p-3.5 text-[13px]"
          style={{ '--i': 1 } as CSSProperties}
        >
          <Icon name="sparkle" className="mt-0.5 size-4 text-ink-2" />
          <div className="min-w-0 flex-1 text-ink-2">
            <span className="font-medium text-ink">{t('agentAccess.assistantTitle')}</span>
            {' · '}
            {t('agentAccess.assistantDesc')}
          </div>
        </div>

        {/* Local MCP one-click cards */}
        <div className="rise mb-2.5 flex items-baseline justify-between px-1" style={{ '--i': 2 } as CSSProperties}>
          <h2 className="text-[15px] font-semibold">{t('agentAccess.localMcpHeading')}</h2>
          <span className="text-[12px] text-ink-3">{mcpEndpoint(origin)}</span>
        </div>

        <div className="mb-6 grid gap-2.5">
          {mcpTools.map((tool, i) => {
            const working = toolWorking === tool.id;
            const picking = connectingTool === tool.id;
            const confirming = disconnectingTool === tool.id;
            return (
              <div key={tool.id} className="card tool-card rise" style={{ '--i': i + 3 } as CSSProperties}>
                <div className="flex items-center gap-4">
                  <ToolGlyph id={tool.id} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[16px] font-semibold tracking-tight">{tool.name}</h3>
                      <span className="inline-flex items-center gap-1.5 text-xs text-ink-2">
                        <span
                          className={`size-1.5 rounded-full ${
                            tool.connected ? 'bg-ok' : tool.installed ? 'bg-ink-3' : 'bg-ink-3/40'
                          }`}
                        />
                        {tool.connected
                          ? t('agentAccess.mcpConnected')
                          : tool.installed
                            ? t('tool.installed')
                            : t('tool.notInstalled')}
                      </span>
                      {tool.connected && tool.token_prefix && (
                        <code className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] text-ink-2 dark:bg-white/10">
                          {tool.token_prefix}
                        </code>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-[12px] text-ink-3">{tool.config_path}</p>
                  </div>

                  <div className="flex shrink-0 gap-2">
                    {tool.connected ? (
                      <>
                        <button
                          className="btn btn-quiet"
                          disabled={working}
                          onClick={() => {
                            setDisconnectingTool(null);
                            setConnectPreset(detectPreset(tool.scopes) === 'key_manager' ? 'key_manager' : 'readonly');
                            setConnectingTool(picking ? null : tool.id);
                          }}
                        >
                          {t('agentAccess.mcpReconnect')}
                        </button>
                        <button
                          className="btn btn-quiet"
                          disabled={working}
                          onClick={() => {
                            setConnectingTool(null);
                            setDisconnectingTool(confirming ? null : tool.id);
                          }}
                        >
                          {t('tool.disconnect')}
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn-primary"
                        disabled={working}
                        onClick={() => {
                          setDisconnectingTool(null);
                          setConnectPreset('readonly');
                          setConnectExpiry('90');
                          setConnectingTool(picking ? null : tool.id);
                        }}
                      >
                        {working ? t('tool.working') : t('agentAccess.mcpConnectCta')}
                      </button>
                    )}
                  </div>
                </div>

                {picking && (
                  <div className="slide-in mt-4 space-y-3 border-t border-line pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] text-ink-2">{t('agentAccess.pickPreset')}</span>
                      <div className="seg seg-sm" role="radiogroup">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={connectPreset === 'readonly'}
                          className={connectPreset === 'readonly' ? 'on' : ''}
                          onClick={() => setConnectPreset('readonly')}
                        >
                          {t('agentAccess.presetReadonly')}
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={connectPreset === 'key_manager'}
                          className={connectPreset === 'key_manager' ? 'on' : ''}
                          onClick={() => setConnectPreset('key_manager')}
                        >
                          {t('agentAccess.presetKeyManager')}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] text-ink-2">{t('agentAccess.expiry')}</span>
                      <div className="seg seg-sm" role="radiogroup">
                        {EXPIRY_OPTIONS.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            role="radio"
                            aria-checked={connectExpiry === opt}
                            className={connectExpiry === opt ? 'on' : ''}
                            onClick={() => setConnectExpiry(opt)}
                          >
                            {opt === 'never' ? t('keys.never') : t('keys.days', { n: opt })}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex justify-end gap-2">
                      <button className="btn btn-quiet" onClick={() => setConnectingTool(null)}>
                        {t('common.cancel')}
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={working}
                        onClick={() => handleConnectTool(tool.id)}
                      >
                        {working ? t('tool.working') : t('agentAccess.mcpWriteConfig')}
                      </button>
                    </div>
                  </div>
                )}

                {confirming && (
                  <div className="slide-in mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-4">
                    <p className="mr-auto text-[13px] text-ink-2">{t('agentAccess.mcpDisconnectAsk')}</p>
                    <button
                      className="btn btn-quiet"
                      disabled={working}
                      onClick={() => handleDisconnectTool(tool, false)}
                    >
                      {t('agentAccess.mcpDisconnectOnly')}
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={working}
                      onClick={() => handleDisconnectTool(tool, true)}
                    >
                      {t('agentAccess.mcpDisconnectAndRevoke')}
                    </button>
                    <button className="btn text-ink-3" onClick={() => setDisconnectingTool(null)}>
                      {t('common.cancel')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Agent PAT list */}
        <div className="rise mb-2.5 flex items-baseline justify-between px-1" style={{ '--i': 5 } as CSSProperties}>
          <h2 className="text-[15px] font-semibold">{t('agentAccess.tokensHeading')}</h2>
          <span className="text-[12px] text-ink-3 tabular-nums">
            {t('agentAccess.quotaPill', {
              used: (tokens ?? []).filter((x) => x.status === 'active').length,
              max: perks.max_agent_pats,
            })}
          </span>
        </div>

        {error && <div className="usage-error rise">{error}</div>}
        {tokens && tokens.length === 0 && <p className="usage-empty rise">{t('agentAccess.empty')}</p>}

        <div className="grid gap-2.5">
          {(tokens ?? []).map((tok, i) => {
            const active = tok.status === 'active';
            return (
              <div
                key={tok.id}
                className={`card key-card rise ${active ? '' : 'off'}`}
                style={{ '--i': i + 6 } as CSSProperties}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-[15px] font-semibold">{tok.name}</h3>
                      <span className="rounded-full bg-black/5 px-2 py-0.5 text-[11px] font-medium text-ink-2 dark:bg-white/10">
                        {sourceLabel(tok.source)}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          active
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {statusLabel(tok.status)}
                      </span>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-3">
                      <code className="font-mono text-ink-2">{tok.token_prefix}</code>
                      <span>
                        {t('agentAccess.lastUsed')}: {formatDateTime(tok.last_used_at, lang)}
                        {tok.last_used_ip ? ` (${tok.last_used_ip})` : ''}
                      </span>
                      <span>
                        {t('agentAccess.expires')}:{' '}
                        {tok.expires_at ? formatDateTime(tok.expires_at, lang) : t('keys.never')}
                      </span>
                      {tok.allowed_ips.length > 0 && (
                        <span>
                          IP: {tok.allowed_ips.join(', ')}
                        </span>
                      )}
                    </div>

                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {tok.scopes.map((s) => {
                        const meta = AGENT_SCOPES.find((m) => m.id === s);
                        const tone =
                          meta?.group === 'danger'
                            ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                            : meta?.group === 'write'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : 'bg-black/5 text-ink-2 dark:bg-white/10';
                        return (
                          <span key={s} className={`rounded-md px-2 py-0.5 text-[11px] ${tone}`} title={s}>
                            {scopeLabel(s, promptDefaultLang)}
                          </span>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      className="icon-button"
                      title={t('agentAccess.guideButton')}
                      aria-label={t('agentAccess.guideButton')}
                      onClick={() =>
                        setGuide({
                          title: tok.name,
                          scopes: tok.scopes,
                        })
                      }
                    >
                      <Icon name="code" className="size-4" />
                    </button>
                    <button
                      className="icon-button"
                      title={t('agentAccess.auditLogs')}
                      aria-label={t('agentAccess.auditLogs')}
                      onClick={() => setAuditToken(tok)}
                    >
                      <Icon name="file" className="size-4" />
                    </button>
                    {active && (
                      <button
                        className="icon-button"
                        title={t('keys.edit')}
                        aria-label={t('keys.edit')}
                        onClick={() => setEditing(tok)}
                      >
                        <Icon name="edit" className="size-4" />
                      </button>
                    )}
                    {tok.status !== 'revoked' && (
                      <button
                        className="icon-button"
                        title={t('agentAccess.revoke')}
                        aria-label={t('agentAccess.revoke')}
                        disabled={revokingId === tok.id}
                        onClick={() => setConfirmRevoke(confirmRevoke === tok.id ? null : tok.id)}
                      >
                        <Icon name="trash" className="size-4" />
                      </button>
                    )}
                  </div>
                </div>

                {confirmRevoke === tok.id && (
                  <div className="slide-in mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
                    <p className="mr-auto text-[13px] text-ink-2">{t('agentAccess.revokeConfirm', { name: tok.name })}</p>
                    <button className="btn btn-quiet" onClick={() => setConfirmRevoke(null)}>
                      {t('common.cancel')}
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={revokingId === tok.id}
                      onClick={() => handleRevoke(tok)}
                    >
                      {t('agentAccess.revoke')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {(creating || editing) && (
        <TokenFormDialog
          editing={editing ?? undefined}
          promptLang={promptDefaultLang}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onCreated={(created) => {
            setCreating(false);
            setGuide({
              title: created.agent_token.name,
              token: created.token,
              scopes: created.agent_token.scopes,
            });
            onToast(t('agentAccess.createdToast', { name: created.agent_token.name }));
            load();
          }}
          onUpdated={(updated) => {
            setEditing(null);
            onToast(t('agentAccess.updatedToast', { name: updated.name }));
            load();
          }}
        />
      )}

      {guide && (
        <SetupGuideDialog
          origin={origin}
          title={guide.title}
          token={guide.token}
          scopes={guide.scopes}
          initialLang={promptDefaultLang}
          onToast={onToast}
          onClose={() => setGuide(null)}
        />
      )}

      {auditToken && (
        <AuditLogDialog token={auditToken} onClose={() => setAuditToken(null)} />
      )}

      {stepUpRetry && (
        <TotpStepUpDialog
          onClose={() => setStepUpRetry(null)}
          onVerified={async () => {
            const retry = stepUpRetry;
            setStepUpRetry(null);
            await retry();
          }}
        />
      )}
    </div>
  );
}

function TokenFormDialog({
  editing,
  promptLang,
  onClose,
  onCreated,
  onUpdated,
}: {
  editing?: AgentToken;
  promptLang: PromptLang;
  onClose: () => void;
  onCreated: (res: { token: string; agent_token: AgentToken }) => void;
  onUpdated: (tok: AgentToken) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(editing?.name ?? '');
  const [scopes, setScopes] = useState<AgentScope[]>(
    editing ? (editing.scopes as AgentScope[]) : [...READONLY_SCOPES],
  );
  const [expiry, setExpiry] = useState<ExpiryChoice>('90');
  const [ipsText, setIpsText] = useState(editing?.allowed_ips.join('\n') ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsStepUp, setNeedsStepUp] = useState(false);

  const [customForced, setCustomForced] = useState(false);
  const allowedOnEdit = editing ? new Set(editing.scopes) : null;
  const preset: AgentScopePreset = customForced ? 'custom' : detectPreset(scopes);

  function selectPreset(p: Exclude<AgentScopePreset, 'custom'>) {
    if (editing) return;
    setCustomForced(false);
    setScopes(scopesForPreset(p));
  }

  function toggleScope(id: AgentScope) {
    if (allowedOnEdit && !allowedOnEdit.has(id)) return;
    setScopes((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      setCustomForced(detectPreset(next) === 'custom');
      return next;
    });
  }

  const ready = name.trim().length > 0 && scopes.length > 0;

  async function save() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const allowed_ips = parseAllowedIps(ipsText);
      if (editing) {
        const updated = await api.agentTokenUpdate(editing.id, {
          name: name.trim(),
          allowed_ips,
          scopes,
        });
        onUpdated(updated);
      } else {
        const created = await api.agentTokenCreate({
          name: name.trim(),
          scopes,
          expires_in_days: expiryDays(expiry),
          allowed_ips,
          source: 'manual',
        });
        onCreated(created);
      }
    } catch (e) {
      const code = errorCode(e);
      if (code === 'STEP_UP_REQUIRED') {
        setNeedsStepUp(true);
        setBusy(false);
        return;
      }
      if (code === 'STEP_UP_TOTP_NOT_ENABLED') {
        setError(t('stepUp.totpNotEnabled'));
      } else {
        setError(errorText(e, t('common.genericError')));
      }
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={editing ? t('agentAccess.editToken') : t('agentAccess.createToken')}
      onClose={onClose}
      wide
      footer={
        <>
          {error && <p className="mr-auto text-[13px] text-[#c2410c]">{error}</p>}
          <button className="btn btn-quiet" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn btn-primary" disabled={!ready || busy} onClick={save}>
            {busy ? t('common.wait') : editing ? t('keys.save') : t('agentAccess.createToken')}
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="form-row">
          <span>{t('agentAccess.tokenName')}</span>
          <input
            className="field"
            value={name}
            placeholder={t('agentAccess.tokenNamePlaceholder')}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            autoFocus
          />
        </label>

        {!editing && (
          <div className="form-row">
            <span>{t('agentAccess.pickPreset')}</span>
            <div className="seg seg-sm" role="radiogroup">
              <button
                type="button"
                role="radio"
                aria-checked={preset === 'readonly'}
                className={preset === 'readonly' ? 'on' : ''}
                onClick={() => selectPreset('readonly')}
              >
                {t('agentAccess.presetReadonly')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={preset === 'key_manager'}
                className={preset === 'key_manager' ? 'on' : ''}
                onClick={() => selectPreset('key_manager')}
              >
                {t('agentAccess.presetKeyManager')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={preset === 'custom'}
                className={preset === 'custom' ? 'on' : ''}
                onClick={() => setCustomForced(true)}
              >
                {t('agentAccess.presetCustom')}
              </button>
            </div>
          </div>
        )}

        <div className="form-row">
          <span>
            {t('agentAccess.scopes')}
            {editing && (
              <em className="ml-2 text-[12px] font-normal not-italic text-ink-3">
                {t('agentAccess.editScopeSubsetHint')}
              </em>
            )}
          </span>
          <div className="grid gap-1.5">
            {AGENT_SCOPES.map((meta) => {
              const checked = scopes.includes(meta.id);
              const disabled = Boolean(allowedOnEdit && !allowedOnEdit.has(meta.id));
              return (
                <label
                  key={meta.id}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-lg border border-line p-2.5 text-[13px] ${
                    disabled ? 'cursor-not-allowed opacity-45' : ''
                  } ${
                    meta.group === 'danger' && checked
                      ? 'border-red-400/60 bg-red-500/5'
                      : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleScope(meta.id)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink">
                        {promptLang === 'zh' ? meta.labelZh : meta.labelEn}
                      </span>
                      <code className="text-[11px] text-ink-3">{meta.id}</code>
                      {meta.group === 'danger' && (
                        <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-300">
                          {t('agentAccess.highRisk')}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[12px] text-ink-2">
                      {promptLang === 'zh' ? meta.descZh : meta.descEn}
                    </p>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        {!editing && (
          <div className="form-row">
            <span>{t('agentAccess.expiry')}</span>
            <div className="seg seg-sm" role="radiogroup">
              {EXPIRY_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  role="radio"
                  aria-checked={expiry === opt}
                  className={expiry === opt ? 'on' : ''}
                  onClick={() => setExpiry(opt)}
                >
                  {opt === 'never' ? t('keys.never') : t('keys.days', { n: opt })}
                </button>
              ))}
            </div>
          </div>
        )}

        <label className="form-row">
          <span>{t('agentAccess.allowedIps')}</span>
          <textarea
            className="field mono"
            rows={2}
            value={ipsText}
            placeholder={t('agentAccess.allowedIpsPlaceholder')}
            onChange={(e) => setIpsText(e.target.value)}
            spellCheck={false}
          />
        </label>

        <button type="submit" hidden />
      </form>
      {needsStepUp && (
        <TotpStepUpDialog
          onClose={() => setNeedsStepUp(false)}
          onVerified={async () => {
            setNeedsStepUp(false);
            await save();
          }}
        />
      )}
    </Dialog>
  );
}

function SetupGuideDialog({
  origin,
  title,
  token,
  scopes,
  initialLang,
  onToast,
  onClose,
}: {
  origin: string;
  title: string;
  token?: string | null;
  scopes: string[];
  initialLang: PromptLang;
  onToast: (msg: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<'mcp' | 'rest'>('mcp');
  const [promptLang, setPromptLang] = useState<PromptLang>(initialLang);
  const [clientTab, setClientTab] = useState<'claude' | 'codex' | 'json'>('claude');
  const [includePlaintext, setIncludePlaintext] = useState(false);
  const onCopyError = () => onToast(t('agentAccess.copyFailed'));

  const promptText =
    mode === 'mcp'
      ? buildMcpPrompt(origin, scopes, promptLang, token, includePlaintext)
      : buildRestPrompt(origin, scopes, promptLang, token, includePlaintext);

  const snippetText =
    clientTab === 'claude'
      ? buildClaudeCliCommand(origin, token, includePlaintext)
      : clientTab === 'codex'
        ? buildCodexTomlSnippet(origin, token, includePlaintext)
        : buildMcpJsonSnippet(origin, token, includePlaintext);

  return (
    <Dialog
      title={t('agentAccess.guideDialogTitle', { name: title })}
      onClose={onClose}
      wide
      footer={
        <button className="btn btn-primary" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      <div className="form-grid">
        {token && (
          <div className="space-y-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
            <p className="text-[12px] font-medium text-amber-800 dark:text-amber-200">
              {t('agentAccess.onceOnlyNotice')}
            </p>
            <Copyable label={t('agentAccess.plaintextToken')} value={token} onError={onCopyError} />
            <label className="flex cursor-pointer items-start gap-2 text-[12px] text-amber-900 dark:text-amber-200">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={includePlaintext}
                onChange={(e) => setIncludePlaintext(e.target.checked)}
              />
              <span>{t('agentAccess.includePlaintextToggle')}</span>
            </label>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="seg seg-sm" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'mcp'}
              className={mode === 'mcp' ? 'on' : ''}
              onClick={() => setMode('mcp')}
            >
              {t('agentAccess.modeMcp')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'rest'}
              className={mode === 'rest' ? 'on' : ''}
              onClick={() => setMode('rest')}
            >
              {t('agentAccess.modeRest')}
            </button>
          </div>

          <div className="seg seg-sm" role="tablist" aria-label="Prompt language">
            <button
              type="button"
              role="tab"
              aria-selected={promptLang === 'zh'}
              className={promptLang === 'zh' ? 'on' : ''}
              onClick={() => setPromptLang('zh')}
            >
              中文提示词
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={promptLang === 'en'}
              className={promptLang === 'en' ? 'on' : ''}
              onClick={() => setPromptLang('en')}
            >
              English Prompt
            </button>
          </div>
        </div>

        <div className="form-row">
          <span>{t('agentAccess.pastePromptLabel')}</span>
          <CodeBlock code={promptText} onError={onCopyError} />
        </div>

        {mode === 'mcp' ? (
          <div className="form-row">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{t('agentAccess.clientSnippetLabel')}</span>
              <div className="seg seg-sm" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={clientTab === 'claude'}
                  className={clientTab === 'claude' ? 'on' : ''}
                  onClick={() => setClientTab('claude')}
                >
                  Claude Code CLI
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={clientTab === 'codex'}
                  className={clientTab === 'codex' ? 'on' : ''}
                  onClick={() => setClientTab('codex')}
                >
                  Codex TOML
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={clientTab === 'json'}
                  className={clientTab === 'json' ? 'on' : ''}
                  onClick={() => setClientTab('json')}
                >
                  Cursor / JSON
                </button>
              </div>
            </div>
            <CodeBlock code={snippetText} onError={onCopyError} />
          </div>
        ) : (
          <div className="grid gap-3">
            <Copyable label="MCP Endpoint" value={mcpEndpoint(origin)} onError={onCopyError} />
            <Copyable label="OpenAPI Schema" value={openApiEndpoint(origin)} onError={onCopyError} />
          </div>
        )}
      </div>
    </Dialog>
  );
}

function AuditLogDialog({ token, onClose }: { token: AgentToken; onClose: () => void }) {
  const { t, lang } = useI18n();
  const [items, setItems] = useState<AgentTokenAuditLog[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError('');
    api
      .agentTokenAuditLogs(token.id, 1, 30)
      .then((res) => {
        if (!cancelled) setItems(res.items);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e, t('common.genericError')));
      });
    return () => {
      cancelled = true;
    };
  }, [token.id, t]);

  return (
    <Dialog
      title={t('agentAccess.auditDialogTitle', { name: token.name })}
      onClose={onClose}
      wide
      footer={
        <button className="btn btn-primary" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      {error && <div className="usage-error">{error}</div>}
      {!items && !error && <p className="text-[13px] text-ink-3">{t('common.wait')}</p>}
      {items && items.length === 0 && <p className="text-[13px] text-ink-3">{t('agentAccess.auditEmpty')}</p>}
      {items && items.length > 0 && (
        <div className="grid max-h-[420px] gap-2 overflow-y-auto">
          {items.map((row) => {
            const mcpTool =
              row.extra && typeof row.extra.mcp_tool === 'string' ? row.extra.mcp_tool : '';
            return (
              <div
                key={row.id}
                className="rounded-lg border border-line p-2.5 text-[12px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-medium text-ink">
                      {mcpTool ? `mcp:${mcpTool}` : row.action}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                        row.status_code < 400
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-red-500/15 text-red-700 dark:text-red-300'
                      }`}
                    >
                      {row.status_code}
                    </span>
                  </div>
                  <span className="text-ink-3">{formatDateTime(row.created_at, lang)}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 text-ink-3">
                  <span className="font-mono">
                    {row.method} {row.path}
                  </span>
                  {row.client_ip && <span>{row.client_ip}</span>}
                  <span>{row.latency_ms}ms</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

function Copyable({ label, value, onError }: { label: string; value: string; onError?: () => void }) {
  const { t } = useI18n();
  const [copied, copy] = useCopied(onError);
  return (
    <div className="form-row">
      <span>{label}</span>
      <div className="copy-field">
        <code>{value || '…'}</code>
        <button
          type="button"
          className={copied ? 'copied' : ''}
          title={t('keys.copy')}
          aria-label={t('keys.copy')}
          onClick={() => copy(value)}
        >
          <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

function CodeBlock({ code, onError }: { code: string; onError?: () => void }) {
  const { t } = useI18n();
  const [copied, copy] = useCopied(onError);
  return (
    <div className="md-code key-code">
      <pre className="whitespace-pre-wrap break-words">{code}</pre>
      <button
        type="button"
        className="md-copy"
        title={t('keys.copy')}
        aria-label={t('keys.copy')}
        onClick={() => copy(code)}
      >
        <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
      </button>
    </div>
  );
}

function TotpStepUpDialog({
  onClose,
  onVerified,
}: {
  onClose: () => void;
  onVerified: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    const clean = code.replace(/\s+/g, '');
    if (clean.length < 6 || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.totpStepUp(clean);
      await onVerified();
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t('stepUp.title')}
      onClose={onClose}
      footer={
        <>
          {error && <p className="mr-auto text-xs text-[#c2410c]">{error}</p>}
          <button className="btn btn-quiet" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn btn-primary" disabled={code.replace(/\s+/g, '').length < 6 || busy} onClick={submit}>
            {busy ? t('common.wait') : t('stepUp.submit')}
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="text-[13px] leading-relaxed text-ink-2">{t('stepUp.desc')}</p>
        <input
          className="field text-center font-mono text-[18px] tracking-[0.28em]"
          inputMode="numeric"
          maxLength={6}
          placeholder="000000"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          autoFocus
        />
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
