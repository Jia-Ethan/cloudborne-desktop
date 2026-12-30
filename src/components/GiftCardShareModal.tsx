import { useEffect, useMemo, useState } from 'react';
import { api, errorText, type GiftCard, type GiftCardTheme } from '../api';
import { useI18n } from '../i18n';
import {
  GIFT_CARD_GREETING_PRESETS,
  GIFT_CARD_THEMES,
  PURCHASABLE_GIFT_CARD_THEMES,
  buildGiftCardShareUrl,
  exportGiftCardPosterPng,
  getGiftCardThemeSpec,
} from '../utils/giftCards';
import { Dialog } from './Dialog';
import { GiftCardVisual } from './GiftCardVisual';
import { Icon } from './Icon';

export function GiftCardShareModal({
  card,
  owned = true,
  onClose,
  onUpdated,
  onClaimed,
  onToast,
}: {
  card: GiftCard;
  owned?: boolean;
  onClose: () => void;
  onUpdated?: (card: GiftCard) => void;
  onClaimed?: (card: GiftCard, newBalance?: number) => void;
  onToast: (msg: string) => void;
}) {
  const { lang } = useI18n();
  const isZh = lang.startsWith('zh');

  const [origin, setOrigin] = useState('');
  const [flipped, setFlipped] = useState(false);
  const [editing, setEditing] = useState(false);
  const [theme, setTheme] = useState<GiftCardTheme>(card.theme || 'cloud');
  const [greeting, setGreeting] = useState(card.greeting || '');
  const [senderName, setSenderName] = useState(card.sender_name || '');
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    setFlipped(false);
    setEditing(false);
    setTheme(card.theme || 'cloud');
    setGreeting(card.greeting || '');
    setSenderName(card.sender_name || '');
  }, [card.id, card.theme, card.greeting, card.sender_name]);

  useEffect(() => {
    let alive = true;
    api
      .relayOrigin()
      .then((o) => {
        if (alive && o) setOrigin(o);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const themeSpec = useMemo(() => getGiftCardThemeSpec(editing ? theme : card.theme), [editing, theme, card.theme]);
  const canManageUnused = Boolean(owned && card.status === 'unused');
  const shareUrl = useMemo(() => buildGiftCardShareUrl(card.share_token, origin), [card.share_token, origin]);
  const selectableThemes =
    card.source === 'lottery' || card.theme === 'pearl' ? GIFT_CARD_THEMES : PURCHASABLE_GIFT_CARD_THEMES;

  const title = isZh
    ? `栖云礼笺 · $${card.value.toFixed(2)}`
    : `Cloudborne Gift Card · $${card.value.toFixed(2)}`;

  function formatDate(iso: string): string {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return iso;
    return new Date(ts).toLocaleDateString(isZh ? 'zh-CN' : 'en-US');
  }

  async function copyShareLink() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      onToast(isZh ? '礼笺专属链接已复制，可直接发给好友拆封' : 'Gift link copied');
    } catch {
      onToast(isZh ? '复制失败，请手动复制' : 'Copy failed');
    }
  }

  async function copyGiftText() {
    const wish = (card.greeting || '').trim() || (isZh ? themeSpec.defaultWishZh : themeSpec.defaultWishEn);
    const lines = isZh
      ? [
          `🎁 送你一张栖云（Cloudborne）$${card.value.toFixed(2)} 礼品卡`,
          `「${wish}」`,
          shareUrl ? `拆封链接：${shareUrl}` : '',
          `兑换码：${card.code}`,
        ].filter(Boolean)
      : [
          `🎁 You received a $${card.value.toFixed(2)} Cloudborne Gift Card`,
          `"${wish}"`,
          shareUrl ? `Open gift: ${shareUrl}` : '',
          `Code: ${card.code}`,
        ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      onToast(isZh ? '礼卡文案与兑换码已复制' : 'Gift card message copied');
    } catch {
      onToast(isZh ? '复制失败' : 'Copy failed');
    }
  }

  async function downloadPoster() {
    if (exporting) return;
    setExporting(true);
    try {
      const blob = await exportGiftCardPosterPng(card, { isZh, shareUrl });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cloudborne-gift-${card.code || card.id}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onToast(isZh ? '高清礼卡海报已保存' : 'Gift poster saved');
    } catch {
      onToast(isZh ? '导出海报失败' : 'Failed to export poster');
    } finally {
      setExporting(false);
    }
  }

  async function handleSaveEdit() {
    if (saving || !card.id) return;
    setSaving(true);
    try {
      const updated = await api.giftCardUpdate(card.id, {
        theme,
        greeting: greeting.trim(),
        sender_name: senderName.trim(),
      });
      setEditing(false);
      onUpdated?.(updated);
      onToast(isZh ? '礼笺内容已更新' : 'Gift card updated');
    } catch (e) {
      onToast(errorText(e, isZh ? '保存失败' : 'Failed to save'));
    } finally {
      setSaving(false);
    }
  }

  async function handleRotateLink() {
    if (rotating || !card.id) return;
    setRotating(true);
    try {
      const updated = await api.giftCardRotateShare(card.id);
      onUpdated?.(updated);
      onToast(isZh ? '已生成新分享链接，旧链接已立即失效' : 'New share link generated');
    } catch (e) {
      onToast(errorText(e, isZh ? '重置失败' : 'Failed to rotate link'));
    } finally {
      setRotating(false);
    }
  }

  async function handleSelfClaim() {
    if (claiming) return;
    setClaiming(true);
    try {
      const res = await api.giftCardClaim({ code: card.code });
      onClaimed?.(res.card, res.new_balance);
      onToast(
        isZh
          ? `已自用兑入 $${card.value.toFixed(2)} 到账户余额`
          : `Redeemed $${card.value.toFixed(2)} to your balance`,
      );
      onClose();
    } catch (e) {
      onToast(errorText(e, isZh ? '兑入失败' : 'Claim failed'));
    } finally {
      setClaiming(false);
    }
  }

  return (
    <Dialog wide title={title} onClose={onClose}>
      <div className="space-y-4">
        <div
          className={`flex flex-col items-center gap-2.5 rounded-2xl p-5 ${
            themeSpec.isDarkStage ? 'bg-[#121216] text-white' : 'bg-[#F4F0E8] dark:bg-black/30'
          }`}
        >
          <div className="w-full max-w-[380px]">
            <GiftCardVisual
              theme={editing ? theme : card.theme}
              value={card.value}
              greeting={editing ? greeting : card.greeting}
              senderName={editing ? senderName : card.sender_name}
              code={card.code}
              source={card.source}
              expiresAt={card.expires_at}
              size="md"
              flippable
              flipped={flipped}
              onFlippedChange={setFlipped}
            />
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 text-xs opacity-75">
            <button type="button" className="underline-offset-2 hover:underline" onClick={() => setFlipped((v) => !v)}>
              {flipped
                ? isZh
                  ? '翻转查看卡面'
                  : 'Show front'
                : isZh
                  ? '轻点翻转背面查看卡密'
                  : 'Flip to view code'}
            </button>
            {card.status === 'used' && card.claimed_by_label && (
              <span>
                · {isZh ? `已被 ${card.claimed_by_label} 领取` : `Claimed by ${card.claimed_by_label}`}
              </span>
            )}
            {card.status !== 'used' && card.expires_at && (
              <span>· {isZh ? `有效期至 ${formatDate(card.expires_at)}` : `Expires ${formatDate(card.expires_at)}`}</span>
            )}
          </div>
        </div>

        {canManageUnused && (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {shareUrl && (
              <button type="button" className="btn btn-primary h-9 px-3 text-xs" onClick={() => void copyShareLink()}>
                <Icon name="externalLink" className="size-3.5" />
                {isZh ? '复制礼笺链接' : 'Copy Link'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-quiet h-9 px-3 text-xs"
              disabled={exporting}
              onClick={() => void downloadPoster()}
            >
              <Icon name="download" className="size-3.5" />
              {exporting ? (isZh ? '生成中…' : 'Saving…') : isZh ? '保存高清礼图' : 'Save Poster'}
            </button>
            <button type="button" className="btn btn-quiet h-9 px-3 text-xs" onClick={() => void copyGiftText()}>
              <Icon name="copy" className="size-3.5" />
              {isZh ? '复制卡密文本' : 'Copy Code'}
            </button>
            <button
              type="button"
              className="btn btn-quiet h-9 px-3 text-xs"
              disabled={claiming}
              onClick={() => void handleSelfClaim()}
            >
              <Icon name="gift" className="size-3.5" />
              {claiming ? (isZh ? '兑入中…' : 'Claiming…') : isZh ? '自用兑入余额' : 'Redeem Myself'}
            </button>
          </div>
        )}

        {canManageUnused && card.id > 0 && (
          <div className="rounded-xl border border-line bg-field p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-[13px] font-semibold">{isZh ? '定制寄语与署名' : 'Customize Greeting & Signature'}</h4>
              {!editing && (
                <button type="button" className="text-xs font-medium text-accent hover:underline" onClick={() => setEditing(true)}>
                  {isZh ? '编辑礼笺' : 'Edit'}
                </button>
              )}
            </div>

            {editing ? (
              <div className="space-y-3">
                {selectableThemes.length > 1 && (
                  <div className="flex flex-wrap gap-1.5">
                    {selectableThemes.map((th) => (
                      <button
                        key={th.id}
                        type="button"
                        onClick={() => setTheme(th.id)}
                        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all ${
                          theme === th.id
                            ? 'border-accent bg-accent/10 font-semibold text-ink'
                            : 'border-line text-ink-2 hover:border-ink-3'
                        }`}
                      >
                        <span
                          className="inline-block h-3 w-4 rounded-sm border border-black/15"
                          style={{ background: th.swatchGradient }}
                        />
                        <span>{isZh ? th.nameZh : th.nameEn}</span>
                      </button>
                    ))}
                  </div>
                )}

                <label className="form-row">
                  <span>{isZh ? '赠礼寄语（最多 120 字）' : 'Personal Greeting (max 120 chars)'}</span>
                  <input
                    className="field"
                    maxLength={120}
                    value={greeting}
                    placeholder={isZh ? '写一句想对好友说的话…' : 'Write a warm note…'}
                    onChange={(e) => setGreeting(e.target.value)}
                  />
                </label>

                <div className="flex flex-wrap gap-1.5">
                  {GIFT_CARD_GREETING_PRESETS.map((preset) => (
                    <button
                      key={preset.labelEn}
                      type="button"
                      className="rounded-full bg-quiet px-2.5 py-0.5 text-[11px] text-ink-2 hover:text-ink"
                      onClick={() => setGreeting(isZh ? preset.textZh : preset.textEn)}
                    >
                      {isZh ? preset.labelZh : preset.labelEn}
                    </button>
                  ))}
                </div>

                <label className="form-row">
                  <span>{isZh ? '署名人（可选）' : 'From (optional)'}</span>
                  <input
                    className="field"
                    maxLength={40}
                    value={senderName}
                    placeholder={isZh ? '你的昵称或署名' : 'Your name'}
                    onChange={(e) => setSenderName(e.target.value)}
                  />
                </label>

                <div className="flex justify-end gap-2">
                  <button type="button" className="btn btn-quiet h-8 px-3 text-xs" onClick={() => setEditing(false)}>
                    {isZh ? '取消' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary h-8 px-3 text-xs"
                    disabled={saving}
                    onClick={() => void handleSaveEdit()}
                  >
                    {saving ? (isZh ? '保存中…' : 'Saving…') : isZh ? '保存修改' : 'Save'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <p className="text-[13px] text-ink-2">
                  {card.greeting || (isZh ? themeSpec.defaultWishZh : themeSpec.defaultWishEn)}
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
                  <span>{card.sender_name ? `From ${card.sender_name}` : isZh ? '未填写署名' : 'No signature'}</span>
                  {card.share_token && (
                    <button
                      type="button"
                      className="text-warn hover:underline"
                      disabled={rotating}
                      onClick={() => void handleRotateLink()}
                    >
                      {rotating ? (isZh ? '重置中…' : 'Resetting…') : isZh ? '重置分享链接（作废旧链接）' : 'Rotate share link'}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
