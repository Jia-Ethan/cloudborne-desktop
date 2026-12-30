import { openUrl } from '@tauri-apps/plugin-opener';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  api,
  errorCode,
  errorText,
  type CreateOrderResult,
  type GiftCard,
  type GiftCardTheme,
  type PaymentCheckoutInfo,
  type PaymentOrder,
  type PublicSettings,
  type User,
  type UserMembershipInfo,
} from '../api';
import { cny, computeRechargeFee, dollars } from '../format';
import { useI18n } from '../i18n';
import {
  getTierDisplayName,
  normalizeTierCode,
  projectMembershipAfterRecharge,
} from '../membership';
import {
  OrderPageTracker,
  type PaymentOrderTracker,
  canResumePaymentOrder,
  canUseOnlineTopup,
  canViewPaymentOrders,
  classifyAlreadyPaidStatus,
  decideResumeLaunch,
  getPaymentOrderTracker,
  isCancelAlreadyPaid,
  isMirrorLocalExemptAccount,
  isPaymentOrderExpired,
  shouldRefreshOrdersAfterResumeError,
} from '../paymentAccess';
import {
  GIFT_CARD_GREETING_PRESETS,
  PURCHASABLE_GIFT_CARD_THEMES,
  buildGiftCardShareUrl,
  exportGiftCardPosterPng,
  getGiftCardThemeSpec,
} from '../utils/giftCards';
import { CreditReserveCard, shouldShowCreditReserve } from './CreditReserveCard';
import { Dialog } from './Dialog';
import { GiftCardShareModal } from './GiftCardShareModal';
import { GiftCardVisual } from './GiftCardVisual';
import { Icon } from './Icon';
import { RedeemView } from './RedeemView';
import { when } from './WinnerSheet';

export type WalletTab = 'recharge' | 'redeem' | 'orders';

const PRESET_AMOUNTS = [100, 500, 1000, 2000, 5000, 10000];
const GIFT_PRESET_AMOUNTS = [20, 50, 100, 200, 500, 1000];
const PREFERRED_DEFAULT_AMOUNT = 500;
const ORDERS_PAGE_SIZE = 15;
const REFUND_SCAN_PAGE_SIZE = 100;
const REFUND_SCAN_MAX_PAGES = 10;

const REFUND_FILTER_STATUSES = new Set([
  'REFUND_REQUESTED',
  'REFUNDING',
  'REFUND_PENDING',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'REFUND_FAILED',
]);

