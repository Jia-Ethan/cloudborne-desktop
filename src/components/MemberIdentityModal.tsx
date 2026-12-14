import { useState, type FormEvent } from 'react';
import { api, errorText, type UserMembershipInfo } from '../api';
import { useI18n } from '../i18n';
import { getTierSealChar, normalizeTierCode } from '../membership';
import { Dialog } from './Dialog';
import { MemberSeal } from './MemberSeal';

export function MemberIdentityModal({
  membership,
  onClose,
  onSaved,
}: {
  membership: UserMembershipInfo;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh-CN';
  const code = normalizeTierCode(membership.current_tier.code);
  const isL3 = code === 'L3';
  const readOnly = membership.identity_read_only === true;
  const presets = membership.identity?.presets ?? [];

  const [displayName, setDisplayName] = useState(membership.identity?.display_name ?? '');
  const [presetId, setPresetId] = useState(membership.identity?.preset_id || 'default');
  const [customTitle, setCustomTitle] = useState(membership.identity?.custom_title ?? '');
  const [customSeal, setCustomSeal] = useState(membership.identity?.custom_seal ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const previewPreset = presets.find((p) => p.id === presetId);
  const previewSeal =
    (isL3 && customSeal.trim()) ||
    (previewPreset ? (zh ? previewPreset.seal_zh : previewPreset.seal_en) : '') ||
    getTierSealChar(code, zh);

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (readOnly || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.membershipUpdateIdentity(
        isL3
          ? {
              display_name: displayName.trim(),
              preset_id: presetId,
              custom_title: customTitle.trim(),
              custom_seal: customSeal.trim(),
            }
          : { preset_id: presetId },
      );
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err, t('common.genericError')));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t('member.identityTitle')}
      onClose={onClose}
      footer={
        <>
          {error && <p className="mr-auto text-[13px] text-err">{error}</p>}
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {t('common.cancel')}
          </button>
          {!readOnly && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
              {busy ? t('common.wait') : t('member.identitySave')}
            </button>
          )}
        </>
      }
    >
      <form className="form-grid" onSubmit={save}>
        {readOnly && <p className="usage-error">{t('member.identityReadOnly')}</p>}

        <div className="flex items-center gap-3 rounded-xl border border-line bg-black/[0.02] p-3 dark:bg-white/[0.03]">
          <MemberSeal tier={code} label={previewSeal} size="md" variant="paper" />
          <div className="min-w-0">
            <b className="block truncate text-[14px]">
              {(isL3 && customTitle.trim()) ||
                (previewPreset ? (zh ? previewPreset.title_zh : previewPreset.title_en) : '') ||
                t(`member.tier.${code}`)}
            </b>
            <span className="text-[12px] text-ink-3">{displayName || 'Cloudborne'}</span>
          </div>
        </div>

        {presets.length > 0 && (
          <div className="form-row">
            <span>{t('member.identityPreset')}</span>
            <div className="flex flex-wrap gap-2">
              {presets.map((p) => {
                const label = zh ? p.title_zh : p.title_en;
                const active = presetId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={readOnly}
                    className={`btn h-9 px-3 text-[13px] ${active ? 'btn-primary' : 'btn-quiet'}`}
                    onClick={() => setPresetId(p.id)}
                  >
                    <span>{zh ? p.seal_zh : p.seal_en}</span>
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {isL3 && (
          <>
            <label className="form-row">
              <span>{t('member.identityDisplayName')}</span>
              <input
                className="field"
                value={displayName}
                disabled={readOnly}
                maxLength={64}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </label>
            <label className="form-row">
              <span>{t('member.identityCustomTitle')}</span>
              <input
                className="field"
                value={customTitle}
                disabled={readOnly}
                maxLength={16}
                onChange={(e) => setCustomTitle(e.target.value)}
              />
            </label>
            <label className="form-row">
              <span>{t('member.identityCustomSeal')}</span>
              <input
                className="field"
                value={customSeal}
                disabled={readOnly}
                maxLength={2}
                onChange={(e) => setCustomSeal(e.target.value)}
              />
            </label>
          </>
        )}
      </form>
    </Dialog>
  );
}
