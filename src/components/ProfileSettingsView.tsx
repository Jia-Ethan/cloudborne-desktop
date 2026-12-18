import { openUrl } from '@tauri-apps/plugin-opener';
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react';
import {
  api,
  errorText,
  type AlertWebhookChannelType,
  type AlertWebhookEventType,
  type MembershipOverdraftStatus,
  type PublicSettings,
  type StationInfo,
  type ToolBackupsInfo,
  type User,
  type UserAlertWebhook,
  type UserAlertWebhooksResponse,
  type UserMembershipInfo,
} from '../api';
import { LANGS, useI18n, type Lang } from '../i18n';
import { getEffectiveUserPerks } from '../membership';
import { canUseOnlineTopup } from '../paymentAccess';
import { useTheme, type ThemeMode } from '../theme';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { MembershipCard } from './MembershipCard';
import { StationSwitcher } from './StationSwitcher';

const WEBHOOK_CHANNELS: { id: AlertWebhookChannelType; label: string }[] = [
  { id: 'feishu', label: '飞书 / Feishu' },
  { id: 'wecom', label: '企业微信 / WeCom' },
  { id: 'dingtalk', label: '钉钉 / DingTalk' },
  { id: 'bark', label: 'Bark' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'generic', label: 'Generic Webhook' },
];

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function ProfileSettingsView({
  user,
  membership,
  station,
  publicSettings,
  switchingStation,
  onSwitchStation,
  onRefreshUser,
  onRefreshMembership,
  onOverdraftUpdated,
  onGoRecharge,
  onUseExclusiveGroup,
  onToast,
}: {
  user: User;
  membership: UserMembershipInfo | null;
  station: StationInfo | null;
  publicSettings: PublicSettings | null;
  switchingStation?: boolean;
  onSwitchStation: (target: 'global' | 'cn') => void;
  onRefreshUser: () => Promise<void> | void;
  onRefreshMembership: () => Promise<void> | void;
  onOverdraftUpdated?: (next: MembershipOverdraftStatus) => void;
  onGoRecharge: () => void;
  onUseExclusiveGroup: (groupId: number) => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang, setLang } = useI18n();
  const perks = useMemo(() => getEffectiveUserPerks(membership), [membership]);
  const { mode: theme, setMode: setThemeMode } = useTheme();

  // Account password change
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [revokePats, setRevokePats] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState('');

  // Balance low email notifications
  const [notifyEnabled, setNotifyEnabled] = useState(Boolean(user.balance_notify_enabled));
  const [notifyThreshold, setNotifyThreshold] = useState(
    user.balance_notify_threshold != null ? String(user.balance_notify_threshold) : String(publicSettings?.balance_low_notify_threshold ?? 10),
  );
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);

  // Webhooks + L3 surge threshold
  const [whState, setWhState] = useState<UserAlertWebhooksResponse | null>(null);
  const [whEditing, setWhEditing] = useState<UserAlertWebhook | 'new' | null>(null);
  const [surgeInput, setSurgeInput] = useState('');
  const [surgeBusy, setSurgeBusy] = useState(false);
  const [surgeError, setSurgeError] = useState('');

  // Tool config backups
  const [backups, setBackups] = useState<ToolBackupsInfo | null>(null);
  const [pruning, setPruning] = useState(false);

  useEffect(() => {
    setNotifyEnabled(Boolean(user.balance_notify_enabled));
    if (user.balance_notify_threshold != null) {
      setNotifyThreshold(String(user.balance_notify_threshold));
    }
  }, [user.balance_notify_enabled, user.balance_notify_threshold]);

  const loadAlerts = useCallback(async () => {
    try {
      const res = await api.alertWebhooksList();
      setWhState(res);
      setSurgeInput(res.daily_spend_alert_threshold != null ? String(res.daily_spend_alert_threshold) : '');
    } catch {
      // Older relays or L0/L1 accounts may not expose webhooks
    }
  }, []);

  const loadBackups = useCallback(async () => {
    try {
      setBackups(await api.toolBackupsInfo());
    } catch {
      // Ignore if backend not ready
    }
  }, []);

  useEffect(() => {
    void loadAlerts();
    void loadBackups();
  }, [loadAlerts, loadBackups]);

  function handleTheme(mode: ThemeMode, e: MouseEvent<HTMLButtonElement>) {
    setThemeMode(mode, { x: e.clientX, y: e.clientY });
  }

  async function savePassword() {
    if (!oldPw || !newPw) return;
    if (newPw !== confirmPw) {
      setPwError(t('profile.passwordMismatch'));
      return;
    }
    setPwBusy(true);
    setPwError('');
    try {
      await api.passwordChange(oldPw, newPw, revokePats);
      setOldPw('');
      setNewPw('');
      setConfirmPw('');
      setRevokePats(false);
      onToast(t('profile.passwordChanged'));
    } catch (e) {
      setPwError(errorText(e, t('common.genericError')));
    } finally {
      setPwBusy(false);
    }
  }

  async function saveNotify() {
    setNotifyBusy(true);
    try {
      const th = Number(notifyThreshold);
      await api.profileUpdate({
        balance_notify_enabled: notifyEnabled,
        balance_notify_threshold: Number.isFinite(th) && th >= 0 ? th : null,
      });
      await onRefreshUser();
      onToast(t('profile.notifySaved'));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setNotifyBusy(false);
    }
  }

  async function sendEmailCode() {
    if (!newEmail.trim()) return;
    setEmailBusy(true);
    try {
      await api.notifyEmailSendCode(newEmail.trim());
      setCodeSent(true);
      onToast(t('common.copied').replace(/.*/, `${newEmail.trim()}`));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setEmailBusy(false);
    }
  }

  async function verifyExtraEmail() {
    if (!newEmail.trim() || !emailCode.trim()) return;
    setEmailBusy(true);
    try {
      await api.notifyEmailVerify(newEmail.trim(), emailCode.trim());
      setNewEmail('');
      setEmailCode('');
      setCodeSent(false);
      await onRefreshUser();
      onToast(t('profile.notifySaved'));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setEmailBusy(false);
    }
  }

  async function saveSurgeThreshold() {
    const trimmed = surgeInput.trim();
    let parsed: number | null = null;
    if (trimmed !== '') {
      if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
        setSurgeError(t('common.genericError'));
        return;
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) {
        setSurgeError(t('common.genericError'));
        return;
      }
      parsed = n;
    }
    setSurgeError('');
    setSurgeBusy(true);
    try {
      await api.alertSettingsUpdate(parsed);
      await loadAlerts();
      onToast(t('profile.surgeSaved'));
    } catch (e) {
      setSurgeError(errorText(e, t('common.genericError')));
    } finally {
      setSurgeBusy(false);
    }
  }

  async function pruneBackups() {
    setPruning(true);
    try {
      const res = await api.toolBackupsPrune(3);
      await loadBackups();
      onToast(res.removed > 0 ? t('profile.backupsPruned', { removed: res.removed }) : t('profile.backupsClean'));
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setPruning(false);
    }
  }

  const extraEmails = user.balance_notify_extra_emails ?? [];
  const maxWebhooks = whState?.max_channels ?? perks.max_webhook_channels;
  const webhooks = whState?.items ?? [];

  return (
    <div className="main-scroll">
      <div className="main-column space-y-5">
        {membership && membership.enabled && (
          <div className="rise" style={{ '--i': 0 } as CSSProperties}>
            <MembershipCard
              membership={membership}
              canRecharge={canUseOnlineTopup(publicSettings, user)}
              onRecharge={onGoRecharge}
              onCreateKeyForGroup={onUseExclusiveGroup}
              onSwitchToGlobal={() => onSwitchStation('global')}
              onToast={onToast}
              onOverdraftUpdated={onOverdraftUpdated}
              onIdentityUpdated={() => {
                void onRefreshMembership();
                void onRefreshUser();
              }}
            />
          </div>
        )}

        {/* Desktop Preferences: Theme, Language, Station, Backups */}
        <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
          <div className="flex items-center gap-2">
            <Icon name="sliders" className="size-4 text-ink-2" />
            <h2 className="text-[15px] font-semibold">{t('profile.prefsTitle')}</h2>
          </div>

          <div className="settings-row">
            <div>
              <div className="text-[13.5px] font-medium">{t('theme.label')}</div>
            </div>
            <div className="seg seg-sm" role="radiogroup">
              {(['system', 'light', 'dark'] as ThemeMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={theme === m}
                  className={theme === m ? 'on' : ''}
                  onClick={(e) => handleTheme(m, e)}
                >
                  <Icon name={m === 'system' ? 'monitor' : m === 'light' ? 'sun' : 'moon'} className="mr-1 inline size-3.5" />
                  {t(`theme.${m}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="text-[13.5px] font-medium">{t('menu.language')}</div>
            <div className="seg seg-sm" role="radiogroup">
              {LANGS.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  role="radio"
                  aria-checked={lang === l.id}
                  className={lang === l.id ? 'on' : ''}
                  onClick={() => setLang(l.id as Lang)}
                >
                  {l.name}
                </button>
              ))}
            </div>
          </div>

          {station?.can_switch && (
            <div className="settings-row">
              <div>
                <div className="text-[13.5px] font-medium">{station.id === 'cn' ? t('station.cn') : t('station.global')}</div>
                <div className="text-xs text-ink-3 font-mono">{station.origin}</div>
              </div>
              <StationSwitcher station={station} busy={switchingStation} onSwitch={onSwitchStation} />
            </div>
          )}

          {backups && (
            <div className="settings-row">
              <div>
                <div className="text-[13.5px] font-medium">{t('profile.backupsTitle')}</div>
                <div className="text-xs text-ink-3 tabular-nums">
                  {t('profile.backupsSummary', { count: backups.count, size: formatBytes(backups.total_bytes) })}
                </div>
              </div>
              <button className="btn btn-quiet h-8 px-3 text-xs" disabled={pruning || backups.count === 0} onClick={pruneBackups}>
                {pruning ? t('common.wait') : t('profile.backupsPrune')}
              </button>
            </div>
          )}

          {(publicSettings?.icp_number || publicSettings?.public_security_beian_number) && (
            <div className="settings-row text-xs text-ink-3">
              <div className="flex flex-wrap gap-4">
                {publicSettings.icp_number && (
                  <button
                    type="button"
                    className="hover:underline"
                    onClick={() => publicSettings.icp_url && openUrl(publicSettings.icp_url).catch(() => {})}
                  >
                    {publicSettings.icp_number}
                  </button>
                )}
                {publicSettings.public_security_beian_number && (
                  <button
                    type="button"
                    className="hover:underline"
                    onClick={() =>
                      publicSettings.public_security_beian_url && openUrl(publicSettings.public_security_beian_url).catch(() => {})
                    }
                  >
                    {publicSettings.public_security_beian_number}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Low-Balance Email Alerts */}
        <section className="card settings-section rise" style={{ '--i': 2 } as CSSProperties}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">{t('profile.notifyTitle')}</h2>
            <label className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer">
              <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} />
              {t('profile.notifyEnabled')}
            </label>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <label className="form-row w-44">
              <span>{t('profile.notifyThreshold')}</span>
              <input
                className="field tabular-nums"
                inputMode="decimal"
                value={notifyThreshold}
                onChange={(e) => setNotifyThreshold(e.target.value.replace(/[^\d.]/g, ''))}
              />
            </label>
            <button className="btn btn-primary h-9" disabled={notifyBusy} onClick={saveNotify}>
              {notifyBusy ? t('common.wait') : t('keys.save')}
            </button>
          </div>

          <div className="border-t border-line pt-3 space-y-2.5">
            <div className="text-xs font-medium text-ink-2">
              {t('profile.notifyEmails', { used: extraEmails.length, max: perks.max_notify_emails })}
            </div>
            {extraEmails.map((em) => (
              <div key={em.email} className="flex items-center justify-between gap-2 rounded-lg border border-line bg-field px-3 py-2 text-xs">
                <span className="truncate font-mono">{em.email}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    className="btn btn-quiet h-7 px-2 text-[11px]"
                    onClick={async () => {
                      await api.notifyEmailToggle(em.email, !em.disabled).catch(() => {});
                      await onRefreshUser();
                    }}
                  >
                    {em.disabled ? t('keys.enable') : t('keys.disable')}
                  </button>
                  <button
                    type="button"
                    className="icon-button danger"
                    onClick={async () => {
                      await api.notifyEmailRemove(em.email).catch(() => {});
                      await onRefreshUser();
                    }}
                  >
                    <Icon name="trash" className="size-3.5" />
                  </button>
                </div>
              </div>
            ))}

            {extraEmails.length < perks.max_notify_emails && (
              <div className="flex flex-wrap gap-2">
                <input
                  className="field h-9 flex-1 min-w-[200px] text-xs"
                  type="email"
                  value={newEmail}
                  placeholder={t('profile.notifyAddEmail')}
                  onChange={(e) => setNewEmail(e.target.value)}
                />
                {!codeSent ? (
                  <button className="btn btn-quiet h-9 text-xs" disabled={emailBusy || !newEmail.trim()} onClick={sendEmailCode}>
                    {t('profile.notifySendCode')}
                  </button>
                ) : (
                  <>
                    <input
                      className="field h-9 w-28 font-mono text-xs"
                      value={emailCode}
                      placeholder={t('profile.notifyCode')}
                      onChange={(e) => setEmailCode(e.target.value)}
                    />
                    <button className="btn btn-primary h-9 text-xs" disabled={emailBusy || !emailCode.trim()} onClick={verifyExtraEmail}>
                      {t('profile.notifyBind')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Alert Webhooks & L3 Daily Surge Guard */}
        <section className="card settings-section rise" style={{ '--i': 3 } as CSSProperties}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[15px] font-semibold">{t('profile.webhooksTitle')}</h2>
              <p className="text-xs text-ink-3">
                {maxWebhooks > 0
                  ? t('profile.webhooksCount', { used: webhooks.length, max: maxWebhooks })
                  : t('profile.webhooksLocked')}
              </p>
            </div>
            {maxWebhooks > 0 && webhooks.length < maxWebhooks && (
              <button className="btn btn-quiet h-8 px-3 text-xs" onClick={() => setWhEditing('new')}>
                <Icon name="plus" className="size-3.5" />
                {t('profile.webhookAdd')}
              </button>
            )}
          </div>

          {webhooks.length > 0 && (
            <div className="grid gap-2">
              {webhooks.map((wh) => (
                <div key={wh.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-field p-3 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <b className="text-[13px]">{wh.name}</b>
                      <span className="rounded bg-quiet px-1.5 py-0.5 text-[10.5px] uppercase text-ink-2">{wh.channel_type}</span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-ink-3">{wh.url_masked}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      className="btn btn-quiet h-7 px-2.5 text-[11px]"
                      onClick={async () => {
                        try {
                          const r = await api.alertWebhookTest(wh.id);
                          onToast(r.ok ? t('profile.webhookTestOk') : r.message);
                        } catch (e) {
                          onToast(errorText(e, t('common.genericError')));
                        }
                      }}
                    >
                      {t('profile.webhookTest')}
                    </button>
                    <button className="icon-button" onClick={() => setWhEditing(wh)}>
                      <Icon name="edit" className="size-3.5" />
                    </button>
                    <button
                      className="icon-button danger"
                      onClick={async () => {
                        try {
                          await api.alertWebhookDelete(wh.id);
                          onToast(t('profile.webhookDeleted'));
                          await loadAlerts();
                        } catch (e) {
                          onToast(errorText(e, t('common.genericError')));
                        }
                      }}
                    >
                      <Icon name="trash" className="size-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {(perks.daily_spend_alert_enabled || whState?.daily_spend_alert_enabled) && (
            <div className="space-y-1.5 border-t border-line pt-3">
              <div className="flex flex-wrap items-end gap-2">
                <label className="form-row w-56">
                  <span>{t('profile.surgeTitle')}</span>
                  <input
                    className="field tabular-nums"
                    inputMode="decimal"
                    value={surgeInput}
                    placeholder={t('profile.surgePlaceholder')}
                    onChange={(e) => {
                      setSurgeInput(e.target.value.replace(/[^\d.]/g, ''));
                      setSurgeError('');
                    }}
                  />
                </label>
                <button className="btn btn-quiet h-9" disabled={surgeBusy} onClick={saveSurgeThreshold}>
                  {surgeBusy ? t('common.wait') : t('keys.save')}
                </button>
              </div>
              {surgeError && <p className="text-xs text-[#c2410c]">{surgeError}</p>}
            </div>
          )}
        </section>

        {/* Account & Security */}
        <section className="card settings-section rise" style={{ '--i': 4 } as CSSProperties}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Icon name="shield" className="size-4 text-ink-2" />
              <h2 className="text-[15px] font-semibold">{t('profile.account')}</h2>
            </div>
            {station?.origin && (
              <button
                className="btn btn-quiet h-8 px-3 text-xs"
                onClick={() => openUrl(`${station.origin.replace(/\/+$/, '')}/profile`).catch(() => {})}
              >
                <Icon name="externalLink" className="size-3.5" />
                {t('profile.managePasskeys')}
              </button>
            )}
          </div>

          {publicSettings?.password_managed_by_primary ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-field p-3 text-xs text-ink-2">
              <span>{t('profile.primaryPasswordHint')}</span>
              {station?.can_switch && (
                <button className="btn btn-quiet h-7 px-2.5 text-xs" onClick={() => onSwitchStation('global')}>
                  {t('station.switchToGlobal')}
                </button>
              )}
            </div>
          ) : (
            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void savePassword();
              }}
            >
              <div className="grid gap-2.5 sm:grid-cols-3">
                <label className="form-row">
                  <span>{t('profile.oldPassword')}</span>
                  <input className="field" type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} />
                </label>
                <label className="form-row">
                  <span>{t('profile.newPassword')}</span>
                  <input className="field" type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} />
                </label>
                <label className="form-row">
                  <span>{t('profile.confirmPassword')}</span>
                  <input className="field" type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer">
                  <input type="checkbox" checked={revokePats} onChange={(e) => setRevokePats(e.target.checked)} />
                  {t('profile.revokePats')}
                </label>
                <button className="btn btn-primary h-9" disabled={pwBusy || !oldPw || !newPw || !confirmPw}>
                  {pwBusy ? t('common.wait') : t('profile.password')}
                </button>
              </div>
              {pwError && <p className="text-xs text-[#c2410c]">{pwError}</p>}
            </form>
          )}
        </section>
      </div>

      {whEditing && (
        <WebhookDialog
          editing={whEditing === 'new' ? undefined : whEditing}
          allowSurge={Boolean(perks.daily_spend_alert_enabled || whState?.daily_spend_alert_enabled)}
          onClose={() => setWhEditing(null)}
          onSaved={async () => {
            setWhEditing(null);
            onToast(t('profile.webhookSaved'));
            await loadAlerts();
          }}
        />
      )}
    </div>
  );
}

function WebhookDialog({
  editing,
  allowSurge,
  onClose,
  onSaved,
}: {
  editing?: UserAlertWebhook;
  allowSurge: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(editing?.name ?? '');
  const [channelType, setChannelType] = useState<AlertWebhookChannelType>(editing?.channel_type ?? 'feishu');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<AlertWebhookEventType[]>(editing?.events?.length ? editing.events : ['balance_low']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function toggleEvent(ev: AlertWebhookEventType) {
    setEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  }

  const ready = name.trim().length > 0 && (Boolean(editing) || url.trim().length > 0) && events.length > 0;

  async function save() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        channel_type: channelType,
        events,
        enabled: true,
      };
      if (url.trim()) payload.url = url.trim();
      if (secret.trim()) payload.secret = secret.trim();
      if (editing) {
        await api.alertWebhookUpdate(editing.id, payload);
      } else {
        await api.alertWebhookCreate(payload);
      }
      onSaved();
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={editing ? t('profile.webhookEdit') : t('profile.webhookAdd')}
      onClose={onClose}
      footer={
        <>
          {error && <p className="mr-auto text-xs text-[#c2410c]">{error}</p>}
          <button className="btn btn-quiet" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn btn-primary" disabled={!ready || busy} onClick={save}>
            {busy ? t('common.wait') : t('keys.save')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="form-row">
          <span>{t('profile.webhookName')}</span>
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <label className="form-row">
          <span>{t('profile.webhookType')}</span>
          <select className="field" value={channelType} onChange={(e) => setChannelType(e.target.value as AlertWebhookChannelType)}>
            {WEBHOOK_CHANNELS.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="form-row">
          <span>{t('profile.webhookUrl')}</span>
          <input
            className="field font-mono text-xs"
            value={url}
            placeholder={editing ? editing.url_masked : 'https://...'}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <label className="form-row">
          <span>{t('profile.webhookSecret')}</span>
          <input className="field font-mono text-xs" value={secret} onChange={(e) => setSecret(e.target.value)} />
        </label>
        <div className="form-row">
          <span>{t('profile.webhookEvents')}</span>
          <div className="flex flex-wrap gap-3 text-xs">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={events.includes('balance_low')} onChange={() => toggleEvent('balance_low')} />
              {t('profile.webhookEventLow')}
            </label>
            {allowSurge && (
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={events.includes('daily_spend_surge')} onChange={() => toggleEvent('daily_spend_surge')} />
                {t('profile.webhookEventSurge')}
              </label>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