export function WalletView({
  scopeKey,
  user,
  membership,
  publicSettings,
  initialTab,
  onInitialTabConsumed,
  onBalanceChanged,
  onSwitchToGlobal,
  onOpenMembership,
  onToast,
}: {
  scopeKey?: string;
  user: User;
  membership: UserMembershipInfo | null;
  publicSettings: PublicSettings | null;
  initialTab?: WalletTab | null;
  onInitialTabConsumed?: () => void;
  onBalanceChanged: () => Promise<void> | void;
  onSwitchToGlobal?: () => void;
  onOpenMembership: () => void;
  onToast: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const isZh = lang.startsWith('zh');

  const isCnMirror = Boolean(publicSettings?.balance_synced_from_primary);
  const isPartnerManaged = Boolean(user.managed_by_partner);
  const isMirrorExempt = isCnMirror && isMirrorLocalExemptAccount(user);
  const canOnlineRecharge = canUseOnlineTopup(publicSettings, user);
  const canViewOrders = canViewPaymentOrders(publicSettings, user);

  const effectiveScopeKey = scopeKey || `${publicSettings?.origin || (isCnMirror ? 'cn' : 'global')}:${user.id}`;
  const orderTracker = useMemo(() => getPaymentOrderTracker(effectiveScopeKey), [effectiveScopeKey]);
  const [, setTrackerTick] = useState(0);

  useEffect(() => {
    return orderTracker.subscribe(() => setTrackerTick((n) => n + 1));
  }, [orderTracker]);

  const tabTouchedRef = useRef(Boolean(initialTab));
  const [resumedOrder, setResumedOrder] = useState<CreateOrderResult | null>(null);
  const [rechargeInitialMode, setRechargeInitialMode] = useState<'balance' | 'gift_card'>('balance');
  const [tab, setTab] = useState<WalletTab>(() => {
    if (initialTab && (initialTab !== 'orders' || canViewOrders)) return initialTab;
    return canOnlineRecharge ? 'recharge' : 'redeem';
  });

  const selectTab = useCallback((next: WalletTab) => {
    tabTouchedRef.current = true;
    setTab(next);
  }, []);

  useEffect(() => {
    if (!initialTab) return;
    tabTouchedRef.current = true;
    setTab(initialTab === 'orders' && !canViewOrders ? 'redeem' : initialTab);
    onInitialTabConsumed?.();
  }, [initialTab, canViewOrders, onInitialTabConsumed]);

  useEffect(() => {
    if (tab === 'orders' && !canViewOrders) {
      setTab('redeem');
      return;
    }
    if (!tabTouchedRef.current && canOnlineRecharge && tab === 'redeem') {
      setTab('recharge');
    }
  }, [tab, canViewOrders, canOnlineRecharge]);

  const handleResumedOrder = useCallback((resumed: CreateOrderResult) => {
    tabTouchedRef.current = true;
    setResumedOrder(resumed);
    setTab('recharge');
  }, []);

  const clearResumedOrder = useCallback(() => {
    setResumedOrder(null);
  }, []);

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise" style={{ '--i': 0 } as CSSProperties}>
          <div className="seg" role="tablist">
            <button role="tab" aria-selected={tab === 'recharge'} className={tab === 'recharge' ? 'on' : ''} onClick={() => selectTab('recharge')}>
              {t('wallet.tabRecharge')}
            </button>
            <button role="tab" aria-selected={tab === 'redeem'} className={tab === 'redeem' ? 'on' : ''} onClick={() => selectTab('redeem')}>
              {t('wallet.tabRedeem')}
            </button>
            {canViewOrders && (
              <button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'on' : ''} onClick={() => selectTab('orders')}>
                {t('wallet.tabOrders')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 text-sm tabular-nums">
            <span className="text-ink-3">{t('pay.currentBalance')}</span>
            <strong className={`text-[16px] font-bold ${user.balance < 0 ? 'text-err' : ''}`}>{dollars(user.balance)}</strong>
          </div>
        </div>

        {shouldShowCreditReserve(membership?.overdraft) && (
          <CreditReserveCard
            overdraft={membership!.overdraft!}
            onUpdated={onBalanceChanged}
            onSwitchToGlobal={onSwitchToGlobal}
            onToast={onToast}
          />
        )}

        {tab === 'recharge' && (
          <RechargePane
            user={user}
            membership={membership}
            isCnMirror={isCnMirror}
            isPartnerManaged={isPartnerManaged}
            isMirrorExempt={isMirrorExempt}
            canOnlineRecharge={canOnlineRecharge}
            canViewOrders={canViewOrders}
            orderTracker={orderTracker}
            resumedOrder={resumedOrder}
            onResumedOrderConsumed={clearResumedOrder}
            initialMode={rechargeInitialMode}
            onModeSync={setRechargeInitialMode}
            isZh={isZh}
            onSwitchToGlobal={onSwitchToGlobal}
            onOpenMembership={onOpenMembership}
            onPaid={onBalanceChanged}
            onViewOrders={() => selectTab('orders')}
            onViewGiftWallet={() => selectTab('redeem')}
            onToast={onToast}
          />
        )}

        {tab === 'redeem' && (
          <RedeemView
            balance={user.balance}
            embedded
            hideTransfer={isCnMirror || isPartnerManaged}
            onBuyGiftCard={
              canOnlineRecharge
                ? () => {
                    setRechargeInitialMode('gift_card');
                    selectTab('recharge');
                  }
                : undefined
            }
            onRedeemed={() => void onBalanceChanged()}
            onToast={onToast}
          />
        )}

        {tab === 'orders' && canViewOrders && (
          <OrdersPane
            canOnlineRecharge={canOnlineRecharge}
            orderTracker={orderTracker}
            onResumedOrder={handleResumedOrder}
            onBalanceChanged={onBalanceChanged}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}

function RechargePane({
  user,
  membership,
  isCnMirror,
  isPartnerManaged,
  isMirrorExempt,
  canOnlineRecharge,
  canViewOrders,
  orderTracker,
  resumedOrder,
  onResumedOrderConsumed,
  initialMode,
  onModeSync,
  isZh,
  onSwitchToGlobal,
  onOpenMembership,
  onPaid,
  onViewOrders,
  onViewGiftWallet,
  onToast,
}: {
  user: User;
  membership: UserMembershipInfo | null;
  isCnMirror: boolean;
  isPartnerManaged: boolean;
  isMirrorExempt: boolean;
  canOnlineRecharge: boolean;
  canViewOrders: boolean;
  orderTracker: PaymentOrderTracker;
  resumedOrder: CreateOrderResult | null;
  onResumedOrderConsumed: () => void;
  initialMode: 'balance' | 'gift_card';
  onModeSync: (mode: 'balance' | 'gift_card') => void;
  isZh: boolean;
  onSwitchToGlobal?: () => void;
  onOpenMembership: () => void;
  onPaid: () => Promise<void> | void;
  onViewOrders: () => void;
  onViewGiftWallet: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [orderMode, setOrderMode] = useState<'balance' | 'gift_card'>(initialMode);
  const [giftTheme, setGiftTheme] = useState<GiftCardTheme>('cinnabar');
  const [giftGreeting, setGiftGreeting] = useState('');
  const [giftSenderName, setGiftSenderName] = useState(() => user.username || '');
  const [relayOrigin, setRelayOrigin] = useState('');
  const [exportingPoster, setExportingPoster] = useState(false);

  const [checkout, setCheckout] = useState<PaymentCheckoutInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [amountInput, setAmountInput] = useState(() => (initialMode === 'gift_card' ? '100' : String(PREFERRED_DEFAULT_AMOUNT)));
  const [selectedMethod, setSelectedMethod] = useState('alipay');
  const [submitting, setSubmitting] = useState(false);

  // Active pending order flow with generation & in-flight guards (prevents stale responses clobbering newer orders)
  const [pendingOrder, setPendingOrder] = useState<CreateOrderResult | null>(() => resumedOrder);
  const [pendingStatus, setPendingStatus] = useState<string>('PENDING');
  const [orderDone, setOrderDone] = useState<{ amount: number; credited: number; orderType: string; giftCard?: GiftCard | null } | null>(null);

  useEffect(() => {
    setOrderMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    let alive = true;
    api
      .relayOrigin()
      .then((o) => {
        if (alive && o) setRelayOrigin(o);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  function switchOrderMode(next: 'balance' | 'gift_card') {
    setOrderMode(next);
    onModeSync(next);
    setError('');
    const current = Number(amountInput);
    const list = next === 'gift_card' ? GIFT_PRESET_AMOUNTS : PRESET_AMOUNTS;
    if (!Number.isFinite(current) || current <= 0) {
      setAmountInput(String(next === 'gift_card' ? 100 : PREFERRED_DEFAULT_AMOUNT));
    } else if (next === 'gift_card' && current === PREFERRED_DEFAULT_AMOUNT) {
      setAmountInput('100');
    } else if (next === 'balance' && !list.includes(current) && current === 100) {
      setAmountInput(String(PREFERRED_DEFAULT_AMOUNT));
    }
  }
  const [verifying, setVerifying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const orderGenRef = useRef(0);
  const cancellingRef = useRef(false);
  const mountedRef = useRef(true);
  const pulseKeyRef = useRef(0);
  const prevUpgradeTierRef = useRef('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      orderGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!resumedOrder) return;
    orderGenRef.current += 1;
    setPendingOrder(resumedOrder);
    setPendingStatus('PENDING');
    setOrderDone(null);
    setError('');
    setNowMs(Date.now());
    onResumedOrderConsumed();
  }, [resumedOrder, onResumedOrderConsumed]);

  useEffect(() => {
    if (!canOnlineRecharge) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    api
      .paymentCheckoutInfo()
      .then((info) => {
        if (!alive) return;
        setCheckout(info);
        const entries = Object.entries(info.methods ?? {}).filter(([, m]) => m?.available !== false);
        const alipay = entries.find(([k]) => k.toLowerCase().includes('alipay'));
        const firstMethod = alipay?.[0] ?? entries[0]?.[0] ?? 'alipay';
        setSelectedMethod(firstMethod);
        const min = Math.max(info.global_min || 0, info.methods?.[firstMethod]?.single_min || 0);
        const max = [info.global_max, info.methods?.[firstMethod]?.single_max].filter((x) => x && x > 0).reduce((a, b) => Math.min(a, b), Infinity);
        if (PREFERRED_DEFAULT_AMOUNT < min || PREFERRED_DEFAULT_AMOUNT > max) {
          const validPreset = PRESET_AMOUNTS.find((p) => p >= min && p <= max);
          if (validPreset) setAmountInput(String(validPreset));
          else if (min > 0) setAmountInput(String(min));
        }
        setError('');
      })
      .catch((e) => {
        if (alive) setError(errorText(e, t('common.genericError')));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [canOnlineRecharge, t]);

  const methodEntries = useMemo(() => {
    if (!checkout) return [];
    return Object.entries(checkout.methods ?? {}).filter(([, m]) => m && m.available !== false);
  }, [checkout]);

  const selectedLimit = checkout?.methods?.[selectedMethod];
  const minAmount = Math.max(checkout?.global_min || 0, selectedLimit?.single_min || 0);
  const maxAmount = useMemo(() => {
    const cands = [checkout?.global_max || 0, selectedLimit?.single_max || 0].filter((v) => v > 0);
    return cands.length ? Math.min(...cands) : 0;
  }, [checkout, selectedLimit]);

  const parsedAmount = useMemo(() => {
    const n = Number(amountInput);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
  }, [amountInput]);

  const multiplier = checkout?.balance_recharge_multiplier && checkout.balance_recharge_multiplier > 0 ? checkout.balance_recharge_multiplier : 1;
  const feeRate = selectedLimit?.fee_rate ?? checkout?.recharge_fee_rate ?? 0;
  const feeAmount = computeRechargeFee(parsedAmount, feeRate);
  const totalPay = parsedAmount > 0 ? Math.round((parsedAmount + feeAmount) * 100) / 100 : 0;
  const creditedUsd = Math.round(parsedAmount * multiplier * 100) / 100;
  const projectedBalance = Math.round((user.balance + creditedUsd) * 100) / 100;

  const amountError = useMemo(() => {
    if (!amountInput.trim() || parsedAmount <= 0) return '';
    if (minAmount > 0 && parsedAmount < minAmount) return t('pay.amountTooLow', { min: cny(minAmount) });
    if (maxAmount > 0 && parsedAmount > maxAmount) return t('pay.amountTooHigh', { max: cny(maxAmount) });
    return '';
  }, [amountInput, parsedAmount, minAmount, maxAmount, t]);

  const canSubmit = Boolean(
    canOnlineRecharge && checkout && !checkout.balance_disabled && methodEntries.length > 0 && parsedAmount > 0 && !amountError && !submitting,
  );

  // Live Song membership projection
  const tierPreview = useMemo(() => {
    if (!membership || !membership.enabled || !membership.eligible || membership.shadow_mode) return null;
    const proj = projectMembershipAfterRecharge(membership, parsedAmount);
    if (!proj) return null;

    const currentCode = normalizeTierCode(membership.current_tier.code);
    const displayCode = normalizeTierCode(proj.willUpgradeTier ? proj.projectedTier.code : membership.current_tier.code);

    let basePercent = 100;
    let deltaPercent = 0;
    if (membership.next_tier) {
      const denom = proj.willUpgradeTier
        ? Math.max(1, proj.projectedTier.min_recharge_cny)
        : Math.max(1, membership.next_tier.min_recharge_cny);
      const baseCap = membership.qualified_recharge_total < denom ? 99 : 100;
      const rawBase = Math.max(0, Math.min(baseCap, Math.floor((membership.qualified_recharge_total / denom) * 100)));
      const projectedCap = proj.willUpgradeTier ? 100 : proj.remainingToNextTier !== null && proj.remainingToNextTier > 0 ? 99 : 100;
      const rawProjected = proj.willUpgradeTier
        ? 100
        : Math.max(rawBase, Math.min(projectedCap, Math.floor((proj.projectedRecharge / denom) * 100)));
      basePercent = rawBase;
      deltaPercent = Math.max(0, rawProjected - rawBase);
    }

    if (proj.willUpgradeTier && displayCode !== prevUpgradeTierRef.current) {
      pulseKeyRef.current += 1;
      prevUpgradeTierRef.current = displayCode;
    } else if (!proj.willUpgradeTier) {
      prevUpgradeTierRef.current = '';
    }

    return {
      currentCode,
      displayCode,
      currentName: getTierDisplayName(membership.current_tier, isZh),
      projectedName: getTierDisplayName(proj.projectedTier, isZh),
      nextName: proj.nextTierAfterRecharge ? getTierDisplayName(proj.nextTierAfterRecharge, isZh) : '',
      willUpgrade: proj.willUpgradeTier,
      remaining: proj.remainingToNextTier,
      additionalConc: proj.additionalConcurrency,
      basePercent,
      deltaPercent,
      pulseKey: pulseKeyRef.current,
    };
  }, [membership, parsedAmount, isZh]);

  const verifyActiveOrder = useCallback(
    async (silent = false) => {
      if (!pendingOrder) return;
      const myGen = orderGenRef.current;
      const targetOrder = pendingOrder;
      if (!orderTracker.beginVerify(targetOrder.order_id)) return;
      if (!silent) setVerifying(true);
      try {
        const order = targetOrder.out_trade_no
          ? await api.paymentOrderVerify(targetOrder.out_trade_no)
          : await api.paymentOrderGet(targetOrder.order_id);

        if (order.status === 'COMPLETED') {
          orderTracker.markSettled(targetOrder.order_id);
          const refreshPromise = Promise.resolve(onPaid());
          if (!mountedRef.current || orderGenRef.current !== myGen) {
            await refreshPromise;
            return;
          }
          const doneGen = ++orderGenRef.current;
          await refreshPromise;
          if (!mountedRef.current || orderGenRef.current !== doneGen) return;
          const finalPay = order.pay_amount > 0 ? order.pay_amount : targetOrder.pay_amount;
          const finalCredit = order.amount > 0 ? order.amount : targetOrder.amount;
          const finalType = order.order_type || targetOrder.order_type || 'balance';
          setOrderDone({ amount: finalPay, credited: finalCredit, orderType: finalType, giftCard: order.gift_card ?? null });
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(finalType === 'gift_card' ? (isZh ? '礼品卡已签发' : 'Gift card minted') : t('pay.completedTitle'));
        } else if (order.status === 'PAID' || order.status === 'RECHARGING') {
          orderTracker.markSettled(targetOrder.order_id);
          if (!mountedRef.current || orderGenRef.current !== myGen) return;
          // Paid at Alipay but balance credit is still settling; keep polling until COMPLETED.
          setPendingStatus(order.status);
        } else if (order.status === 'CANCELLED' || order.status === 'EXPIRED' || order.status === 'FAILED') {
          // Defer conflicting terminal states while cancelPending is in flight so a late
          // `already_paid` cancel response is never discarded.
          if (cancellingRef.current || orderTracker.isCancelling(targetOrder.order_id)) return;
          orderTracker.markSettled(targetOrder.order_id);
          if (!mountedRef.current || orderGenRef.current !== myGen) return;
          orderGenRef.current += 1;
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(t(`orders.status.${order.status}` as Parameters<typeof t>[0]));
        }
      } catch (e) {
        if (mountedRef.current && orderGenRef.current === myGen && !silent) onToast(errorText(e, t('common.genericError')));
      } finally {
        orderTracker.endVerify(targetOrder.order_id);
        if (mountedRef.current && !silent) setVerifying(false);
      }
    },
    [pendingOrder, orderTracker, onPaid, onToast, t],
  );

  // Poll every 3s + verify immediately on window focus while waiting for Alipay
  useEffect(() => {
    if (!pendingOrder) return;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    const poll = setInterval(() => {
      void verifyActiveOrder(true);
    }, 3000);
    const onFocus = () => void verifyActiveOrder(true);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
      window.removeEventListener('focus', onFocus);
    };
  }, [pendingOrder, verifyActiveOrder]);

  async function submitOrder() {
    if (!canSubmit) return;
    const submitGen = ++orderGenRef.current;
    setSubmitting(true);
    setError('');
    try {
      // Rust fills `return_url` from the active station's origin synchronously, avoiding
      // any pre-request async window across tab switches or unmounts.
      const payload: Record<string, unknown> = {
        amount: parsedAmount,
        payment_type: selectedMethod,
        order_type: orderMode,
        is_mobile: false,
      };
      if (orderMode === 'gift_card') {
        payload.gift_theme = giftTheme;
        if (giftGreeting.trim()) payload.gift_greeting = giftGreeting.trim();
        if (giftSenderName.trim()) payload.gift_sender_name = giftSenderName.trim();
      }
      const result = await api.paymentCreateOrder(payload);
      if (!mountedRef.current || orderGenRef.current !== submitGen) return;
      orderGenRef.current += 1;
      setPendingOrder(result);
      setPendingStatus('PENDING');
      setOrderDone(null);
      setNowMs(Date.now());
      if (result.pay_url) {
        await openUrl(result.pay_url).catch(() => {});
      }
    } catch (e) {
      if (mountedRef.current && orderGenRef.current === submitGen) {
        setError(errorText(e, t('common.genericError')));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  async function cancelPending() {
    if (!pendingOrder || cancellingRef.current) return;
    const myGen = orderGenRef.current;
    const targetOrder = pendingOrder;
    const targetId = targetOrder.order_id;
    if (!orderTracker.beginCancel(targetId)) return;
    cancellingRef.current = true;
    setCancelling(true);
    try {
      const res = await api.paymentOrderCancel(targetId);
      orderTracker.markSettled(targetId);
      if (isCancelAlreadyPaid(res)) {
        // Verify authoritative order status first so CN proxy reconciles its
        // balance watermark, then perform a single serialized balance refresh.
        const verified = targetOrder.out_trade_no
          ? await api.paymentOrderVerify(targetOrder.out_trade_no).catch(() => null)
          : await api.paymentOrderGet(targetId).catch(() => null);
        await onPaid();
        const outcome = classifyAlreadyPaidStatus(verified?.status);
        if (!mountedRef.current || orderGenRef.current !== myGen) return;
        if (outcome === 'completed') {
          orderGenRef.current += 1;
          const finalType = verified?.order_type || targetOrder.order_type || 'balance';
          setOrderDone({
            amount: verified && verified.pay_amount > 0 ? verified.pay_amount : targetOrder.pay_amount,
            credited: verified && verified.amount > 0 ? verified.amount : targetOrder.amount,
            orderType: finalType,
            giftCard: verified?.gift_card ?? null,
          });
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(finalType === 'gift_card' ? (isZh ? '礼品卡已签发' : 'Gift card minted') : t('pay.completedTitle'));
          return;
        }
        if (outcome === 'failed') {
          orderGenRef.current += 1;
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(t('pay.paidFulfillFailed'));
          return;
        }
        setPendingStatus(verified?.status === 'PAID' ? 'PAID' : 'RECHARGING');
        onToast(t('pay.paidPendingCredit'));
        return;
      }
      if (!mountedRef.current || orderGenRef.current !== myGen) return;
      orderGenRef.current += 1;
      setPendingOrder(null);
      setPendingStatus('PENDING');
      onToast(t('orders.cancelled'));
    } catch (e) {
      if (mountedRef.current && orderGenRef.current === myGen) onToast(errorText(e, t('common.genericError')));
    } finally {
      cancellingRef.current = false;
      orderTracker.endCancel(targetId);
      if (mountedRef.current) setCancelling(false);
    }
  }

  if (isPartnerManaged) {
    return (
      <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
        <p className="text-[13.5px] text-ink-2">{t('pay.partnerManagedNotice')}</p>
      </section>
    );
  }

  if (isMirrorExempt) {
    return (
      <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
        <p className="text-[13.5px] text-ink-2">{t('pay.mirrorExemptNotice')}</p>
      </section>
    );
  }

  if (orderDone) {
    const gc = orderDone.giftCard;
    if (orderDone.orderType === 'gift_card' && gc) {
      const doneShareUrl = buildGiftCardShareUrl(gc.share_token, relayOrigin);
      const spec = getGiftCardThemeSpec(gc.theme);
      return (
        <section className="card settings-section rise items-center py-7" style={{ '--i': 1 } as CSSProperties}>
          <div className="flex size-11 items-center justify-center rounded-full bg-ok/15 text-ok">
            <Icon name="gift" className="size-5" />
          </div>
          <h2 className="text-[18px] font-bold">{isZh ? '栖云礼笺已签发' : 'Gift Card Minted'}</h2>
          <p className="text-[13px] text-ink-2 text-center">
            {isZh
              ? '本单累计充值金额已计入你的会员进度。轻点礼卡可翻转查看卡密，或一键分享给好友拆封。'
              : 'Qualified recharge has been credited to your membership. Flip the card to view its code or share the unboxing link.'}
          </p>
          <div
            className={`w-full max-w-[400px] rounded-2xl p-4 ${
              spec.isDarkStage ? 'bg-[#121216]' : 'bg-[#F4F0E8] dark:bg-black/30'
            }`}
          >
            <GiftCardVisual
              theme={gc.theme}
              value={gc.value}
              greeting={gc.greeting}
              senderName={gc.sender_name}
              code={gc.code}
              source={gc.source}
              expiresAt={gc.expires_at}
              size="md"
              flippable
            />
          </div>
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            {doneShareUrl && (
              <button
                className="btn btn-primary"
                onClick={async () => {
                  await navigator.clipboard.writeText(doneShareUrl).catch(() => {});
                  onToast(isZh ? '礼笺专属链接已复制' : 'Gift link copied');
                }}
              >
                <Icon name="externalLink" className="size-4" />
                {isZh ? '复制礼笺链接' : 'Copy Gift Link'}
              </button>
            )}
            <button
              className="btn btn-quiet"
              disabled={exportingPoster}
              onClick={async () => {
                setExportingPoster(true);
                try {
                  const blob = await exportGiftCardPosterPng(gc, { isZh, shareUrl: doneShareUrl });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `cloudborne-gift-${gc.code || gc.id}.png`;
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  URL.revokeObjectURL(url);
                  onToast(isZh ? '高清礼卡海报已保存' : 'Gift poster saved');
                } catch {
                  onToast(isZh ? '导出海报失败' : 'Export failed');
                } finally {
                  setExportingPoster(false);
                }
              }}
            >
              <Icon name="download" className="size-4" />
              {exportingPoster ? t('common.wait') : isZh ? '保存高清礼图' : 'Save Poster PNG'}
            </button>
            <button className="btn btn-quiet" onClick={onViewGiftWallet}>
              {isZh ? '前往我的礼卡夹' : 'My Gift Cards'}
            </button>
            <button className="btn btn-quiet" onClick={() => setOrderDone(null)}>
              {isZh ? '再买一张' : 'Buy Another'}
            </button>
          </div>
        </section>
      );
    }
    return (
      <section className="card settings-section rise text-center items-center py-8" style={{ '--i': 1 } as CSSProperties}>
        <div className="flex size-12 items-center justify-center rounded-full bg-ok/15 text-ok">
          <Icon name="check" className="size-6" />
        </div>
        <h2 className="text-[18px] font-bold">{t('pay.completedTitle')}</h2>
        <p className="text-[13.5px] text-ink-2">{t('pay.completedDesc', { amount: dollars(orderDone.credited) })}</p>
        <div className="mt-2 flex gap-2">
          <button className="btn btn-primary" onClick={() => setOrderDone(null)}>
            {t('pay.continueRecharge')}
          </button>
          {canViewOrders && (
            <button className="btn btn-quiet" onClick={onViewOrders}>
              {t('wallet.tabOrders')}
            </button>
          )}
        </div>
      </section>
    );
  }

  if (pendingOrder) {
    const remainSec = Math.max(0, Math.floor((Date.parse(pendingOrder.expires_at) - nowMs) / 1000));
    const mm = String(Math.floor(remainSec / 60)).padStart(2, '0');
    const ss = String(remainSec % 60).padStart(2, '0');
    const crediting = pendingStatus === 'PAID' || pendingStatus === 'RECHARGING';
    const orderSettled = orderTracker.isSettled(pendingOrder.order_id);
    const orderBusy = orderTracker.isBusy(pendingOrder.order_id);
    const expiredLocally = !crediting && isPaymentOrderExpired(pendingOrder.expires_at, nowMs);
    return (
      <section className="card settings-section rise mx-auto max-w-xl" style={{ '--i': 1 } as CSSProperties}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[17px] font-semibold">
              {crediting ? t('orders.status.RECHARGING') : t('pay.waitingTitle')}
            </h2>
            <p className="mt-1 text-[13px] text-ink-2">{t('pay.waitingDesc')}</p>
          </div>
          {crediting ? (
            <span className="rounded-full bg-ok/15 px-2.5 py-1 text-xs font-semibold text-ok">
              {t(`orders.status.${pendingStatus}` as Parameters<typeof t>[0])}
            </span>
          ) : (
            <span className="rounded-full bg-warn/15 px-2.5 py-1 text-xs font-semibold tabular-nums text-warn">
              {t('pay.expiresIn', { time: `${mm}:${ss}` })}
            </span>
          )}
        </div>

        <div className="grid gap-2 rounded-xl border border-line bg-field p-3.5 text-[13px] tabular-nums">
          {pendingOrder.out_trade_no && (
            <div className="flex justify-between gap-2">
              <span className="text-ink-3">{t('pay.orderNo')}</span>
              <code className="font-mono text-xs">{pendingOrder.out_trade_no}</code>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <span className="text-ink-3">{t('pay.payAmount')}</span>
            <strong className="text-[15px]">{cny(pendingOrder.pay_amount)}</strong>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {!crediting && pendingOrder.pay_url && (
            <button
              className="btn btn-primary"
              disabled={cancelling || expiredLocally || orderSettled || orderBusy}
              onClick={() => {
                if (
                  cancellingRef.current ||
                  orderTracker.isSettled(pendingOrder.order_id) ||
                  orderTracker.isBusy(pendingOrder.order_id)
                ) {
                  return;
                }
                const clickNow = Date.now();
                if (isPaymentOrderExpired(pendingOrder.expires_at, clickNow)) {
                  setNowMs(clickNow);
                  onToast(t('pay.orderExpired'));
                  return;
                }
                openUrl(pendingOrder.pay_url!).catch(() => {});
              }}
            >
              <Icon name="externalLink" className="size-4" />
              {t('pay.reopenBrowser')}
            </button>
          )}
          <button className="btn btn-quiet" disabled={verifying || orderBusy} onClick={() => void verifyActiveOrder(false)}>
            {verifying ? t('common.wait') : t('pay.verifyNow')}
          </button>
          {!crediting && (
            <button className="btn text-ink-3 ml-auto" disabled={cancelling || orderSettled || orderBusy} onClick={() => void cancelPending()}>
              {cancelling ? t('common.wait') : t('pay.cancelOrder')}
            </button>
          )}
        </div>
      </section>
    );
  }

  if (isCnMirror && !canOnlineRecharge) {
    return (
      <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
        <div className="flex items-start gap-3">
          <Icon name="wallet" className="mt-0.5 size-5 shrink-0 text-ink-2" />
          <div className="min-w-0 flex-1 space-y-2">
            <h2 className="text-[15px] font-semibold">{t('station.cn')} · {t('wallet.tabRecharge')}</h2>
            <p className="text-[13px] leading-relaxed text-ink-2">{t('station.cnBalanceHint')}</p>
            {onSwitchToGlobal && (
              <button className="btn btn-primary mt-1" onClick={onSwitchToGlobal}>
                {t('station.switchToGlobal')}
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (loading) {
    return (
      <div className="pay-layout">
        <div className="card settings-section">
          <div className="cb-sk-bone h-5 w-32" />
          <div className="pay-presets">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="cb-sk-bone h-16" />
            ))}
          </div>
          <div className="cb-sk-bone h-10 w-full" />
        </div>
        <div className="card pay-summary">
          <div className="cb-sk-bone h-6 w-28" />
          <div className="cb-sk-bone h-20 w-full" />
          <div className="cb-sk-bone h-11 w-full" />
        </div>
      </div>
    );
  }

  if (!canOnlineRecharge || !checkout || checkout.balance_disabled || methodEntries.length === 0) {
    return (
      <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
        <p className="text-[13.5px] text-ink-2">{error || t('pay.unavailable')}</p>
      </section>
    );
  }

  const activePresets = orderMode === 'gift_card' ? GIFT_PRESET_AMOUNTS : PRESET_AMOUNTS;

  return (
    <div className="pay-layout rise" style={{ '--i': 1 } as CSSProperties}>
      <div className="card settings-section">
        {/* Mode Switcher: Balance Top-Up vs Buy Gift Card */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line">
          <div className="seg seg-sm" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={orderMode === 'balance'}
              className={orderMode === 'balance' ? 'on' : ''}
              onClick={() => switchOrderMode('balance')}
            >
              {isZh ? '余额充值' : 'Balance Top-Up'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={orderMode === 'gift_card'}
              className={orderMode === 'gift_card' ? 'on' : ''}
              onClick={() => switchOrderMode('gift_card')}
            >
              <Icon name="gift" className="mr-1 inline size-3.5" />
              {isZh ? '购买礼品卡' : 'Buy Gift Card'}
            </button>
          </div>
          {orderMode === 'gift_card' && (
            <span className="text-[11.5px] text-ink-3">
              {isZh ? '栖云礼笺 · 累充计入购买人' : 'Song craft · Counts toward buyer tier'}
            </span>
          )}
        </div>

        {/* Gift Card Theme & Greeting Customization */}
        {orderMode === 'gift_card' && (
          <div className="space-y-3 border-b border-line pb-4">
            <div>
              <h2 className="mb-2 text-[13.5px] font-semibold text-ink-2">
                {isZh ? '选择礼卡卡面（宋器五大雅色）' : 'Choose Card Face'}
              </h2>
              <div className="grid grid-cols-5 gap-2">
                {PURCHASABLE_GIFT_CARD_THEMES.map((th) => {
                  const on = giftTheme === th.id;
                  return (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => setGiftTheme(th.id)}
                      className={`flex flex-col items-center gap-1.5 rounded-xl border p-2 text-center transition-all ${
                        on ? 'border-accent bg-accent/10 shadow-sm' : 'border-line hover:border-ink-3'
                      }`}
                    >
                      <span
                        className="h-6 w-full rounded-md border"
                        style={{
                          background: th.swatchGradient,
                          borderColor: th.swatchBorder || 'rgba(0,0,0,0.14)',
                        }}
                      />
                      <span className="text-[11px] font-semibold leading-tight truncate w-full">
                        {isZh ? th.nameZh.split('·')[0].trim() : th.nameEn.split(' ')[0]}
                      </span>
                      <span className="text-[10px] text-ink-3 truncate w-full">
                        {isZh ? th.occasionZh : th.occasionEn}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="form-row sm:col-span-2">
                <span>{isZh ? '写一句赠礼寄语（可选，付后亦可修改）' : 'Personal Greeting (optional)'}</span>
                <input
                  className="field"
                  maxLength={120}
                  value={giftGreeting}
                  placeholder={
                    isZh
                      ? getGiftCardThemeSpec(giftTheme).defaultWishZh
                      : getGiftCardThemeSpec(giftTheme).defaultWishEn
                  }
                  onChange={(e) => setGiftGreeting(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-1.5 sm:col-span-2">
                {GIFT_CARD_GREETING_PRESETS.map((preset) => (
                  <button
                    key={preset.labelEn}
                    type="button"
                    className="rounded-full bg-quiet px-2.5 py-0.5 text-[11px] text-ink-2 hover:text-ink"
                    onClick={() => {
                      setGiftGreeting(isZh ? preset.textZh : preset.textEn);
                      setGiftTheme(preset.recommendedTheme);
                    }}
                  >
                    {isZh ? preset.labelZh : preset.labelEn}
                  </button>
                ))}
              </div>
              <label className="form-row sm:col-span-2">
                <span>{isZh ? '署名人（展示在礼笺落款）' : 'From (shown on gift card)'}</span>
                <input
                  className="field"
                  maxLength={40}
                  value={giftSenderName}
                  placeholder={user.username || (isZh ? '你的昵称' : 'Your name')}
                  onChange={(e) => setGiftSenderName(e.target.value)}
                />
              </label>
            </div>
          </div>
        )}

        <div className="space-y-3">
          <h2 className="text-[14px] font-semibold text-ink-2">
            {orderMode === 'gift_card' ? (isZh ? '选择礼品卡面值' : 'Select Gift Card Value') : t('pay.selectAmount')}
          </h2>
          <div className="pay-presets">
            {activePresets.map((amt) => {
              const disabled = (minAmount > 0 && amt < minAmount) || (maxAmount > 0 && amt > maxAmount);
              const active = parsedAmount === amt;
              return (
                <button
                  key={amt}
                  type="button"
                  disabled={disabled}
                  className={`pay-preset ${active ? 'on' : ''}`}
                  onClick={() => setAmountInput(String(amt))}
                >
                  <b>{cny(amt, false)}</b>
                  <span>{dollars(amt * multiplier)}</span>
                </button>
              );
            })}
          </div>
          <label className="form-row">
            <span>{t('pay.customAmount')}</span>
            <input
              className="field tabular-nums"
              inputMode="decimal"
              value={amountInput}
              placeholder="500"
              onChange={(e) => setAmountInput(e.target.value.replace(/[^\d.]/g, ''))}
            />
          </label>
          {amountError && <p className="text-xs font-medium text-warn">{amountError}</p>}
        </div>

        <div className="space-y-2.5 border-t border-line pt-4">
          <h2 className="text-[14px] font-semibold text-ink-2">{t('pay.method')}</h2>
          <div className="flex flex-wrap gap-2">
            {methodEntries.map(([type, info]) => {
              const on = selectedMethod === type;
              const isAlipay = type.toLowerCase().includes('alipay');
              return (
                <button
                  key={type}
                  type="button"
                  className={`cb-gpick-item ${on ? 'on' : ''}`}
                  onClick={() => setSelectedMethod(type)}
                >
                  <Icon name="wallet" className="size-4 text-ink-2" />
                  <span className="font-medium">{info.display_name || (isAlipay ? t('pay.alipay') : type)}</span>
                  {isAlipay && checkout.alipay_desktop_web_only && (
                    <span className="rounded bg-quiet px-1.5 py-0.5 text-[10.5px] text-ink-2">{t('pay.alipayDesktopBadge')}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {error && <div className="usage-error">{error}</div>}
      </div>

      <aside className="card pay-summary">
        <div className="flex items-center justify-between text-xs text-ink-3">
          <span>{orderMode === 'gift_card' ? (isZh ? '实时礼笺预览' : 'Live Gift Card Preview') : t('pay.summary')}</span>
          <span className="truncate font-medium text-ink-2">{user.username || user.email}</span>
        </div>

        {orderMode === 'gift_card' && (
          <div
            className={`rounded-2xl p-3 ${
              getGiftCardThemeSpec(giftTheme).isDarkStage ? 'bg-[#121216]' : 'bg-[#F4F0E8] dark:bg-black/30'
            }`}
          >
            <GiftCardVisual
              theme={giftTheme}
              value={creditedUsd > 0 ? creditedUsd : 100}
              greeting={giftGreeting}
              senderName={giftSenderName}
              source="purchase"
              size="sm"
            />
          </div>
        )}

        {tierPreview && (
          <div
            key={tierPreview.pulseKey}
            className={`pay-tier-box ${tierPreview.willUpgrade ? 'is-upgrading' : ''}`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="cb-tier-tag cb-tier-tag--compact" data-tier={tierPreview.currentCode}>
                  {tierPreview.currentCode}
                </span>
                <span className="text-xs font-semibold truncate">{tierPreview.currentName}</span>
                {tierPreview.willUpgrade && (
                  <span className="cb-tier-tag cb-tier-tag--compact" data-tier={tierPreview.displayCode}>
                    {t('pay.tierInstantUpgrade')}
                  </span>
                )}
              </div>
              <button type="button" className="cb-gpick-locked__cta" onClick={onOpenMembership}>
                {t('member.viewPerks')} →
              </button>
            </div>

            <div className="pay-tier-track cb-tier-bar">
              <div className="cb-tier-bar__fill" data-tier={tierPreview.currentCode} style={{ width: `${tierPreview.basePercent}%` }} />
              {tierPreview.deltaPercent > 0 && (
                <div
                  className="pay-tier-delta"
                  data-tier={tierPreview.displayCode}
                  style={{ left: `${tierPreview.basePercent}%`, width: `${tierPreview.deltaPercent}%` }}
                />
              )}
            </div>

            <p className="text-xs leading-relaxed text-ink-2 tabular-nums">
              {tierPreview.willUpgrade
                ? t('pay.tierWillUpgrade', { tier: tierPreview.projectedName })
                : tierPreview.remaining !== null && tierPreview.nextName
                  ? t('pay.tierStillNeed', { tier: tierPreview.nextName, amount: cny(tierPreview.remaining) })
                  : t('pay.tierTopActive')}
            </p>
            {tierPreview.additionalConc > 0 && (
              <p className="text-[11.5px] font-medium text-ok tabular-nums">{t('pay.tierConcGain', { n: tierPreview.additionalConc })}</p>
            )}
          </div>
        )}

        <dl className="grid gap-2 border-y border-line py-3 text-[13px] tabular-nums">
          <div className="flex justify-between">
            <dt className="text-ink-3">
              {orderMode === 'gift_card' ? (isZh ? '礼品卡面值' : 'Gift Card Value') : t('pay.creditAmount')}
            </dt>
            <dd className="font-semibold text-ok">{parsedAmount > 0 ? dollars(creditedUsd) : '—'}</dd>
          </div>
          {orderMode === 'balance' ? (
            <div className="flex justify-between">
              <dt className="text-ink-3">{t('pay.projectedBalance')}</dt>
              <dd>{parsedAmount > 0 ? dollars(projectedBalance) : '—'}</dd>
            </div>
          ) : (
            <div className="flex justify-between">
              <dt className="text-ink-3">{isZh ? '有效期' : 'Expiry'}</dt>
              <dd>{isZh ? '永不过期 · 支持转赠' : 'No expiry · Transferable'}</dd>
            </div>
          )}
          <div className="flex justify-between">
            <dt className="text-ink-3">{t('pay.fee')}</dt>
            <dd className={feeRate <= 0 ? 'text-ok' : ''}>{feeRate > 0 ? (parsedAmount > 0 ? cny(feeAmount) : '—') : t('pay.feeFree')}</dd>
          </div>
          <div className="flex justify-between pt-1 text-[15px] font-bold">
            <dt>{t('pay.payAmount')}</dt>
            <dd>{parsedAmount > 0 ? cny(totalPay) : '—'}</dd>
          </div>
        </dl>

        <button type="button" className="pay-submit-btn w-full tabular-nums" disabled={!canSubmit} onClick={submitOrder}>
          {submitting
            ? t('common.wait')
            : orderMode === 'gift_card'
              ? isZh
                ? `支付 ${parsedAmount > 0 ? cny(totalPay) : ''} 签发礼笺`
                : `Pay ${parsedAmount > 0 ? cny(totalPay) : ''} for Gift Card`
              : t('pay.submit', { amount: parsedAmount > 0 ? cny(totalPay) : '' })}
        </button>

        {checkout.refund_fee_rate && checkout.refund_fee_rate > 0 ? (
          <p className="text-[11.5px] leading-relaxed text-ink-3">{t('pay.refundPolicy', { rate: checkout.refund_fee_rate })}</p>
        ) : null}
      </aside>
    </div>
  );
}

function OrdersPane({
  canOnlineRecharge,
  orderTracker,
  onResumedOrder,
  onBalanceChanged,
  onToast,
}: {
  canOnlineRecharge: boolean;
  orderTracker: PaymentOrderTracker;
  onResumedOrder: (resumed: CreateOrderResult) => void;
  onBalanceChanged: () => Promise<void> | void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<'all' | 'completed' | 'pending' | 'refund'>('all');
  const [orders, setOrders] = useState<PaymentOrder[] | null>(null);
  const [refundAll, setRefundAll] = useState<PaymentOrder[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [eligibleProviders, setEligibleProviders] = useState<Set<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [refundTarget, setRefundTarget] = useState<PaymentOrder | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refundBusy, setRefundBusy] = useState(false);
  const [selectedGiftCard, setSelectedGiftCard] = useState<GiftCard | null>(null);
  const { lang } = useI18n();
  const isZh = lang.startsWith('zh');
  const listGenRef = useRef(0);
  const filterRef = useRef(filter);
  const pageTrackerRef = useRef(new OrderPageTracker());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!orders?.some((o) => o.status === 'PENDING')) return;
    const id = setInterval(() => setNowMs(Date.now()), 15000);
    return () => clearInterval(id);
  }, [orders]);

  const load = useCallback(
    async (p: number, targetFilter: 'all' | 'completed' | 'pending' | 'refund' = filterRef.current) => {
      const g = ++listGenRef.current;
      setLoading(true);
      try {
        if (targetFilter === 'refund') {
          // Relay accepts only a single status query; walk all pages (up to 1,000 orders)
          // so refund orders beyond the first page are never dropped.
          const collected: PaymentOrder[] = [];
          const seen = new Set<number>();
          for (let scanPage = 1; scanPage <= REFUND_SCAN_MAX_PAGES; scanPage++) {
            const res = await api.paymentOrdersList(scanPage, REFUND_SCAN_PAGE_SIZE);
            if (g !== listGenRef.current || targetFilter !== filterRef.current) return;
            for (const item of res.items ?? []) {
              if (item.status !== 'PENDING') orderTracker.markSettled(item.id);
              if (!seen.has(item.id) && REFUND_FILTER_STATUSES.has(item.status)) {
                seen.add(item.id);
                collected.push(item);
              }
            }
            if (!res.items || res.items.length < REFUND_SCAN_PAGE_SIZE || scanPage * REFUND_SCAN_PAGE_SIZE >= res.total) {
              break;
            }
          }
          if (g !== listGenRef.current || targetFilter !== filterRef.current) return;
          setRefundAll(collected);
          const start = (p - 1) * ORDERS_PAGE_SIZE;
          setOrders(collected.slice(start, start + ORDERS_PAGE_SIZE));
          setTotal(collected.length);
          pageTrackerRef.current.commitLoaded(p);
          setPage(p);
          setError('');
        } else {
          setRefundAll(null);
          const statusParam = targetFilter === 'completed' ? 'COMPLETED' : targetFilter === 'pending' ? 'PENDING' : undefined;
          const res = await api.paymentOrdersList(p, ORDERS_PAGE_SIZE, statusParam);
          if (g !== listGenRef.current || targetFilter !== filterRef.current) return;
          const items = res.items ?? [];
          for (const item of items) {
            if (item.status !== 'PENDING') orderTracker.markSettled(item.id);
          }
          setOrders(items);
          setTotal(res.total);
          pageTrackerRef.current.commitLoaded(p);
          setPage(p);
          setError('');
        }
      } catch (e) {
        if (g === listGenRef.current && targetFilter === filterRef.current) {
          pageTrackerRef.current.rollbackFailed();
          setError(errorText(e, t('common.genericError')));
        }
      } finally {
        if (g === listGenRef.current) setLoading(false);
      }
    },
    [orderTracker, t],
  );

  const reloadCurrent = useCallback(() => {
    void load(pageTrackerRef.current.targetPage, filterRef.current);
  }, [load]);

  useEffect(() => {
    filterRef.current = filter;
    const firstPage = pageTrackerRef.current.resetForFilter();
    void load(firstPage, filter);
  }, [filter, load]);

  function selectFilter(nextFilter: 'all' | 'completed' | 'pending' | 'refund') {
    if (nextFilter === filterRef.current) return;
    filterRef.current = nextFilter;
    pageTrackerRef.current.resetForFilter();
    setFilter(nextFilter);
  }

  function goPage(nextPage: number) {
    pageTrackerRef.current.requestPage(nextPage);
    if (filterRef.current === 'refund' && refundAll) {
      const start = (nextPage - 1) * ORDERS_PAGE_SIZE;
      setOrders(refundAll.slice(start, start + ORDERS_PAGE_SIZE));
      pageTrackerRef.current.commitLoaded(nextPage);
      setPage(nextPage);
      return;
    }
    void load(nextPage, filterRef.current);
  }

  useEffect(() => {
    api
      .paymentRefundEligibleProviders()
      .then((r) => setEligibleProviders(new Set(r.provider_instance_ids ?? [])))
      .catch(() => {});
  }, []);

  async function resumeOrder(o: PaymentOrder) {
    if (!orderTracker.canStartResume(o.id)) return;
    const now = Date.now();
    setNowMs(now);
    if (!canResumePaymentOrder(o, now, canOnlineRecharge)) {
      if (o.status === 'PENDING' && isPaymentOrderExpired(o.expires_at, now)) {
        onToast(t('pay.orderExpired'));
        reloadCurrent();
      }
      return;
    }

    const epoch = orderTracker.beginResume(o.id);
    if (epoch === null) return;
    try {
      // Rust fills `return_url` from the active station's origin synchronously, avoiding
      // any pre-request async gap across unmounts or tab switches.
      const result = await api.paymentOrderResume(o.id, { is_mobile: false });
      if (!mountedRef.current || !orderTracker.isResumeValid(o.id, epoch)) {
        return;
      }
      const afterNow = Date.now();
      setNowMs(afterNow);
      const launch = decideResumeLaunch(result, o.expires_at, afterNow);
      if (launch.kind === 'expired') {
        orderTracker.markSettled(o.id);
        onToast(t('pay.orderExpired'));
        reloadCurrent();
        return;
      }
      if (launch.kind === 'web_only') {
        onToast(t('pay.resumeWebOnly'));
        return;
      }
      if (launch.kind === 'unavailable') {
        onToast(t('pay.resumeUnavailable'));
        reloadCurrent();
        return;
      }
      await openUrl(launch.url).catch(() => {});
      if (!mountedRef.current || !orderTracker.isResumeValid(o.id, epoch)) {
        return;
      }
      onResumedOrder(result);
    } catch (e) {
      if (!mountedRef.current || !orderTracker.isResumeValid(o.id, epoch)) {
        return;
      }
      onToast(errorText(e, t('common.genericError')));
      const code = errorCode(e);
      if (code === 'ORDER_NOT_PENDING' || code === 'ORDER_EXPIRED') {
        orderTracker.markSettled(o.id);
      }
      if (shouldRefreshOrdersAfterResumeError(code)) {
        reloadCurrent();
      }
    } finally {
      orderTracker.endResume(o.id);
    }
  }

  async function cancelOrder(o: PaymentOrder) {
    if (!orderTracker.beginCancel(o.id)) return;
    try {
      const res = await api.paymentOrderCancel(o.id);
      orderTracker.markSettled(o.id);
      if (isCancelAlreadyPaid(res)) {
        // Verify authoritative order status first so CN proxy reconciles its
        // balance watermark, then perform a single serialized balance refresh.
        const verified = o.out_trade_no
          ? await api.paymentOrderVerify(o.out_trade_no).catch(() => null)
          : await api.paymentOrderGet(o.id).catch(() => null);
        await onBalanceChanged();
        const outcome = classifyAlreadyPaidStatus(verified?.status);
        if (mountedRef.current) {
          onToast(
            outcome === 'completed'
              ? t('pay.completedTitle')
              : outcome === 'failed'
                ? t('pay.paidFulfillFailed')
                : t('pay.paidPendingCredit'),
          );
        }
      } else if (mountedRef.current) {
        onToast(t('orders.cancelled'));
      }
      if (mountedRef.current) reloadCurrent();
    } catch (e) {
      if (mountedRef.current) onToast(errorText(e, t('common.genericError')));
    } finally {
      orderTracker.endCancel(o.id);
    }
  }

  async function verifyOrder(o: PaymentOrder) {
    if (!orderTracker.beginVerify(o.id)) return;
    try {
      const updated = o.out_trade_no ? await api.paymentOrderVerify(o.out_trade_no) : await api.paymentOrderGet(o.id);
      if (updated.status !== 'PENDING') {
        orderTracker.markSettled(o.id);
      }
      if (updated.status === 'COMPLETED') {
        await onBalanceChanged();
        if (mountedRef.current) onToast(t('pay.completedTitle'));
      } else if (updated.status === 'PAID' || updated.status === 'RECHARGING') {
        if (mountedRef.current) onToast(t('orders.status.RECHARGING'));
      }
      if (mountedRef.current) reloadCurrent();
    } catch (e) {
      if (mountedRef.current) onToast(errorText(e, t('common.genericError')));
    } finally {
      orderTracker.endVerify(o.id);
    }
  }

  async function submitRefund() {
    if (!refundTarget || !refundReason.trim()) return;
    setRefundBusy(true);
    try {
      await api.paymentRefundRequest(refundTarget.id, refundReason.trim());
      if (!mountedRef.current) return;
      onToast(t('orders.refundSubmitted'));
      setRefundTarget(null);
      setRefundReason('');
      reloadCurrent();
    } catch (e) {
      if (mountedRef.current) onToast(errorText(e, t('common.genericError')));
    } finally {
      if (mountedRef.current) setRefundBusy(false);
    }
  }

  const statusText = (s: string) => {
    const key = `orders.status.${s}` as Parameters<typeof t>[0];
    const translated = t(key);
    return translated === key ? s : translated;
  };

  return (
    <section className="card usage-card rise" style={{ '--i': 1 } as CSSProperties}>
      <div className="usage-card-head flex-wrap gap-2">
        <div className="seg seg-sm" role="tablist">
          {(['all', 'completed', 'pending', 'refund'] as const).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => selectFilter(f)}>
              {t(`orders.filter${f[0].toUpperCase()}${f.slice(1)}` as Parameters<typeof t>[0])}
            </button>
          ))}
        </div>
        <button className="usage-refresh" disabled={loading} onClick={reloadCurrent} aria-label={t('usage.refresh')}>
          <Icon name="refresh" className={`size-[15px] ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && <div className="usage-error">{error}</div>}
      {orders === null ? (
        !error && <p className="usage-empty">{t('common.wait')}</p>
      ) : orders.length === 0 ? (
        <p className="usage-empty">{t('orders.empty')}</p>
      ) : (
        <ul className="redeem-list">
          {orders.map((o) => {
            const canRefund =
              o.status === 'COMPLETED' &&
              (!o.provider_instance_id || eligibleProviders.size === 0 || eligibleProviders.has(o.provider_instance_id));
            const settled = orderTracker.isSettled(o.id);
            const busy = orderTracker.isBusy(o.id);
            const resumingThis = orderTracker.isResuming(o.id);
            const verifyingThis = orderTracker.isVerifying(o.id);
            const cancellingThis = orderTracker.isCancelling(o.id);
            return (
              <li key={o.out_trade_no || o.id} className="redeem-row">
                <i aria-hidden>
                  <Icon name="receipt" className="size-3.5" />
                </i>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <b className="font-mono text-[12.5px]">{o.out_trade_no || '—'}</b>
                    {o.order_type === 'gift_card' && (
                      <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-accent">
                        {isZh ? '礼品卡' : 'Gift Card'}
                      </span>
                    )}
                    <span className="rounded bg-quiet px-1.5 py-0.5 text-[11px] font-medium text-ink-2">{statusText(o.status)}</span>
                  </div>
                  <span className="text-xs text-ink-3">
                    {o.payment_type.toUpperCase()} · {when(o.completed_at || o.created_at)}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <div className="redeem-row-end">
                    <b>{cny(o.pay_amount)}</b>
                    <span className="text-[11px] text-ink-3">{dollars(o.amount)}</span>
                  </div>
                  {o.status === 'COMPLETED' && o.gift_card && (
                    <button
                      className="btn btn-primary h-7 px-2.5 text-xs"
                      onClick={() => setSelectedGiftCard(o.gift_card!)}
                    >
                      <Icon name="gift" className="size-3.5" />
                      {isZh ? '查看礼卡' : 'View Card'}
                    </button>
                  )}
                  {(o.status === 'PENDING' || o.status === 'PAID' || o.status === 'RECHARGING') && (
                    <>
                      {!settled && canResumePaymentOrder(o, nowMs, canOnlineRecharge) && (
                        <button
                          className="btn btn-primary h-7 px-2.5 text-xs"
                          disabled={orderTracker.isAnyResuming() || busy}
                          onClick={() => void resumeOrder(o)}
                        >
                          {resumingThis ? t('common.wait') : t('orders.payNow')}
                        </button>
                      )}
                      <button
                        className="btn btn-quiet h-7 px-2 text-xs"
                        disabled={busy}
                        onClick={() => void verifyOrder(o)}
                      >
                        {verifyingThis ? t('common.wait') : t('pay.verifyNow')}
                      </button>
                      {o.status === 'PENDING' && !settled && (
                        <button
                          className="btn text-ink-3 h-7 px-2 text-xs"
                          disabled={busy}
                          onClick={() => void cancelOrder(o)}
                        >
                          {cancellingThis ? t('common.wait') : t('pay.cancelOrder')}
                        </button>
                      )}
                    </>
                  )}
                  {canRefund && (
                    <button
                      className="btn btn-quiet h-7 px-2.5 text-xs"
                      onClick={() => {
                        setRefundTarget(o);
                        setRefundReason('');
                      }}
                    >
                      {t('orders.requestRefund')}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {total > ORDERS_PAGE_SIZE && (
        <div className="mt-3 flex items-center justify-end gap-2">
          <button className="btn btn-quiet h-8 px-3 text-xs" disabled={page <= 1 || loading} onClick={() => goPage(page - 1)}>
            ←
          </button>
          <span className="text-xs text-ink-3 tabular-nums">
            {page} / {Math.ceil(total / ORDERS_PAGE_SIZE)}
          </span>
          <button
            className="btn btn-quiet h-8 px-3 text-xs"
            disabled={page * ORDERS_PAGE_SIZE >= total || loading}
            onClick={() => goPage(page + 1)}
          >
            →
          </button>
        </div>
      )}

      {refundTarget && (
        <Dialog
          title={t('orders.refundTitle')}
          onClose={() => setRefundTarget(null)}
          footer={
            <>
              <button className="btn btn-quiet" onClick={() => setRefundTarget(null)}>
                {t('common.cancel')}
              </button>
              <button className="btn btn-primary" disabled={!refundReason.trim() || refundBusy} onClick={submitRefund}>
                {refundBusy ? t('common.wait') : t('orders.requestRefund')}
              </button>
            </>
          }
        >
          <div className="form-grid">
            <p className="text-[13px] text-ink-2 font-mono">{refundTarget.out_trade_no}</p>
            <label className="form-row">
              <span>{t('orders.refundReason')}</span>
              <textarea
                className="field"
                rows={3}
                value={refundReason}
                placeholder={t('orders.refundPlaceholder')}
                onChange={(e) => setRefundReason(e.target.value)}
                autoFocus
              />
            </label>
          </div>
        </Dialog>
      )}
      {selectedGiftCard && (
        <GiftCardShareModal
          card={selectedGiftCard}
          owned
          onClose={() => setSelectedGiftCard(null)}
          onUpdated={(updated) => {
            setSelectedGiftCard(updated);
            reloadCurrent();
          }}
          onClaimed={() => {
            void onBalanceChanged();
            reloadCurrent();
          }}
          onToast={onToast}
        />
      )}
    </section>
  );
}
