import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, errorText, type ChestSource, type GiftCard, type LotteryStatus, type Perk } from '../api';
import { useI18n, type T } from '../i18n';
import {
  RARITIES,
  batchSize,
  countdown,
  dollars,
  firstOpenBadgeMode,
  nextBoundaryDelayMs,
  quotaLeft,
  shanghaiShort,
  zhe,
  zheVars,
  type Phase as ActivityPhase,
} from '../lottery';
import { lotterySfx, setLotterySoundOn, useLotterySoundOn, warmLotterySound } from '../lottery/lotterySound';
import { getGlitterDataUrl } from '../lottery/tearGeometry';
import { LatestSeqGuard } from '../paymentAccess';
import { giftCardFromDraw } from '../utils/giftCards';
import { Dialog } from './Dialog';
import { FoilPack, type FoilPackHandle, type PackHandoff, type PackIdleState, type PackOpenResult } from './FoilPack';
import { GiftCardShareModal } from './GiftCardShareModal';
import { Icon } from './Icon';
import { PackPortal } from './PackPortal';
import { GuaranteeTag, PrizeText } from './Prize';

/**
 * Minimalist single-screen card-pack view:
 * 1) 3D Foil Pack gallery stage with top-right Prize Pool popover & mute toggle
 * 2) Single horizontal Open + Buy action bar (no low-spend / spend-milestone clutter)
 * 3) Today's draw history rendered only when draws exist today
 */
