import { beforeEach, describe, expect, it } from 'vitest';
import {
  LatestSeqGuard,
  OrderPageTracker,
  PROTECTED_MIRROR_ADMIN_EMAIL,
  PaymentOrderTracker,
  canResumePaymentOrder,
  canUseOnlineTopup,
  canViewPaymentOrders,
  classifyAlreadyPaidStatus,
  clearPaymentOrderTrackers,
  decideResumeLaunch,
  getPaymentOrderTracker,
  isBalanceOrderType,
  isCancelAlreadyPaid,
  isMirrorLocalExemptAccount,
  isPaymentOrderExpired,
  runScopedLatestRefresh,
  shouldRefreshOrdersAfterResumeError,
} from './paymentAccess';

describe('paymentAccess (Global & CN direct payment parity with Relay .206)', () => {
  const globalOpen = {
    payment_enabled: true,
    payment_balance_disabled: false,
    balance_synced_from_primary: false,
  };
  const cnDirectOpen = {
    payment_enabled: true,
    payment_balance_disabled: false,
    balance_synced_from_primary: true,
  };
  const cnProxyOff = {
    payment_enabled: false,
    payment_balance_disabled: true,
    balance_synced_from_primary: true,
  };

  it('allows retail users and synced admins on CN when direct payment proxy is enabled', () => {
    const retailUser = { role: 'user', email: 'alice@example.com', managed_by_partner: false };
    const syncedAdmin = { role: 'admin', email: 'ethan@cloudborne.cn', managed_by_partner: false };

    expect(canUseOnlineTopup(cnDirectOpen, retailUser)).toBe(true);
    expect(canViewPaymentOrders(cnDirectOpen, retailUser)).toBe(true);
    expect(canUseOnlineTopup(cnDirectOpen, syncedAdmin)).toBe(true);
    expect(canViewPaymentOrders(cnDirectOpen, syncedAdmin)).toBe(true);
  });

  it('blocks protected mirror admin and local operators on CN mirror, but allows them on Global', () => {
    const protectedAdmin = { role: 'admin', email: `  ${PROTECTED_MIRROR_ADMIN_EMAIL.toUpperCase()}  ` };
    const operator = { role: 'operator', email: 'ops@example.com' };

    expect(isMirrorLocalExemptAccount(protectedAdmin)).toBe(true);
    expect(isMirrorLocalExemptAccount(operator)).toBe(true);
    expect(isMirrorLocalExemptAccount({ role: 'admin', email: 'ethan@cloudborne.cn' })).toBe(false);

    expect(canUseOnlineTopup(cnDirectOpen, protectedAdmin)).toBe(false);
    expect(canViewPaymentOrders(cnDirectOpen, protectedAdmin)).toBe(false);
    expect(canUseOnlineTopup(cnDirectOpen, operator)).toBe(false);
    expect(canViewPaymentOrders(cnDirectOpen, operator)).toBe(false);

    // Non-mirror Global station does not apply mirror-local exemptions.
    expect(canUseOnlineTopup(globalOpen, operator)).toBe(true);
  });

  it('blocks CN direct payment when proxy is disabled (pre-.206 or rollback)', () => {
    const retailUser = { role: 'user', email: 'alice@example.com' };
    expect(canUseOnlineTopup(cnProxyOff, retailUser)).toBe(false);
    expect(canViewPaymentOrders(cnProxyOff, retailUser)).toBe(false);
    expect(canUseOnlineTopup(null, retailUser)).toBe(false);
    expect(canViewPaymentOrders(null, retailUser)).toBe(false);
  });

  it('keeps order history accessible when balance top-up is paused while payment subsystem is enabled', () => {
    const balancePaused = {
      payment_enabled: true,
      payment_balance_disabled: true,
      balance_synced_from_primary: false,
    };
    const retailUser = { role: 'user', email: 'alice@example.com' };
    expect(canViewPaymentOrders(balancePaused, retailUser)).toBe(true);
    expect(canUseOnlineTopup(balancePaused, retailUser)).toBe(false);
  });

  it('blocks partner-managed users on both stations', () => {
    const managed = { role: 'user', email: 'client@example.com', managed_by_partner: true };
    expect(canUseOnlineTopup(globalOpen, managed)).toBe(false);
    expect(canViewPaymentOrders(globalOpen, managed)).toBe(false);
    expect(canUseOnlineTopup(cnDirectOpen, managed)).toBe(false);
    expect(canViewPaymentOrders(cnDirectOpen, managed)).toBe(false);
  });
});

