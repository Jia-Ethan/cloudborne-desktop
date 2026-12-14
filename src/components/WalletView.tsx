import { openUrl } from '@tauri-apps/plugin-opener';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  api,
  errorText,
  type CreateOrderResult,
  type PaymentCheckoutInfo,
  type PaymentOrder,
  type PublicSettings,
  type User,
  type UserMembershipInfo,
} from '../api';
import { cny, computeRechargeFee, dollars } from '../format';
import { useI18n } from '../i18n';
import {
  getEffectiveMemberIdentity,
  getTierDisplayName,
  normalizeTierCode,
  projectMembershipAfterRecharge,
} from '../membership';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { MemberSeal } from './MemberSeal';
import { RedeemView } from './RedeemView';
import { when } from './WinnerSheet';

export type WalletTab = 'recharge' | 'redeem' | 'orders';

const PRESET_AMOUNTS = [100, 500, 1000, 2000, 5000, 10000];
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
  const canOnlineRecharge = Boolean(publicSettings?.payment_enabled) && !publicSettings?.payment_balance_disabled && !isCnMirror && !isPartnerManaged;

  const [tab, setTab] = useState<WalletTab>(() => {
    if (initialTab) return initialTab;
    return canOnlineRecharge ? 'recharge' : 'redeem';
  });

  useEffect(() => {
    if (!initialTab) return;
    setTab(initialTab);
    onInitialTabConsumed?.();
  }, [initialTab, onInitialTabConsumed]);

  return (
    <div className="main-scroll">
      <div className="main-column">
        <div className="usage-head rise" style={{ '--i': 0 } as CSSProperties}>
          <div className="seg" role="tablist">
            <button role="tab" aria-selected={tab === 'recharge'} className={tab === 'recharge' ? 'on' : ''} onClick={() => setTab('recharge')}>
              {t('wallet.tabRecharge')}
            </button>
            <button role="tab" aria-selected={tab === 'redeem'} className={tab === 'redeem' ? 'on' : ''} onClick={() => setTab('redeem')}>
              {t('wallet.tabRedeem')}
            </button>
            {!isCnMirror && !isPartnerManaged && (
              <button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>
                {t('wallet.tabOrders')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 text-sm tabular-nums">
            <span className="text-ink-3">{t('pay.currentBalance')}</span>
            <strong className="text-[16px] font-bold">{dollars(user.balance)}</strong>
          </div>
        </div>

        {tab === 'recharge' && (
          <RechargePane
            user={user}
            membership={membership}
            isCnMirror={isCnMirror}
            isPartnerManaged={isPartnerManaged}
            canOnlineRecharge={canOnlineRecharge}
            isZh={isZh}
            onSwitchToGlobal={onSwitchToGlobal}
            onOpenMembership={onOpenMembership}
            onPaid={onBalanceChanged}
            onViewOrders={() => setTab('orders')}
            onToast={onToast}
          />
        )}

        {tab === 'redeem' && (
          <RedeemView
            balance={user.balance}
            embedded
            hideTransfer={isCnMirror || isPartnerManaged}
            onRedeemed={() => void onBalanceChanged()}
            onToast={onToast}
          />
        )}

        {tab === 'orders' && (
          <OrdersPane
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
  canOnlineRecharge,
  isZh,
  onSwitchToGlobal,
  onOpenMembership,
  onPaid,
  onViewOrders,
  onToast,
}: {
  user: User;
  membership: UserMembershipInfo | null;
  isCnMirror: boolean;
  isPartnerManaged: boolean;
  canOnlineRecharge: boolean;
  isZh: boolean;
  onSwitchToGlobal?: () => void;
  onOpenMembership: () => void;
  onPaid: () => Promise<void> | void;
  onViewOrders: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [checkout, setCheckout] = useState<PaymentCheckoutInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [amountInput, setAmountInput] = useState(String(PREFERRED_DEFAULT_AMOUNT));
  const [selectedMethod, setSelectedMethod] = useState('alipay');
  const [submitting, setSubmitting] = useState(false);

  // Active pending order flow with generation & in-flight guards (prevents stale responses clobbering newer orders)
  const [pendingOrder, setPendingOrder] = useState<CreateOrderResult | null>(null);
  const [pendingStatus, setPendingStatus] = useState<string>('PENDING');
  const [orderDone, setOrderDone] = useState<{ amount: number; credited: number } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const orderGenRef = useRef(0);
  const verifyInFlightRef = useRef(false);
  const pulseKeyRef = useRef(0);
  const prevUpgradeTierRef = useRef('');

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
      sealChar: getEffectiveMemberIdentity(membership, isZh).sealChar,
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
      if (!pendingOrder || verifyInFlightRef.current) return;
      const myGen = orderGenRef.current;
      const targetOrder = pendingOrder;
      verifyInFlightRef.current = true;
      if (!silent) setVerifying(true);
      try {
        const order = targetOrder.out_trade_no
          ? await api.paymentOrderVerify(targetOrder.out_trade_no)
          : await api.paymentOrderGet(targetOrder.order_id);
        if (orderGenRef.current !== myGen) return;

        if (order.status === 'COMPLETED') {
          orderGenRef.current += 1;
          await onPaid();
          const finalPay = order.pay_amount > 0 ? order.pay_amount : targetOrder.pay_amount;
          const finalCredit =
            order.amount > 0 ? Math.round(order.amount * multiplier * 100) / 100 : Math.round(targetOrder.amount * multiplier * 100) / 100;
          setOrderDone({ amount: finalPay, credited: finalCredit });
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(t('pay.completedTitle'));
        } else if (order.status === 'PAID' || order.status === 'RECHARGING') {
          // Paid at Alipay but balance credit is still settling; keep polling until COMPLETED.
          setPendingStatus(order.status);
        } else if (order.status === 'CANCELLED' || order.status === 'EXPIRED' || order.status === 'FAILED') {
          orderGenRef.current += 1;
          setPendingOrder(null);
          setPendingStatus('PENDING');
          onToast(t(`orders.status.${order.status}` as Parameters<typeof t>[0]));
        }
      } catch (e) {
        if (orderGenRef.current === myGen && !silent) onToast(errorText(e, t('common.genericError')));
      } finally {
        verifyInFlightRef.current = false;
        if (orderGenRef.current === myGen && !silent) setVerifying(false);
      }
    },
    [pendingOrder, multiplier, onPaid, onToast, t],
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
    setSubmitting(true);
    setError('');
    try {
      const origin = await api.relayOrigin().catch(() => '');
      const result = await api.paymentCreateOrder({
        amount: parsedAmount,
        payment_type: selectedMethod,
        order_type: 'balance',
        return_url: origin ? `${origin.replace(/\/+$/, '')}/payment/result` : '',
        is_mobile: false,
      });
      orderGenRef.current += 1;
      verifyInFlightRef.current = false;
      setPendingOrder(result);
      setPendingStatus('PENDING');
      setOrderDone(null);
      if (result.pay_url) {
        await openUrl(result.pay_url).catch(() => {});
      }
    } catch (e) {
      setError(errorText(e, t('common.genericError')));
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelPending() {
    if (!pendingOrder || cancelling) return;
    const myGen = orderGenRef.current;
    const targetId = pendingOrder.order_id;
    setCancelling(true);
    try {
      await api.paymentOrderCancel(targetId);
      if (orderGenRef.current !== myGen) return;
      orderGenRef.current += 1;
      setPendingOrder(null);
      setPendingStatus('PENDING');
      onToast(t('orders.cancelled'));
    } catch (e) {
      if (orderGenRef.current === myGen) onToast(errorText(e, t('common.genericError')));
    } finally {
      setCancelling(false);
    }
  }

  if (isCnMirror) {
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

  if (isPartnerManaged) {
    return (
      <section className="card settings-section rise" style={{ '--i': 1 } as CSSProperties}>
        <p className="text-[13.5px] text-ink-2">{t('pay.partnerManagedNotice')}</p>
      </section>
    );
  }

  if (orderDone) {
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
          <button className="btn btn-quiet" onClick={onViewOrders}>
            {t('wallet.tabOrders')}
          </button>
        </div>
      </section>
    );
  }

  if (pendingOrder) {
    const remainSec = Math.max(0, Math.floor((Date.parse(pendingOrder.expires_at) - nowMs) / 1000));
    const mm = String(Math.floor(remainSec / 60)).padStart(2, '0');
    const ss = String(remainSec % 60).padStart(2, '0');
    const crediting = pendingStatus === 'PAID' || pendingStatus === 'RECHARGING';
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
            <button className="btn btn-primary" onClick={() => openUrl(pendingOrder.pay_url!).catch(() => {})}>
              <Icon name="externalLink" className="size-4" />
              {t('pay.reopenBrowser')}
            </button>
          )}
          <button className="btn btn-quiet" disabled={verifying} onClick={() => void verifyActiveOrder(false)}>
            {verifying ? t('common.wait') : t('pay.verifyNow')}
          </button>
          {!crediting && (
            <button className="btn text-ink-3 ml-auto" disabled={cancelling} onClick={() => void cancelPending()}>
              {cancelling ? t('common.wait') : t('pay.cancelOrder')}
            </button>
          )}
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

  return (
    <div className="pay-layout rise" style={{ '--i': 1 } as CSSProperties}>
      <div className="card settings-section">
        <div className="space-y-3">
          <h2 className="text-[14px] font-semibold text-ink-2">{t('pay.selectAmount')}</h2>
          <div className="pay-presets">
            {PRESET_AMOUNTS.map((amt) => {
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
          <span>{t('pay.summary')}</span>
          <span className="truncate font-medium text-ink-2">{user.username || user.email}</span>
        </div>

        {tierPreview && (
          <div
            key={tierPreview.pulseKey}
            className={`pay-tier-box ${tierPreview.willUpgrade ? 'is-upgrading' : ''}`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <MemberSeal tier={tierPreview.currentCode} label={tierPreview.sealChar} size="xs" variant="paper" />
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
            <dt className="text-ink-3">{t('pay.creditAmount')}</dt>
            <dd className="font-semibold text-ok">{parsedAmount > 0 ? dollars(creditedUsd) : '—'}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-ink-3">{t('pay.projectedBalance')}</dt>
            <dd>{parsedAmount > 0 ? dollars(projectedBalance) : '—'}</dd>
          </div>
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
          {submitting ? t('common.wait') : t('pay.submit', { amount: parsedAmount > 0 ? cny(totalPay) : '' })}
        </button>

        {checkout.refund_fee_rate && checkout.refund_fee_rate > 0 ? (
          <p className="text-[11.5px] leading-relaxed text-ink-3">{t('pay.refundPolicy', { rate: checkout.refund_fee_rate })}</p>
        ) : null}
      </aside>
    </div>
  );
}

function OrdersPane({
  onBalanceChanged,
  onToast,
}: {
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
  const [refundTarget, setRefundTarget] = useState<PaymentOrder | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refundBusy, setRefundBusy] = useState(false);
  const listGenRef = useRef(0);

  const load = useCallback(
    async (p: number) => {
      const g = ++listGenRef.current;
      setLoading(true);
      try {
        if (filter === 'refund') {
          // Relay accepts only a single status query; walk all pages (up to 1,000 orders)
          // so refund orders beyond the first page are never dropped.
          const collected: PaymentOrder[] = [];
          const seen = new Set<number>();
          for (let scanPage = 1; scanPage <= REFUND_SCAN_MAX_PAGES; scanPage++) {
            const res = await api.paymentOrdersList(scanPage, REFUND_SCAN_PAGE_SIZE);
            if (g !== listGenRef.current) return;
            for (const item of res.items ?? []) {
              if (!seen.has(item.id) && REFUND_FILTER_STATUSES.has(item.status)) {
                seen.add(item.id);
                collected.push(item);
              }
            }
            if (!res.items || res.items.length < REFUND_SCAN_PAGE_SIZE || scanPage * REFUND_SCAN_PAGE_SIZE >= res.total) {
              break;
            }
          }
          if (g !== listGenRef.current) return;
          setRefundAll(collected);
          const start = (p - 1) * ORDERS_PAGE_SIZE;
          setOrders(collected.slice(start, start + ORDERS_PAGE_SIZE));
          setTotal(collected.length);
          setPage(p);
          setError('');
        } else {
          setRefundAll(null);
          const statusParam = filter === 'completed' ? 'COMPLETED' : filter === 'pending' ? 'PENDING' : undefined;
          const res = await api.paymentOrdersList(p, ORDERS_PAGE_SIZE, statusParam);
          if (g !== listGenRef.current) return;
          setOrders(res.items ?? []);
          setTotal(res.total);
          setPage(p);
          setError('');
        }
      } catch (e) {
        if (g === listGenRef.current) setError(errorText(e, t('common.genericError')));
      } finally {
        if (g === listGenRef.current) setLoading(false);
      }
    },
    [filter, t],
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  function goPage(nextPage: number) {
    if (filter === 'refund' && refundAll) {
      const start = (nextPage - 1) * ORDERS_PAGE_SIZE;
      setOrders(refundAll.slice(start, start + ORDERS_PAGE_SIZE));
      setPage(nextPage);
      return;
    }
    void load(nextPage);
  }

  useEffect(() => {
    api
      .paymentRefundEligibleProviders()
      .then((r) => setEligibleProviders(new Set(r.provider_instance_ids ?? [])))
      .catch(() => {});
  }, []);

  async function cancelOrder(id: number) {
    try {
      await api.paymentOrderCancel(id);
      onToast(t('orders.cancelled'));
      void load(page);
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    }
  }

  async function verifyOrder(o: PaymentOrder) {
    try {
      const updated = o.out_trade_no ? await api.paymentOrderVerify(o.out_trade_no) : await api.paymentOrderGet(o.id);
      if (updated.status === 'COMPLETED') {
        await onBalanceChanged();
        onToast(t('pay.completedTitle'));
      } else if (updated.status === 'PAID' || updated.status === 'RECHARGING') {
        onToast(t('orders.status.RECHARGING'));
      }
      void load(page);
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    }
  }

  async function submitRefund() {
    if (!refundTarget || !refundReason.trim()) return;
    setRefundBusy(true);
    try {
      await api.paymentRefundRequest(refundTarget.id, refundReason.trim());
      onToast(t('orders.refundSubmitted'));
      setRefundTarget(null);
      setRefundReason('');
      void load(page);
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setRefundBusy(false);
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
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
              {t(`orders.filter${f[0].toUpperCase()}${f.slice(1)}` as Parameters<typeof t>[0])}
            </button>
          ))}
        </div>
        <button className="usage-refresh" disabled={loading} onClick={() => void load(page)} aria-label={t('usage.refresh')}>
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
            return (
              <li key={o.out_trade_no || o.id} className="redeem-row">
                <i aria-hidden>
                  <Icon name="receipt" className="size-3.5" />
                </i>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <b className="font-mono text-[12.5px]">{o.out_trade_no || '—'}</b>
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
                  {(o.status === 'PENDING' || o.status === 'PAID' || o.status === 'RECHARGING') && (
                    <>
                      <button className="btn btn-quiet h-7 px-2 text-xs" onClick={() => void verifyOrder(o)}>
                        {t('pay.verifyNow')}
                      </button>
                      {o.status === 'PENDING' && (
                        <button className="btn text-ink-3 h-7 px-2 text-xs" onClick={() => void cancelOrder(o.id)}>
                          {t('pay.cancelOrder')}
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
    </section>
  );
}
