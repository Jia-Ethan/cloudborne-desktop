import { useState } from 'react';
import { api, errorText } from '../api';
import { useI18n } from '../i18n';
import { useBlockAutoUpdate } from '../update';
import { Dialog } from './Dialog';

export function TotpStepUpDialog({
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
  useBlockAutoUpdate(true);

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