export function LotteryView({
  balance,
  onBalance,
  onStatus,
  onReconcile,
  statusGuard,
  reconciledStatus,
}: {
  balance: number;
  onBalance: () => void;
  onStatus: (s: LotteryStatus) => void;
  onReconcile: () => void;
  statusGuard?: LatestSeqGuard;
  reconciledStatus?: { seq: number; status: LotteryStatus } | null;
}) {
  const { t } = useI18n();
  const soundOn = useLotterySoundOn();
  const [status, setStatusState] = useState<LotteryStatus | null>(null);
  // Server clock minus ours, so countdowns follow the relay.
  const [skew, setSkew] = useState(0);
  const [error, setError] = useState('');
  const [selectedCount, setSelectedCount] = useState<number>(1);
  const [portalHandoff, setPortalHandoff] = useState<PackHandoff | null>(null);
  const [lastSkinId, setLastSkinId] = useState<string | undefined>(undefined);
  const [opening, setOpening] = useState(false);
  const [buying, setBuying] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [poolOpen, setPoolOpen] = useState(false);
  const [activeGiftCard, setActiveGiftCard] = useState<GiftCard | null>(null);
  const [notice, setNotice] = useState('');
  const [boundaryRetry, setBoundaryRetry] = useState(0);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(id);
  }, [notice]);
  const packRef = useRef<FoilPackHandle>(null);
  const alive = useRef(true);
  const fallbackGuardRef = useRef(new LatestSeqGuard());
  const guard = statusGuard ?? fallbackGuardRef.current;
  const seenReconcileSeqRef = useRef(reconciledStatus?.seq ?? 0);
  const pendingOpenRef = useRef(false);
  const onReconcileRef = useRef(onReconcile);
  onReconcileRef.current = onReconcile;

  const reconcileOnUnmount = useCallback(() => {
    pendingOpenRef.current = false;
    onReconcileRef.current();
  }, []);

  const applyStatus = useCallback(
    (s: LotteryStatus, updateSkew = true) => {
      setStatusState(s);
      if (updateSkew) {
        const at = Date.parse(s.now);
        if (Number.isFinite(at)) setSkew(at - Date.now());
      }
      onStatus(s);
    },
    [onStatus],
  );

  const commitStatus = useCallback(
    (s: LotteryStatus, updateSkew = true) => {
      guard.next();
      applyStatus(s, updateSkew);
    },
    [guard, applyStatus],
  );

  const load = useCallback(
    async (opts?: { keepError?: boolean }): Promise<LotteryStatus | null> => {
      const seq = guard.next();
      try {
        const s = await api.lottery();
        if (!alive.current || !guard.isLatest(seq)) return null;
        applyStatus(s, true);
        setBoundaryRetry(0);
        if (!opts?.keepError) setError('');
        return s;
      } catch (e) {
        if (alive.current && guard.isLatest(seq)) {
          setBoundaryRetry((n) => n + 1);
          if (!opts?.keepError) setError(errorText(e, t('common.genericError')));
        }
        return null;
      }
    },
    [guard, applyStatus, t],
  );

  useEffect(() => {
    if (!reconciledStatus || reconciledStatus.seq <= seenReconcileSeqRef.current) return;
    seenReconcileSeqRef.current = reconciledStatus.seq;
    setStatusState(reconciledStatus.status);
    const at = Date.parse(reconciledStatus.status.now);
    if (Number.isFinite(at)) setSkew(at - Date.now());
    setBoundaryRetry(0);
  }, [reconciledStatus]);

  const recoverStatus = useCallback(
    (opts?: { keepError?: boolean }): Promise<LotteryStatus | null> => {
      if (!alive.current) {
        reconcileOnUnmount();
        return Promise.resolve(null);
      }
      setRecovering(true);
      return load(opts).finally(() => {
        if (alive.current) setRecovering(false);
      });
    },
    [load, reconcileOnUnmount],
  );

  const handlePortalRefresh = useCallback(() => recoverStatus({ keepError: true }), [recoverStatus]);

  useEffect(() => {
    alive.current = true;
    void load();
    const warmId = setTimeout(() => {
      getGlitterDataUrl();
      warmLotterySound();
    }, 250);
    return () => {
      alive.current = false;
      clearTimeout(warmId);
      if (pendingOpenRef.current) {
        reconcileOnUnmount();
      }
    };
  }, [load, reconcileOnUnmount]);

  const s = status;
  const win: ActivityPhase =
    !s || s.active ? 'running' : s.starts_at && Date.now() + skew < Date.parse(s.starts_at) ? 'upcoming' : 'ended';

  const portalOpen = portalHandoff !== null;

  useEffect(() => {
    if (!s?.enabled || portalOpen) return;
    const delay = nextBoundaryDelayMs(s, Date.now() + skew);
    if (delay === null) return;
    const waitMs = delay > 0 ? delay + 1000 : Math.min(30_000, 1000 * 2 ** Math.min(boundaryRetry, 5));
    const id = setTimeout(() => {
      void load();
    }, waitMs);
    return () => clearTimeout(id);
  }, [s, skew, portalOpen, boundaryRetry, load]);

  const many = s ? batchSize(s.chests) : null;

  useEffect(() => {
    if (!s) return;
    if (many === null) {
      if (selectedCount !== 1) setSelectedCount(1);
    } else if (selectedCount > 1 && selectedCount !== many) {
      setSelectedCount(many);
    }
  }, [s, many, selectedCount]);

  const packState: PackIdleState = !s
    ? 'locked'
    : s.enabled && s.chests > 0
      ? 'ready'
      : win === 'running'
        ? 'locked'
        : 'empty';
  const busy = opening || buying || recovering;
  const canOpen = !!s && s.enabled && s.chests > 0 && !portalOpen && !busy;
  const cap = s?.hold_cap ?? 0;

  const handleCommitOpen = useCallback(
    async (count: number): Promise<PackOpenResult> => {
      setError('');
      setOpening(true);
      guard.next();
      try {
        const res = await api.lotteryOpen(count);
        guard.next();
        if (!alive.current) {
          reconcileOnUnmount();
        } else {
          const at = Date.parse(res.status.now);
          if (Number.isFinite(at)) setSkew(at - Date.now());
          pendingOpenRef.current = true;
        }
        const draws = res.draws?.length ? res.draws : [res.draw];
        return { draws, status: res.status };
      } catch (err) {
        if (!alive.current) {
          reconcileOnUnmount();
        } else {
          setOpening(false);
        }
        throw err;
      }
    },
    [guard, reconcileOnUnmount],
  );

  const handleOpened = useCallback((handoff: PackHandoff) => {
    setOpening(false);
    setLastSkinId(handoff.skin.id);
    setPortalHandoff(handoff);
  }, []);

  const handleOpenError = useCallback(
    (e: unknown) => {
      if (!alive.current) return;
      setOpening(false);
      setError(errorText(e, t('common.genericError')));
      onBalance();
      void recoverStatus({ keepError: true });
    },
    [t, onBalance, recoverStatus],
  );

  const handleResultAccepted = useCallback(
    (nextStatus: LotteryStatus) => {
      if (!alive.current) {
        if (pendingOpenRef.current) reconcileOnUnmount();
        return;
      }
      pendingOpenRef.current = false;
      setOpening(false);
      commitStatus(nextStatus, false);
      onBalance();
    },
    [commitStatus, reconcileOnUnmount, onBalance],
  );

  const triggerOpen = (count: number) => {
    if (!canOpen) return;
    setSelectedCount(count);
    packRef.current?.triggerTear(count, false);
  };

  return (
    <div className="main-scroll">
      <div className={`main-column ${portalOpen ? 'pk-behind-portal' : ''}`}>
        {error && <div className="usage-error rise">{error}</div>}
        {notice && (
          <div className="card rise mb-2 flex items-center gap-2 border-ok/30 bg-ok/10 px-3.5 py-2 text-[13px] font-medium text-ok">
            <Icon name="check" className="size-4" />
            <span>{notice}</span>
          </div>
        )}

        {/* Minimalist Single-Screen 3D Foil Pack Stage */}
        <section className={`pk-stage cb-pk-minimal rise state-${packState}`} style={{ '--i': 0 } as CSSProperties}>
          <div className="pk-stage-top">
            <div className="flex items-center gap-2">
              <span className="pk-stage-hint pk-stage-count">
                <Icon name="pack" className="mr-1.5 inline size-3.5" />
                {t('lottery.myChests', { n: s ? s.chests : '—' })}
                {cap > 0 && s?.full && <em className="ml-1.5 text-[var(--danger)]">({cap}/{cap})</em>}
              </span>
            </div>

            <div className="flex items-center gap-2 pointer-events-auto">
              {s && s.prizes.length > 0 && (
                <button
                  type="button"
                  className="pk-pool-btn"
                  onClick={() => setPoolOpen(true)}
                >
                  <Icon name="sparkle" className="size-3.5" />
                  <span>{t('lottery.viewPool')}</span>
                </button>
              )}
              <button
                type="button"
                className="pk-mute-btn"
                aria-label={soundOn ? t('lottery.muteSound') : t('lottery.unmuteSound')}
                aria-pressed={!soundOn}
                onClick={() => setLotterySoundOn(!soundOn)}
              >
                <Icon name={soundOn ? 'volumeOn' : 'volumeOff'} className="size-[16px]" />
              </button>
            </div>
          </div>

          <div className="pk-stage-center">
            <FoilPack
              ref={packRef}
              mode="embedded"
              packState={packState}
              packCount={selectedCount}
              suspended={portalHandoff !== null}
              commitDisabled={!canOpen}
              excludeSkinId={lastSkinId}
              bonus={s?.bonus}
              dailyUnopened={s?.daily?.unopened ?? 0}
              onCommitOpen={handleCommitOpen}
              onOpened={handleOpened}
              onError={handleOpenError}
            />
          </div>

          <div className="pk-stage-foot">
            <div className="min-w-0">
              {s?.daily && s.daily.unopened > 0 && (
                <DailyExpiry n={s.daily.unopened} at={s.daily.expires_at} skew={skew} paused={portalOpen} />
              )}
            </div>

            {many !== null && packState === 'ready' && (
              <div className="pk-stack-switch" role="group" aria-label={t('lottery.count')}>
                <button
                  type="button"
                  disabled={!canOpen}
                  className={selectedCount === 1 ? 'on' : ''}
                  onClick={() => {
                    if (canOpen && selectedCount !== 1) {
                      lotterySfx.tick();
                      setSelectedCount(1);
                    }
                  }}
                >
                  ×1
                </button>
                <button
                  type="button"
                  disabled={!canOpen}
                  className={selectedCount === many ? 'on' : ''}
                  onClick={() => {
                    if (canOpen && selectedCount !== many) {
                      lotterySfx.tick();
                      setSelectedCount(many);
                    }
                  }}
                >
                  ×{many}
                </button>
              </div>
            )}

            <div />
          </div>
        </section>

        {/* Single Horizontal Action Bar: Open Held Packs + Buy Packs */}
        {s && (
          <BuyActionStrip
            status={s}
            phase={win}
            balance={balance}
            canOpen={canOpen}
            many={many}
            disabled={opening || recovering || portalOpen}
            onOpen={triggerOpen}
            onBusyChange={setBuying}
            onBought={(next) => {
              if (!alive.current) {
                reconcileOnUnmount();
                return;
              }
              commitStatus(next, true);
              onBalance();
            }}
          />
        )}

        {/* Active Timed Buffs / Perks (only when present) */}
        {s && s.perks.length > 0 && (
          <div className="lot-perks mt-3">
            {s.perks.map((p, i) => (
              <PerkCard key={p.id} perk={p} index={i + 1} paused={portalOpen} />
            ))}
          </div>
        )}

        {/* Today's Draw Results — strictly hidden when empty so 0-draw state fits in one clean screen */}
        {s && s.today.length > 0 && (
          <section className="card usage-card rise mt-3" style={{ '--i': 2 } as CSSProperties}>
            <div className="usage-card-head">
              <h2>{t('lottery.today')}</h2>
            </div>
            <div className="lot-results">
              {[...s.today].reverse().map((d) => {
                const gc = giftCardFromDraw(d);
                return (
                  <div key={d.id} className={`lot-result r-${d.rarity}`}>
                    <i />
                    <span className="truncate">
                      {d.name} <GuaranteeTag draw={d} />
                    </span>
                    <SourceTag source={d.source} pool={d.pool} />
                    <b className="inline-flex items-center gap-2">
                      <PrizeText draw={d} />
                      {gc && (
                        <button
                          type="button"
                          className="btn btn-quiet h-6 px-2 text-[11px]"
                          onClick={() => setActiveGiftCard(gc)}
                        >
                          <Icon name="gift" className="size-3" />
                          {t('lottery.giftCardManage')}
                        </button>
                      )}
                    </b>
                    <time>{new Date(d.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Lightweight Prize Pool & Guarantee Popover Dialog */}
      {poolOpen && s && (
        <Dialog
          title={t('lottery.poolDialogTitle')}
          onClose={() => setPoolOpen(false)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setPoolOpen(false)}>
              {t('common.close')}
            </button>
          }
        >
          <div className="space-y-3.5">
            <ActivityLine status={s} phase={win} skew={skew} paused={portalOpen} />
            {s.bonus && <BonusLine status={s} packCount={selectedCount} />}
            <div className="lot-pool pt-1">
              {[...s.prizes]
                .sort((a, b) => RARITIES.indexOf(b.rarity) - RARITIES.indexOf(a.rarity))
                .map((p) => (
                  <span key={p.id} className={`lot-chip r-${p.rarity}`}>
                    <i />
                    {p.name}
                  </span>
                ))}
            </div>
          </div>
        </Dialog>
      )}

      {portalHandoff && (
        <PackPortal
          initialHandoff={portalHandoff}
          status={s ?? portalHandoff.status}
          skew={skew}
          onCommitOpen={handleCommitOpen}
          onResultAccepted={handleResultAccepted}
          onRefresh={handlePortalRefresh}
          onBalance={onBalance}
          onOpenGiftCard={(card) => setActiveGiftCard(card)}
          onClose={() => setPortalHandoff(null)}
        />
      )}

      {activeGiftCard && (
        <GiftCardShareModal
          card={activeGiftCard}
          owned
          onClose={() => setActiveGiftCard(null)}
          onUpdated={(updated) => setActiveGiftCard(updated)}
          onClaimed={() => {
            onBalance();
            void load({ keepError: true });
          }}
          onToast={showNotice}
        />
      )}
    </div>
  );
}

function useNow(ms = 1000, paused = false) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (paused) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, paused]);
  return now;
}

function PerkCard({ perk, index, paused }: { perk: Perk; index: number; paused?: boolean }) {
  const { t } = useI18n();
  const now = useNow(1000, paused);
  const left = countdown(new Date(perk.expires_at).getTime() - now);
  const clock = left.days > 0 ? t('lottery.daysClock', { d: left.days, clock: left.clock }) : left.clock;
  const discount = perk.kind === 'discount';
  const used = discount ? (perk.refunded ?? 0) : (perk.left ?? 0);
  const cap = discount ? (perk.cap ?? 0) : (perk.amount ?? 0);
  return (
    <div className={`card lot-perk rise ${perk.kind}`} style={{ '--i': index } as CSSProperties}>
      <div className="lot-perk-head">
        <span>{discount ? t('lottery.perk.discount') : t('lottery.perk.credit')}</span>
        <time>{clock}</time>
      </div>
      <b className="lot-perk-big">{discount ? t('lottery.zhe', zheVars(zhe(perk.rate ?? 0))) : dollars(perk.amount ?? 0)}</b>
      <div className="lot-perk-meter">
        <div className="key-meter">
          <i style={{ width: `${cap > 0 ? Math.min(100, (used / cap) * 100) : 0}%` }} />
        </div>
        <span>
          {discount ? t('lottery.perk.refunded') : t('lottery.perk.left')} {dollars(used)} / {dollars(cap)}
        </span>
      </div>
    </div>
  );
}

/** What the guarantees promise this user right now. */
function BonusLine({ status: s, packCount }: { status: LotteryStatus; packCount: number }) {
  const { t } = useI18n();
  const b = s.bonus;
  if (!b) return null;
  const items: { key: string; text: string; hot?: boolean }[] = [];
  if (b.pity_epic >= 2) items.push({ key: 'pity', text: t('lottery.bonus.pity', { n: b.pity_left }), hot: b.pity_left <= 3 });
  const firstMode = firstOpenBadgeMode(s, packCount);
  if (firstMode !== 'hidden') {
    items.push({ key: 'first', text: t('lottery.bonus.first', { x: b.first_open_boost }), hot: firstMode === 'hot' });
  }
  if (b.batch_rare >= 2) items.push({ key: 'batch', text: t('lottery.bonus.batch', { n: b.batch_rare }) });
  if (items.length === 0) return null;
  return (
    <p className="lot-bonus">
      {items.map((x) => (
        <span key={x.key} className={x.hot ? 'hot' : ''}>
          {x.text}
        </span>
      ))}
    </p>
  );
}

function ActivityLine({ status: s, phase, skew, paused }: { status: LotteryStatus; phase: ActivityPhase; skew: number; paused?: boolean }) {
  const { t } = useI18n();
  const now = useNow(1000, paused) + skew;
  const start = s.starts_at ? shanghaiShort(s.starts_at) : null;
  const end = s.ends_at ? shanghaiShort(s.ends_at) : null;
  const range = !start && !end ? t('lottery.forever') : `${start ?? t('lottery.fromNow')} – ${end ?? t('lottery.forever')}`;
  const target = phase === 'upcoming' && s.starts_at ? s.starts_at : phase === 'running' && s.ends_at ? s.ends_at : null;
  let clock = '';
  if (target) {
    const left = countdown(Date.parse(target) - now);
    clock = left.days > 0 ? t('lottery.daysClock', { d: left.days, clock: left.clock }) : left.clock;
  }
  return (
    <p className="lot-window">
      <span>
        {t('lottery.window')} {range}
      </span>
      {phase === 'upcoming' && <em>{t('lottery.startsIn', { clock })}</em>}
      {phase === 'running' && target && <em>{t('lottery.endsIn', { clock })}</em>}
      {phase === 'ended' && <em className="off">{t('lottery.ended')}</em>}
    </p>
  );
}

const closedText = (phase: ActivityPhase, t: T) => (phase === 'upcoming' ? t('lottery.notStarted') : t('lottery.ended'));

function BuyActionStrip({
  status: s,
  phase,
  balance,
  canOpen,
  many,
  disabled,
  onOpen,
  onBusyChange,
  onBought,
}: {
  status: LotteryStatus;
  phase: ActivityPhase;
  balance: number;
  canOpen: boolean;
  many: number | null;
  disabled: boolean;
  onOpen: (count: number) => void;
  onBusyChange: (busy: boolean) => void;
  onBought: (s: LotteryStatus) => void;
}) {
  const { t } = useI18n();
  const b = s.buy;
  const [count, setCount] = useState(1);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    onBusyChange(asking || busy);
  }, [asking, busy, onBusyChange]);
  useEffect(() => {
    if (disabled && !busy) {
      setAsking(false);
      setDone('');
    }
  }, [disabled, busy]);
  useEffect(() => {
    if (!done) return;
    const id = setTimeout(() => {
      if (mountedRef.current) setDone('');
    }, 4500);
    return () => clearTimeout(id);
  }, [done]);

  const max = Math.max(1, b.left_today);
  const n = Math.min(Math.max(1, count), max);
  const total = Math.round(b.price * n * 100) / 100;
  const sold = quotaLeft(b.sold_left);
  const short = balance < b.price;
  const over = total > balance + 1e-9;
  const can = !disabled && phase === 'running' && b.enabled && b.left_today > 0 && !short && !s.full && sold !== 'out';

  async function buy() {
    if (disabled || busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.lotteryBuy(n);
      onBought(r.status);
      if (mountedRef.current) {
        setAsking(false);
        setCount(1);
        setDone(t('lottery.bought', { n: r.bought }));
      }
    } catch (e) {
      if (mountedRef.current) setError(errorText(e, t('common.genericError')));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <section className="card cb-pack-bar rise" style={{ '--i': 1 } as CSSProperties}>
      {/* Left: Open held packs or subtle minimalist guidance */}
      <div className="cb-pack-bar__left">
        {s.chests > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-primary h-9 px-4 text-[13px]"
              disabled={!canOpen}
              onClick={() => {
                setDone('');
                onOpen(1);
              }}
            >
              <Icon name="pack" className="size-4" />
              {t('lottery.openN', { n: 1 })}
            </button>
            {many !== null && (
              <button
                type="button"
                className="btn btn-quiet h-9 px-3.5 text-[13px]"
                disabled={!canOpen}
                onClick={() => {
                  setDone('');
                  onOpen(many);
                }}
              >
                {t('lottery.openN', { n: many })}
              </button>
            )}
            {done && <span className="text-xs font-medium text-emerald-500">{done}</span>}
            {s.full && <span className="text-xs font-medium text-[var(--danger)]">{t('lottery.full')}</span>}
          </div>
        ) : (
          <p className="text-[13px] text-ink-2">
            {phase !== 'running' ? (
              closedText(phase, t)
            ) : done ? (
              <span className="font-medium text-emerald-500">{done}</span>
            ) : (
              t('lottery.readyToBuyHint')
            )}
          </p>
        )}
      </div>

      {/* Right: Streamlined Purchase Controls */}
      <div className="cb-pack-bar__right">
        {phase !== 'running' ? (
          <span className="text-xs text-ink-3">{closedText(phase, t)}</span>
        ) : !b.enabled ? (
          <span className="text-xs text-ink-3">{t('lottery.buyOff')}</span>
        ) : (
          <>
            <div className="cb-pack-bar__meta">
              <span className="font-semibold text-ink tabular-nums">{t('lottery.price', { price: dollars(b.price) })}</span>
              <span className={short || over ? 'text-[var(--danger)]' : 'text-ink-3'}>
                {sold === 'out'
                  ? t('lottery.soldOut')
                  : b.left_today === 0
                    ? t('lottery.buyLimit')
                    : short || over
                      ? t('lottery.buyShort')
                      : t('lottery.leftToday', { n: b.left_today })}
              </span>
            </div>

            <div className="stepper" aria-label={t('lottery.count')}>
              <button type="button" aria-label="−" disabled={!can || n <= 1} onClick={() => setCount(n - 1)}>
                <Icon name="minus" className="size-3.5" />
              </button>
              <b>{n}</b>
              <button type="button" aria-label="+" disabled={!can || n >= max} onClick={() => setCount(n + 1)}>
                <Icon name="plus" className="size-3.5" />
              </button>
            </div>

            <button
              type="button"
              className="btn btn-primary h-9 px-4 text-[13px]"
              disabled={!can || over}
              onClick={() => {
                setDone('');
                setError('');
                setAsking(true);
              }}
            >
              {t('lottery.buy')} · {dollars(total)}
            </button>
          </>
        )}
      </div>

      {error && !asking && <p className="w-full text-xs text-[var(--danger)]">{error}</p>}

      {asking && (
        <Dialog
          title={t('lottery.buyTitle')}
          onClose={() => !busy && setAsking(false)}
          footer={
            <>
              {error && <p className="mr-auto text-[13px] text-[var(--danger)]">{error}</p>}
              <button className="btn btn-quiet" disabled={busy} onClick={() => setAsking(false)}>
                {t('common.cancel')}
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={buy}>
                {busy ? t('common.wait') : t('lottery.buyConfirm', { amount: dollars(total) })}
              </button>
            </>
          }
        >
          <p className="confirm-text">
            {t('lottery.buyAsk', { n, price: dollars(b.price), amount: dollars(total), balance: dollars(Math.max(0, balance - total)) })}
          </p>
        </Dialog>
      )}
    </section>
  );
}

function DailyExpiry({ n, at, skew, paused }: { n: number; at: string; skew: number; paused?: boolean }) {
  const { t } = useI18n();
  const now = useNow(1000, paused) + skew;
  const left = countdown(Date.parse(at) - now);
  return (
    <p className="lot-expiry">
      <Icon name="alert" className="size-3.5" />
      <span>{t('lottery.dailyUnopened', { n })}</span>
      <time>{left.clock}</time>
    </p>
  );
}

function SourceTag({ source, pool }: { source?: ChestSource; pool?: 'earn' | 'buy' }) {
  const { t } = useI18n();
  if (!source) return <span />;
  const label = source === 'bonus' && pool === 'buy' ? t('lottery.source.bonusBuy') : t(`lottery.source.${source}`);
  return <em className={`lot-source s-${source}`}>{label}</em>;
}
