import type { CreateOrderResult, PaymentOrder, PublicSettings } from './api';

export const PROTECTED_MIRROR_ADMIN_EMAIL = 'admin@cn.cloudborne.cn';

export interface PaymentAccessUser {
  role?: string | null;
  email?: string | null;
  managed_by_partner?: boolean | null;
}

export type PaymentPublicSettings = Pick<
  PublicSettings,
  'payment_enabled' | 'payment_balance_disabled' | 'balance_synced_from_primary'
>;

/**
 * Station-local exempt accounts on balance-mirrored domestic stations (CN):
 * protected mirror admin and station operators do not share the SG primary
 * retail balance and are rejected by CN direct payment proxy with 403
 * `PAYMENT_ACCOUNT_INELIGIBLE`.
 */
export function isMirrorLocalExemptAccount(user: PaymentAccessUser | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'operator') return true;
  return (user.email || '').trim().toLowerCase() === PROTECTED_MIRROR_ADMIN_EMAIL;
}

/**
 * Mirrors Relay `canViewPaymentOrders`: allows viewing online top-up order
 * history when the station has payments enabled (including CN direct payment
 * proxy since Relay .206), while blocking partner-managed accounts and CN
 * station-local exempt accounts. Remains true when balance top-up is
 * temporarily disabled so existing orders and refund actions stay reachable.
 */
export function canViewPaymentOrders(
  publicSettings: PaymentPublicSettings | null | undefined,
  user: PaymentAccessUser | null | undefined,
): boolean {
  if (!publicSettings?.payment_enabled) return false;
  if (user?.managed_by_partner) return false;
  if (publicSettings.balance_synced_from_primary && isMirrorLocalExemptAccount(user)) return false;
  return true;
}

/**
 * Mirrors Relay `canUseOnlineTopup`: allows creating or resuming online balance
 * top-up orders on the active station (Global or CN direct payment proxy).
 */
export function canUseOnlineTopup(
  publicSettings: PaymentPublicSettings | null | undefined,
  user: PaymentAccessUser | null | undefined,
): boolean {
  if (publicSettings?.payment_balance_disabled) return false;
  return canViewPaymentOrders(publicSettings, user);
}

