import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, errorText, type GiftCard, type RedeemItem } from '../api';
import { useI18n } from '../i18n';
import { dollars } from '../lottery';
import { direction, historyTitle, historyValue, redeemedText } from '../redeem';
import { GiftCardShareModal } from './GiftCardShareModal';
import { GiftCardVisual } from './GiftCardVisual';
import { Icon } from './Icon';
import { InviteCard } from './InviteCard';
import { TokenPackCard } from './TokenPackCard';
import { TransferCard } from './TransferCard';
import { when } from './WinnerSheet';

const PAGE = 20;

/** Redeem gift cards & codes, manage owned/received Gift Card wallet, time-limited token packs, transfers and invites, then ledger history. */
export function RedeemView({
  balance,
  embedded = false,
  hideTransfer = false,
  onBuyGiftCard,
  onRedeemed,
  onToast,
}: {
  balance: number;
  embedded?: boolean;
  hideTransfer?: boolean;
  onBuyGiftCard?: () => void;
  onRedeemed: () => void;
  onToast: (m: string) => void;
}) {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ text: string; key: number } | null>(null);
  const [packsVersion, setPacksVersion] = useState(0);
  const [items, setItems] = useState<RedeemItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [ownedCards, setOwnedCards] = useState<GiftCard[]>([]);
  const [receivedCards, setReceivedCards] = useState<GiftCard[]>([]);
  const [cardsLoading, setCardsLoading] = useState(false);
  const [cardTab, setCardTab] = useState<'ready' | 'sent' | 'received'>('ready');
  const [activeCard, setActiveCard] = useState<{ card: GiftCard; owned: boolean } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

  const loadGiftCards = useCallback(async () => {
    setCardsLoading(true);
    try {
      const res = await api.giftCardsMine();
      if (!alive.current) return;
      setOwnedCards(res.owned ?? []);
      setReceivedCards(res.received ?? []);
    } catch {
      // Older relays without /api/v1/gift-cards/mine stay silent and keep redeem working.
    } finally {
      if (alive.current) setCardsLoading(false);
    }
  }, []);

  const load = useCallback(
    async (page: number) => {
      setLoading(true);
      try {
        const r = await api.redeemHistory(page, PAGE);
        if (!alive.current) return;
        // A change that lands between pages shifts the list by one; skip what is already shown.
        setItems((prev) => {
          if (page === 1 || !prev) return r.items;
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...r.items.filter((x) => !seen.has(x.id))];
        });
        setTotal(r.total);
        setListError('');
      } catch (e) {
        if (alive.current) setListError(errorText(e, t('common.genericError')));
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    alive.current = true;
    load(1);
    void loadGiftCards();
    return () => {
      alive.current = false;
    };
  }, [load, loadGiftCards]);

  const readyCards = useMemo(() => ownedCards.filter((c) => c.status === 'unused'), [ownedCards]);
  const sentCards = useMemo(() => ownedCards.filter((c) => c.status !== 'unused'), [ownedCards]);
  const visibleCards = cardTab === 'ready' ? readyCards : cardTab === 'sent' ? sentCards : receivedCards;
  const hasAnyGiftCard = ownedCards.length > 0 || receivedCards.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError('');
    setDone(null);
    try {
      const r = await api.redeem(code);
      setDone({ text: redeemedText(r, t), key: Date.now() });
      setCode('');
      onRedeemed();
      load(1);
      void loadGiftCards();
      if (r.type === 'token_pack') setPacksVersion((v) => v + 1);
    } catch (err) {
      setError(errorText(err, t('common.genericError')));
      input.current?.select();
    } finally {
      setBusy(false);
    }
  }

  async function paste() {
    const text = await navigator.clipboard.readText().catch(() => '');
    if (text.trim()) {
      setCode(text.trim());
      setError('');
    }
    input.current?.focus();
  }

  const content = (
    <>
      {!embedded && (
        <section className="redeem-hero rise" style={{ '--i': 0 } as CSSProperties}>
          <span className="redeem-hero-label">{t('redeem.balance')}</span>
          <span className="redeem-hero-amount">{dollars(balance)}</span>
          <Icon name="ticket" className="redeem-hero-glyph" />
        </section>
      )}

      <form className="card redeem-card rise" style={{ '--i': 1 } as CSSProperties} onSubmit={submit}>
        <div className="flex items-center justify-between gap-2">
          <h2>{t('redeem.title')}</h2>
          {onBuyGiftCard && (
            <button type="button" className="btn btn-quiet h-8 px-3 text-xs" onClick={onBuyGiftCard}>
              <Icon name="gift" className="size-3.5" />
              {isZh ? '购买礼品卡送好友' : 'Buy Gift Card'}
            </button>
          )}
        </div>
        <div className={`redeem-field ${error ? 'bad' : ''}`}>
          <Icon name="ticket" className="size-[18px] text-ink-3" />
          <input
            ref={input}
            value={code}
            placeholder={t('redeem.placeholder')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            autoFocus={!embedded}
            onChange={(e) => {
              setCode(e.target.value);
              setError('');
            }}
          />
          {!code && (
            <button type="button" className="redeem-paste" onClick={paste}>
              {t('redeem.paste')}
            </button>
          )}
        </div>
        <button className="btn btn-primary h-11 w-full" disabled={busy || !code.trim()}>
          {busy ? t('redeem.busy') : t('redeem.submit')}
        </button>
        {error ? (
          <p className="redeem-note bad">{error}</p>
        ) : done ? (
          <p key={done.key} className="redeem-note ok">
            <Icon name="check" className="size-4" />
            {done.text}
          </p>
        ) : (
          <p className="redeem-note">{t('redeem.hint')}</p>
        )}
      </form>

      {/* My Gift Card Wallet */}
      {(hasAnyGiftCard || onBuyGiftCard) && (
        <section className="card usage-card rise" style={{ '--i': 1.5 } as CSSProperties}>
          <div className="usage-card-head flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <h2>{isZh ? '我的礼卡夹' : 'My Gift Cards'}</h2>
              {readyCards.length > 0 && (
                <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent">
                  {isZh ? `${readyCards.length} 张待赠/可用` : `${readyCards.length} ready`}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div className="seg seg-sm" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={cardTab === 'ready'}
                  className={cardTab === 'ready' ? 'on' : ''}
                  onClick={() => setCardTab('ready')}
                >
                  {isZh ? `待赠 (${readyCards.length})` : `Ready (${readyCards.length})`}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={cardTab === 'sent'}
                  className={cardTab === 'sent' ? 'on' : ''}
                  onClick={() => setCardTab('sent')}
                >
                  {isZh ? `已赠 (${sentCards.length})` : `Sent (${sentCards.length})`}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={cardTab === 'received'}
                  className={cardTab === 'received' ? 'on' : ''}
                  onClick={() => setCardTab('received')}
                >
                  {isZh ? `已收 (${receivedCards.length})` : `Received (${receivedCards.length})`}
                </button>
              </div>
              <button
                type="button"
                className="usage-refresh"
                aria-label={t('redeem.refresh')}
                disabled={cardsLoading}
                onClick={() => void loadGiftCards()}
              >
                <Icon name="refresh" className={`size-[15px] ${cardsLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {visibleCards.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-6 text-center">
              <p className="text-[13px] text-ink-3">
                {cardTab === 'ready'
                  ? isZh
                    ? '暂无待赠礼品卡，去购买一张栖云礼笺或拆卡包即可获得'
                    : 'No ready gift cards yet — buy one or pull one from Card Packs'
                  : cardTab === 'sent'
                    ? isZh
                      ? '还没有已送出或失效的礼品卡记录'
                      : 'No sent gift cards yet'
                    : isZh
                      ? '还没有收到好友赠予的礼品卡'
                      : 'No received gift cards yet'}
              </p>
              {cardTab === 'ready' && onBuyGiftCard && (
                <button type="button" className="btn btn-primary h-8 px-3 text-xs" onClick={onBuyGiftCard}>
                  <Icon name="gift" className="size-3.5" />
                  {isZh ? '去购买礼品卡' : 'Buy a Gift Card'}
                </button>
              )}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {visibleCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => setActiveCard({ card, owned: cardTab !== 'received' })}
                  className="group rounded-2xl border border-line bg-field p-2.5 text-left transition-all hover:border-accent/60 hover:shadow-md"
                >
                  <GiftCardVisual
                    theme={card.theme}
                    value={card.value}
                    greeting={card.greeting}
                    senderName={card.sender_name}
                    code={card.code}
                    source={card.source}
                    expiresAt={card.expires_at}
                    size="sm"
                    interactive={false}
                  />
                  <div className="mt-2 flex items-center justify-between gap-2 px-0.5 text-[11.5px]">
                    <span className="truncate font-mono text-ink-3">{card.code}</span>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                        card.status === 'unused'
                          ? 'bg-ok/15 text-ok'
                          : card.status === 'used'
                            ? 'bg-quiet text-ink-2'
                            : 'bg-warn/15 text-warn'
                      }`}
                    >
                      {card.status === 'unused'
                        ? isZh
                          ? '待赠送 / 可自用'
                          : 'Ready'
                        : card.status === 'used'
                          ? isZh
                            ? '已领取'
                            : 'Claimed'
                          : card.status === 'expired'
                            ? isZh
                              ? '已过期'
                              : 'Expired'
                            : isZh
                              ? '已失效'
                              : 'Disabled'}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      <TokenPackCard reload={packsVersion} />

      {!hideTransfer && (
        <TransferCard
          balance={balance}
          onToast={onToast}
          onSent={() => {
            onRedeemed();
            load(1);
          }}
        />
      )}
      <InviteCard onToast={onToast} />

      <section className="card usage-card rise" style={{ '--i': 2 } as CSSProperties}>
        <div className="usage-card-head">
          <h2>{t('redeem.history')}</h2>
          <button className="usage-refresh" title={t('redeem.refresh')} aria-label={t('redeem.refresh')} disabled={loading} onClick={() => load(1)}>
            <Icon name="refresh" className={`size-[15px] ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
        {listError && <div className="usage-error">{listError}</div>}
        {items === null ? (
          !listError && <p className="usage-empty">{t('common.wait')}</p>
        ) : items.length === 0 ? (
          <p className="usage-empty">{t('redeem.empty')}</p>
        ) : (
          <ul className="redeem-list">
            {items.map((it) => (
              <li key={it.id} className={`redeem-row d-${direction(it)}`}>
                <i aria-hidden>
                  <Icon name={it.type === 'lottery' ? 'gift' : direction(it) === 'out' ? 'minus' : 'plus'} className="size-3.5" />
                </i>
                <div className="min-w-0 flex-1">
                  <b>{historyTitle(it, t)}</b>
                  <span className="truncate">{it.notes || it.code}</span>
                </div>
                <div className="redeem-row-end">
                  <b>{historyValue(it, t)}</b>
                  <time>{when(it.used_at || it.created_at)}</time>
                </div>
              </li>
            ))}
          </ul>
        )}
        {items !== null && items.length < total && (
          <button className="btn btn-quiet mt-2 h-9 w-full" disabled={loading} onClick={() => load(Math.floor(items.length / PAGE) + 1)}>
            {loading ? t('common.wait') : t('redeem.more')}
          </button>
        )}
      </section>
      {activeCard && (
        <GiftCardShareModal
          card={activeCard.card}
          owned={activeCard.owned}
          onClose={() => setActiveCard(null)}
          onUpdated={(updated) => {
            setActiveCard((prev) => (prev ? { ...prev, card: updated } : null));
            void loadGiftCards();
          }}
          onClaimed={() => {
            onRedeemed();
            load(1);
            void loadGiftCards();
          }}
          onToast={onToast}
        />
      )}
    </>
  );

  if (embedded) return <div className="grid gap-4">{content}</div>;

  return (
    <div className="main-scroll">
      <div className="main-column redeem-column">{content}</div>
    </div>
  );
}