describe('payment order resume, launch & cancel helpers', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');

  it('allows resuming only non-expired PENDING balance or gift_card orders with can_resume=true when top-up is enabled', () => {
    const resumable = { status: 'PENDING', can_resume: true, expires_at: '2026-12-15T12:15:00Z', order_type: 'balance' };
    expect(canResumePaymentOrder(resumable, now, true)).toBe(true);
    expect(canResumePaymentOrder({ ...resumable, order_type: 'gift_card' }, now, true)).toBe(true);
    expect(canResumePaymentOrder({ ...resumable, order_type: '' }, now, true)).toBe(true);
    expect(canResumePaymentOrder({ ...resumable, order_type: 'subscription' }, now, true)).toBe(false);
    expect(canResumePaymentOrder(resumable, now, false)).toBe(false);
    expect(canResumePaymentOrder({ ...resumable, can_resume: false }, now, true)).toBe(false);
    expect(canResumePaymentOrder({ ...resumable, can_resume: undefined }, now, true)).toBe(false);
    expect(canResumePaymentOrder({ ...resumable, status: 'COMPLETED' }, now, true)).toBe(false);
    expect(canResumePaymentOrder({ ...resumable, expires_at: '2026-12-15T12:00:00Z' }, now, true)).toBe(false);
    expect(canResumePaymentOrder({ ...resumable, expires_at: '2026-12-15T11:59:59Z' }, now, true)).toBe(false);
  });

  it('decides resume launch outcomes for pay_url, QR-only, subscription, expired, and empty responses', () => {
    expect(isBalanceOrderType('balance')).toBe(true);
    expect(isBalanceOrderType('')).toBe(true);
    expect(isBalanceOrderType('subscription')).toBe(false);

    expect(
      decideResumeLaunch(
        { order_type: 'balance', expires_at: '2026-12-15T12:10:00Z', pay_url: 'https://openapi.alipay.com/gateway.do?x=1' },
        undefined,
        now,
      ),
    ).toEqual({ kind: 'open_url', url: 'https://openapi.alipay.com/gateway.do?x=1' });

    // QR-only orders are valid on Relay and must direct users to web console instead of suggesting cancellation.
    expect(
      decideResumeLaunch(
        { order_type: 'balance', expires_at: '2026-12-15T12:10:00Z', qr_code: 'weixin://wxpay/bizpayurl?pr=abc' },
        undefined,
        now,
      ),
    ).toEqual({ kind: 'web_only' });

    // Non-balance orders must not enter the desktop balance credit waiting flow.
    expect(
      decideResumeLaunch(
        { order_type: 'subscription', expires_at: '2026-12-15T12:10:00Z', pay_url: 'https://openapi.alipay.com/gateway.do?x=1' },
        undefined,
        now,
      ),
    ).toEqual({ kind: 'web_only' });

    expect(
      decideResumeLaunch(
        { order_type: 'balance', expires_at: '2026-12-15T11:59:00Z', pay_url: 'https://openapi.alipay.com/gateway.do?x=1' },
        undefined,
        now,
      ),
    ).toEqual({ kind: 'expired' });

    expect(
      decideResumeLaunch({ order_type: 'balance', expires_at: '2026-12-15T12:10:00Z' }, undefined, now),
    ).toEqual({ kind: 'unavailable' });
  });

  it('handles invalid or missing expiry strings conservatively', () => {
    expect(isPaymentOrderExpired('', now)).toBe(false);
    expect(isPaymentOrderExpired(undefined, now)).toBe(false);
    expect(isPaymentOrderExpired('not-a-date', now)).toBe(false);
    expect(isPaymentOrderExpired('2026-12-15T12:00:01Z', now)).toBe(false);
    expect(isPaymentOrderExpired('2026-12-15T12:00:00Z', now)).toBe(true);
  });

  it('classifies already_paid follow-up status without falsely declaring uncredited orders completed', () => {
    expect(isCancelAlreadyPaid({ message: 'already_paid' })).toBe(true);
    expect(isCancelAlreadyPaid({ message: 'cancelled' })).toBe(false);
    expect(isCancelAlreadyPaid(null)).toBe(false);

    expect(classifyAlreadyPaidStatus('COMPLETED')).toBe('completed');
    expect(classifyAlreadyPaidStatus('FAILED')).toBe('failed');
    expect(classifyAlreadyPaidStatus('PAID')).toBe('crediting');
    expect(classifyAlreadyPaidStatus('RECHARGING')).toBe('crediting');
    expect(classifyAlreadyPaidStatus('PENDING')).toBe('crediting');
    expect(classifyAlreadyPaidStatus(undefined)).toBe('crediting');

    expect(shouldRefreshOrdersAfterResumeError('ORDER_NOT_PENDING')).toBe(true);
    expect(shouldRefreshOrdersAfterResumeError('ORDER_EXPIRED')).toBe(true);
    expect(shouldRefreshOrdersAfterResumeError('ORDER_RESUME_UNAVAILABLE')).toBe(true);
    expect(shouldRefreshOrdersAfterResumeError('PAYMENT_PROXY_UNAVAILABLE')).toBe(false);
    expect(shouldRefreshOrdersAfterResumeError(null)).toBe(false);
  });
});