export function isPaymentOrderExpired(expiresAt: string | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const expiresMs = Date.parse(expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

export function isBalanceOrderType(orderType: string | null | undefined): boolean {
  return !orderType || orderType === 'balance';
}

export function isDesktopCheckoutOrderType(orderType: string | null | undefined): boolean {
  return !orderType || orderType === 'balance' || orderType === 'gift_card';
}

export function canResumePaymentOrder(
  order: Pick<PaymentOrder, 'status' | 'can_resume' | 'expires_at' | 'order_type'>,
  nowMs = Date.now(),
  canOnlineRecharge = true,
): boolean {
  if (!canOnlineRecharge) return false;
  if (!isDesktopCheckoutOrderType(order.order_type)) return false;
  if (order.status !== 'PENDING') return false;
  if (order.can_resume !== true) return false;
  if (isPaymentOrderExpired(order.expires_at, nowMs)) return false;
  return true;
}

export type ResumeLaunchOutcome =
  | { kind: 'open_url'; url: string }
  | { kind: 'expired' }
  | { kind: 'web_only' }
  | { kind: 'unavailable' };

/**
 * Validates a `POST /api/v1/payment/orders/:id/resume` response before opening
 * the external browser or handing the order off to the balance waiting pane.
 */
export function decideResumeLaunch(
  result: Pick<CreateOrderResult, 'order_type' | 'expires_at' | 'pay_url' | 'qr_code'>,
  fallbackExpiresAt?: string,
  nowMs = Date.now(),
): ResumeLaunchOutcome {
  if (isPaymentOrderExpired(result.expires_at || fallbackExpiresAt, nowMs)) {
    return { kind: 'expired' };
  }
  if (!isDesktopCheckoutOrderType(result.order_type)) {
    return { kind: 'web_only' };
  }
  const url = (result.pay_url || '').trim();
  if (url) {
    return { kind: 'open_url', url };
  }
  if ((result.qr_code || '').trim()) {
    return { kind: 'web_only' };
  }
  return { kind: 'unavailable' };
}

export function isCancelAlreadyPaid(result: { message?: string } | null | undefined): boolean {
  return result?.message === 'already_paid';
}

export type PaidOrderOutcome = 'completed' | 'failed' | 'crediting';

/**
 * Relay's cancel endpoint can return `already_paid` even when fulfillment is
 * still in progress (`PAID`/`RECHARGING`) or failed (`FAILED`). Only report
 * credited completion when a follow-up status check confirms `COMPLETED`.
 */
export function classifyAlreadyPaidStatus(status: string | null | undefined): PaidOrderOutcome {
  if (status === 'COMPLETED') return 'completed';
  if (status === 'FAILED') return 'failed';
  return 'crediting';
}

export function shouldRefreshOrdersAfterResumeError(code: string | null): boolean {
  return code === 'ORDER_NOT_PENDING' || code === 'ORDER_EXPIRED' || code === 'ORDER_RESUME_UNAVAILABLE';
}

/**
 * Monotonic sequence guard ensuring out-of-order async refreshes (e.g. two
 * concurrent `/auth/me` balance fetches) can never commit stale data over a
 * newer response.
 */
export class LatestSeqGuard {
  private seq = 0;

  next(): number {
    this.seq += 1;
    return this.seq;
  }

  isLatest(token: number): boolean {
    return token === this.seq;
  }

  invalidate(): void {
    this.seq += 1;
  }
}

/**
 * Per-(station, account) in-flight order lock and settled-order tracker.
 * Survives tab switches (`RechargePane` <-> `RedeemView` <-> `OrdersPane`) and
 * top-level view switches so an in-flight cancel or verify cannot be bypassed
 * by unmounting and remounting a pane.
 */
export class PaymentOrderTracker {
  private cancelling = new Set<number>();
  private verifying = new Set<number>();
  private settled = new Set<number>();
  private resumingId: number | null = null;
  private resumeEpoch = 0;
  private listeners = new Set<() => void>();

  private notify() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isCancelling(id: number): boolean {
    return this.cancelling.has(id);
  }

  isVerifying(id: number): boolean {
    return this.verifying.has(id);
  }

  isResuming(id: number): boolean {
    return this.resumingId === id;
  }

  isAnyResuming(): boolean {
    return this.resumingId !== null;
  }

  isSettled(id: number): boolean {
    return this.settled.has(id);
  }

  isBusy(id: number): boolean {
    return this.cancelling.has(id) || this.verifying.has(id) || this.resumingId === id;
  }

  canStartResume(id: number): boolean {
    return this.resumingId === null && !this.cancelling.has(id) && !this.verifying.has(id) && !this.settled.has(id);
  }

  beginResume(id: number): number | null {
    if (!this.canStartResume(id)) return null;
    this.resumingId = id;
    this.resumeEpoch += 1;
    this.notify();
    return this.resumeEpoch;
  }

  isResumeValid(id: number, epoch: number): boolean {
    return (
      this.resumeEpoch === epoch &&
      !this.cancelling.has(id) &&
      !this.verifying.has(id) &&
      !this.settled.has(id)
    );
  }

  endResume(id: number): void {
    if (this.resumingId === id) {
      this.resumingId = null;
      this.notify();
    }
  }

  beginCancel(id: number): boolean {
    if (this.isBusy(id) || this.settled.has(id)) return false;
    this.cancelling.add(id);
    if (this.resumingId === id) {
      this.resumeEpoch += 1;
    }
    this.notify();
    return true;
  }

  endCancel(id: number): void {
    if (this.cancelling.delete(id)) {
      this.notify();
    }
  }

  beginVerify(id: number): boolean {
    if (this.isBusy(id)) return false;
    this.verifying.add(id);
    this.notify();
    return true;
  }

  endVerify(id: number): void {
    if (this.verifying.delete(id)) {
      this.notify();
    }
  }

  markSettled(id: number): void {
    const hadSettled = this.settled.has(id);
    this.settled.add(id);
    let changed = !hadSettled;
    if (this.resumingId === id) {
      this.resumeEpoch += 1;
      changed = true;
    }
    if (changed) this.notify();
  }
}

const trackersByScope = new Map<string, PaymentOrderTracker>();

export function getPaymentOrderTracker(scopeKey: string): PaymentOrderTracker {
  let tracker = trackersByScope.get(scopeKey);
  if (!tracker) {
    tracker = new PaymentOrderTracker();
    trackersByScope.set(scopeKey, tracker);
  }
  return tracker;
}

export function clearPaymentOrderTrackers(): void {
  trackersByScope.clear();
}

/**
 * Runs a latest-wins async refresh only if the caller's `(gen, scope)` is still
 * active, so a late callback from a previous account or station cannot bump the
 * sequence guard and invalidate the new account's in-flight refresh.
 */
export async function runScopedLatestRefresh<T>(opts: {
  capturedGen: number;
  capturedScope: string | null;
  getCurrentGen: () => number;
  getCurrentScope: () => string | null;
  guard: LatestSeqGuard;
  fetcher: () => Promise<T>;
  onCommit: (value: T) => void;
}): Promise<boolean> {
  if (
    opts.capturedScope === null ||
    opts.getCurrentGen() !== opts.capturedGen ||
    opts.getCurrentScope() !== opts.capturedScope
  ) {
    return false;
  }
  const seq = opts.guard.next();
  const value = await opts.fetcher();
  if (
    opts.getCurrentGen() !== opts.capturedGen ||
    opts.getCurrentScope() !== opts.capturedScope ||
    !opts.guard.isLatest(seq)
  ) {
    return false;
  }
  opts.onCommit(value);
  return true;
}

/**
 * Separates the target page of an in-flight list fetch from the last rendered
 * page so concurrent action reloads stay on the user's requested page and
 * roll back cleanly only if that page fetch fails.
 */
export class OrderPageTracker {
  private requested = 1;
  private displayed = 1;

  get targetPage(): number {
    return this.requested;
  }

  get currentPage(): number {
    return this.displayed;
  }

  resetForFilter(): number {
    this.requested = 1;
    this.displayed = 1;
    return 1;
  }

  requestPage(nextPage: number): number {
    this.requested = nextPage;
    return nextPage;
  }

  commitLoaded(loadedPage: number): void {
    this.displayed = loadedPage;
    this.requested = loadedPage;
  }

  rollbackFailed(): number {
    this.requested = this.displayed;
    return this.displayed;
  }
}