describe('PaymentOrderTracker, OrderPageTracker & LatestSeqGuard concurrency invariants', () => {
  beforeEach(() => {
    clearPaymentOrderTrackers();
  });

  it('retains in-flight cancel/settled locks across tab remounts and isolates by station+account scope', () => {
    const cnMount1 = getPaymentOrderTracker('cn:42');
    const globalScope = getPaymentOrderTracker('global:42');
    let notifications = 0;

    // Order A cancel starts before switching tabs (mount1 unmounts, mount2 mounts).
    expect(cnMount1.beginCancel(101)).toBe(true);
    expect(cnMount1.beginCancel(102)).toBe(true);
    expect(cnMount1.isCancelling(101)).toBe(true);
    expect(cnMount1.isCancelling(102)).toBe(true);

    // Remounted pane resolves the exact same tracker and still blocks resume on both A and B.
    const cnMount2 = getPaymentOrderTracker('cn:42');
    const unsub = cnMount2.subscribe(() => {
      notifications += 1;
    });
    expect(cnMount2.canStartResume(101)).toBe(false);
    expect(cnMount2.beginResume(101)).toBeNull();
    expect(cnMount2.canStartResume(102)).toBe(false);

    // Different station with overlapping numeric ID stays isolated.
    expect(globalScope.canStartResume(101)).toBe(true);

    // Cancel settles and marks settled; notifications wake remounted UI so dead Pay Now hides immediately.
    cnMount1.markSettled(101);
    cnMount1.endCancel(101);
    expect(cnMount2.isSettled(101)).toBe(true);
    expect(cnMount2.canStartResume(101)).toBe(false);
    expect(cnMount2.beginCancel(101)).toBe(false);
    expect(notifications).toBeGreaterThanOrEqual(2);
    unsub();
  });

  it('blocks OrdersPane resume/cancel while RechargePane holds shared verify lock on the same order', () => {
    const tracker = getPaymentOrderTracker('cn:42');
    expect(tracker.beginVerify(301)).toBe(true);
    expect(tracker.canStartResume(301)).toBe(false);
    expect(tracker.beginResume(301)).toBeNull();
    expect(tracker.beginCancel(301)).toBe(false);

    tracker.endVerify(301);
    expect(tracker.canStartResume(301)).toBe(true);
  });

  it('prevents an old account callback from invalidating the new account refresh sequence', async () => {
    const guard = new LatestSeqGuard();
    let currentGen = 1;
    let currentScope: string | null = 'global:1';
    const committed: string[] = [];

    // Switch to account B (gen 2, scope global:2) and start B's balance refresh.
    currentGen = 2;
    currentScope = 'global:2';
    guard.invalidate();

    let resolveB!: (v: string) => void;
    const refreshB = runScopedLatestRefresh({
      capturedGen: 2,
      capturedScope: 'global:2',
      getCurrentGen: () => currentGen,
      getCurrentScope: () => currentScope,
      guard,
      fetcher: () => new Promise<string>((r) => { resolveB = r; }),
      onCommit: (v) => committed.push(v),
    });

    // Late callback from account A fires while B's refresh is in flight: must be dropped before touching guard.
    const ranA = await runScopedLatestRefresh({
      capturedGen: 1,
      capturedScope: 'global:1',
      getCurrentGen: () => currentGen,
      getCurrentScope: () => currentScope,
      guard,
      fetcher: async () => 'stale-A',
      onCommit: (v) => committed.push(v),
    });
    expect(ranA).toBe(false);

    // Account B's refresh resolves and commits cleanly.
    resolveB('fresh-B');
    expect(await refreshB).toBe(true);
    expect(committed).toEqual(['fresh-B']);
  });

  it('invalidates an in-flight resume if the same order is verified/settled before launch', () => {
    const tracker = new PaymentOrderTracker();
    const epoch = tracker.beginResume(201);
    expect(epoch).not.toBeNull();
    expect(tracker.isResumeValid(201, epoch!)).toBe(true);
    // Mutual exclusion blocks concurrent verify/cancel on the same order while resuming.
    expect(tracker.beginVerify(201)).toBe(false);
    expect(tracker.beginCancel(201)).toBe(false);

    // A background list refresh discovers order 201 is COMPLETED -> marks settled -> invalidates resume epoch.
    tracker.markSettled(201);
    expect(tracker.isResumeValid(201, epoch!)).toBe(false);
    tracker.endResume(201);
    expect(tracker.isAnyResuming()).toBe(false);
  });

  it('preserves requested pagination page during concurrent action reloads and rolls back on fetch failure', () => {
    const pager = new OrderPageTracker();
    expect(pager.targetPage).toBe(1);

    // User clicks next page to 2; while page 2 is loading, a concurrent verify completes and reloads.
    pager.requestPage(2);
    expect(pager.currentPage).toBe(1);
    expect(pager.targetPage).toBe(2);

    // If page 2 fails to load, rollback restores targetPage to displayed page 1.
    expect(pager.rollbackFailed()).toBe(1);
    expect(pager.targetPage).toBe(1);

    // Successful load commits both displayed and target page.
    pager.requestPage(3);
    pager.commitLoaded(3);
    expect(pager.currentPage).toBe(3);
    expect(pager.targetPage).toBe(3);

    // Switching filter resets cleanly to page 1.
    expect(pager.resetForFilter()).toBe(1);
    expect(pager.currentPage).toBe(1);
  });

  it('rejects out-of-order stale balance refresh responses via LatestSeqGuard', () => {
    const guard = new LatestSeqGuard();
    const slowPreCredit = guard.next();
    const fastPostCredit = guard.next();

    // Newer post-credit response resolves first and commits.
    expect(guard.isLatest(fastPostCredit)).toBe(true);
    // Older pre-credit response resolves later and must be dropped.
    expect(guard.isLatest(slowPreCredit)).toBe(false);

    // Account or station switch invalidates all in-flight refreshes.
    guard.invalidate();
    expect(guard.isLatest(fastPostCredit)).toBe(false);
  });
});
