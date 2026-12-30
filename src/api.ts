import type { Announcement } from './announcements';
import { invoke } from '@tauri-apps/api/core';

export type ToolId = 'codex' | 'claude' | 'antigravity' | 'zcode' | 'grok' | 'pi' | 'dsh';
export type ConnectScope = 'all' | 'cli' | 'desktop';

export type StationId = 'global' | 'cn' | 'custom';

export interface StationInfo {
  id: StationId;
  origin: string;
  can_switch: boolean;
}

export interface StationSwitchResult {
  station: StationInfo;
  user: User | null;
  accounts: SavedAccount[];
}

export interface NotifyEmailEntry {
  email: string;
  verified?: boolean;
  disabled?: boolean;
}

export interface User {
  id: number;
  email: string;
  username: string;
  balance: number;
  status: string;
  /** `admin` or `user`; empty on relays that do not send it. */
  role?: string;
  frozen_balance?: number;
  concurrency?: number;
  total_recharged?: number;
  rpm_limit?: number;
  is_partner?: boolean;
  partner_status?: string;
  funding_mode?: string;
  managed_by_partner?: boolean;
  partner_display_name?: string;
  balance_notify_enabled?: boolean;
  balance_notify_threshold?: number | null;
  balance_notify_extra_emails?: NotifyEmailEntry[];
}

export const isAdmin = (u: User | null | undefined) => u?.role === 'admin';

/** The name to show for an account: its username, or the part of the email before the @. */
export function displayName(u: { username?: string; email: string }): string {
  return u.username?.trim() || u.email.split('@')[0] || u.email;
}

export type GiftCardTheme = 'cloud' | 'celadon' | 'cinnabar' | 'dawn' | 'obsidian' | 'pearl';
export type GiftCardSource = 'admin' | 'purchase' | 'lottery';

export interface GiftCard {
  id: number;
  code: string;
  share_token?: string | null;
  type: string;
  value: number;
  status: 'unused' | 'used' | 'expired' | 'disabled' | string;
  theme: GiftCardTheme;
  greeting?: string;
  sender_name?: string;
  source: GiftCardSource;
  owner_user_id?: number | null;
  purchase_order_id?: number | null;
  claimed_by_label?: string;
  used_at?: string | null;
  expires_at?: string | null;
  created_at: string;
}

export interface GiftCardMineResponse {
  owned: GiftCard[];
  received: GiftCard[];
}

export interface GiftCardClaimResponse {
  card: GiftCard;
  new_balance?: number;
  new_concurrency?: number;
}

export type Rarity = 'common' | 'rare' | 'epic' | 'legendary';
export type PrizeKind =
  | 'balance_fixed'
  | 'cashback'
  | 'balance_percent'
  | 'discount'
  | 'credit'
  | 'token_pack'
  | 'gift_card'
  | 'concurrency'
  | 'pity_boost'
  | 'extra_draw'
  | 'none';

/** A prize as configured by the admin. Percent kinds store fractions (0.05 = 5%). */
export interface Prize {
  id: string;
  name: string;
  rarity: Rarity;
  kind: Exclude<PrizeKind, 'none'>;
  weight: number;
  min?: number;
  max?: number;
  cap?: number;
  rate?: number;
  hours?: number;
  /** credit: $ granted; token_pack: booked value; gift_card: $ face value. */
  amount?: number;
  /** token_pack: the group the pack pays for. */
  group_id?: number;
  /** token_pack: million tokens, in 0.1 steps. */
  tokens?: number;
  /** gift_card: Song-Dynasty craft face theme (defaults to 'pearl'). */
  gift_theme?: GiftCardTheme;
  /** gift_card: validity in days (0 = never expires; defaults to 30). */
  validity_days?: number;
}

export interface LotterySettings {
  enabled: boolean;
  /** RFC3339; null = no bound. */
  starts_at: string | null;
  ends_at: string | null;
  /** Spending (满额) chests on/off. */
  earn_enabled: boolean;
  /** Every this much spend in a day earns 1 chest. */
  earn_spend: number;
  /** Earned chests per user per day; 0 = unlimited. */
  earn_daily_cap: number;
  /** Earned chests site-wide per day; 0 = unlimited. */
  earn_quota: number;
  /** Earn-pool payout per day; 0 = unlimited. */
  daily_budget: number;
  buy_enabled: boolean;
  buy_price: number;
  /** 1..100 per user per day. */
  buy_daily_cap: number;
  /** Chests sold site-wide per day; 0 = unlimited. */
  buy_quota: number;
  /** Admin-funded seed for the buy pool. */
  pool_reserve: number;
  /** Most unopened chests one user may hold, 1..1000. */
  hold_cap: number;
  /** Low-spend chest: expires at 24:00 on its day. */
  daily_enabled: boolean;
  daily_threshold: number;
  /** 1..10 per user per day. */
  daily_per_user: number;
  /** Site-wide per day; 0 = unlimited. */
  daily_quota: number;
  /** After pity_epic − 1 draws without epic or legendary, the next one is; 0 = off, else 2..1000. Older relays leave it out. */
  pity_epic?: number;
  /** In one open, every batch_rare chests hold at least one rare or better; 0 = off, else 2..10. */
  batch_rare?: number;
  /** The day's first earn-pool draw multiplies epic and legendary weights by this; 1 = off, 1..10. */
  first_open_boost?: number;
  prizes: Prize[];
}

export type ChestSource = 'earn' | 'buy' | 'bonus' | 'daily' | 'redeem';

export interface Draw {
  id: number;
  prize_id: string;
  name: string;
  rarity: Rarity;
  kind: PrizeKind;
  /** Balance granted at draw time (0 for perks). */
  amount: number;
  /** What the draw charged against the daily budget. */
  value: number;
  detail: Record<string, number | string | undefined>;
  created_at: string;
  /** Older relays leave these out. */
  source?: ChestSource;
  pool?: 'earn' | 'buy';
  /** Admin lists only. */
  user_id?: number;
  email?: string;
  username?: string;
}

export interface Perk {
  id: number;
  kind: 'discount' | 'credit';
  rate?: number;
  cap?: number;
  refunded?: number;
  amount?: number;
  used?: number;
  left?: number;
  expires_at: string;
}

export interface LotteryStatus {
  enabled: boolean;
  /** Enabled and inside the activity window: chests can be earned and bought. */
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  now: string;
  /** Unopened, unexpired chests held. */
  chests: number;
  /** Most a user may hold; older relays leave it out. */
  hold_cap?: number;
  /** chests ≥ hold_cap: nothing more is earned until some are opened. */
  full?: boolean;
  /** `quota` is site-wide per day (0 = unlimited); `left_today` is null when unlimited. */
  earn: {
    /** earn_enabled && active. Older relays leave it out (always on). */
    enabled?: boolean;
    spend_per_chest: number;
    daily_cap: number;
    today_spend: number;
    earned_today: number;
    quota?: number;
    left_today?: number | null;
  };
  /**
   * `enabled` is buy_enabled && active. `left_today` is what this user can
   * still buy: min(own allowance, sold_left). `sold_left` is null when the
   * site-wide quota is unlimited.
   */
  buy: {
    enabled: boolean;
    price: number;
    daily_cap: number;
    bought_today: number;
    left_today: number;
    quota?: number;
    sold_today?: number;
    sold_left?: number | null;
  };
  /** Low-spend chest. Older relays leave it out. */
  daily?: DailyChest;
  /** Guarantees and boosts. Older relays leave it out. */
  bonus?: LotteryBonus;
  prizes: { id: string; name: string; rarity: Rarity; kind: PrizeKind }[];
  today: Draw[];
  perks: Perk[];
}

export interface LotteryBonus {
  /** 0 = off. */
  pity_epic: number;
  /** Draws until a guaranteed epic or legendary, counting the next one; ≥ 1. */
  pity_left: number;
  /** 0 = off. */
  batch_rare: number;
  /** 1 = off. */
  first_open_boost: number;
  /** The boost is still there for today's first earn-pool chest (spend, daily, redeem, or earn-pool bonus). */
  first_open_ready: boolean;
  /** Unopened, unexpired earn-pool chests currently held. Older relays leave it out. */
  earn_chests?: number;
  /** 1-based open-queue position of the first held earn-pool chest (0 = none). Older relays leave it out. */
  first_earn_pos?: number;
  /** True iff opening 1 pack right now triggers first_open_boost. Older relays leave it out. */
  next_open_boosted?: boolean;
}

export interface DailyChest {
  /** daily_enabled && active. */
  enabled: boolean;
  threshold: number;
  per_user: number;
  /** Site-wide; 0 = unlimited. */
  quota: number;
  given_today: number;
  /** null when the quota is unlimited. */
  left_today: number | null;
  mine_today: number;
  /** My unopened ones that have not expired. */
  unopened: number;
  /** End of today, RFC3339. */
  expires_at: string;
}

export interface LotterySummary {
  date: string;
  draws: number;
  participants: number;
  value: number;
  /** Earn pool. */
  budget: number;
  budget_left: number;
  earned_chests?: number;
  bought_chests?: number;
  buy_revenue?: number;
  value_earn?: number;
  value_buy?: number;
  daily_chests?: number;
  /** Granted that day, never opened, expired. */
  daily_expired?: number;
  /** Owed that day but not granted because the user was full. */
  forfeited_chests?: number;
  /** Buy pool, all time; balance = reserve + revenue − payout. */
  pool?: { reserve: number; revenue: number; payout: number; balance: number };
  by_rarity: Partial<Record<Rarity, number>>;
  big_wins: Draw[];
}

export interface AdminUser {
  id: number;
  email: string;
  username: string;
  role: string;
  balance: number;
  status: string;
  created_at?: string;
  last_active_at?: string | null;
  concurrency?: number;
  current_concurrency?: number;
  waiting_count?: number;
  load_rate?: number;
  /** Added by the client from the batch usage endpoint. */
  today_cost?: number;
  /** Last 30 days. */
  month_cost?: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface AdminOverview {
  stats: {
    today_actual_cost: number;
    today_requests: number;
    today_tokens: number;
    active_users: number;
    total_users: number;
  };
  trend: TrendPoint[];
  models: ModelUsage[];
}

export type LoginOutcome =
  | { kind: 'done'; user: User }
  | { kind: 'two_factor'; temp_token: string; email_masked: string };

export interface AuthCapabilities {
  passkey_enabled: boolean;
  origin: string;
  reachable: boolean;
  region_blocked?: boolean;
  station?: StationInfo;
}

export interface PublicSettings {
  reachable: boolean;
  region_blocked: boolean;
  origin: string;
  station: StationInfo;
  passkey_enabled: boolean;
  totp_enabled: boolean;
  registration_enabled: boolean;
  promo_code_enabled: boolean;
  payment_enabled: boolean;
  payment_balance_disabled: boolean;
  primary_site_url: string;
  balance_synced_from_primary: boolean;
  password_managed_by_primary: boolean;
  channel_monitor_enabled: boolean;
  channel_monitor_mode: 'v1' | 'v2' | string;
  channel_monitor_default_interval_seconds: number;
  model_plaza_enabled: boolean;
  model_plaza_require_auth: boolean;
  balance_low_notify_enabled: boolean;
  balance_low_notify_threshold: number;
  allow_user_view_error_requests: boolean;
  hide_ccs_import_button: boolean;
  contact_info: string;
  doc_url: string;
  icp_number: string;
  icp_url: string;
  public_security_beian_number: string;
  public_security_beian_url: string;
}

export interface SavedAccount {
  user_id: number;
  email: string;
  username: string;
  active: boolean;
  /** False once signed out or the relay turned its token down; the account stays listed. */
  signed_in: boolean;
  /** A password is remembered, so a signed-out account still signs in with one click. */
  has_password: boolean;
}

export type SwitchOutcome =
  | { kind: 'done'; user: User }
  /** Signed in with the remembered password; a 2FA code is needed next. */
  | { kind: 'two_factor'; email_masked: string }
  | { kind: 'signed_out'; email: string };

/** A time-limited token allowance in one group. Requests there use it before the balance. */
export interface TokenPack {
  id: number;
  group_id: number;
  group_name: string;
  tokens_total: number;
  tokens_used: number;
  created_at: string;
  expires_at: string;
  status: 'active' | 'used_up' | 'expired';
}

/** A redeemed code or another balance change, as the relay lists them. */
export interface RedeemItem {
  id: number;
  code: string;
  /** balance, concurrency, subscription, admin_balance, admin_concurrency, affiliate_balance, lottery, ... */
  type: string;
  value: number;
  status: string;
  used_at: string | null;
  created_at: string;
  notes?: string;
  validity_days?: number;
  group?: { id: number; name: string } | null;
}

export interface ToolStatus {
  id: ToolId;
  name: string;
  installed: boolean;
  location: string | null;
  connected: boolean;
  error: string | null;
  supports_cli?: boolean;
  supports_desktop?: boolean;
  cli_installed?: boolean;
  desktop_installed?: boolean;
  cli_location?: string | null;
  desktop_location?: string | null;
  cli_connected?: boolean;
  desktop_connected?: boolean;
  env_warning?: string | null;
}

export interface ConnectResult {
  backups: string[];
  models: number;
  verified?: boolean;
  connected_surfaces?: string[];
  restart_hint?: string | null;
  warning?: string | null;
}

export interface DisconnectResult {
  backups: string[];
  key_deleted: boolean;
}

export interface Group {
  id: number;
  name: string;
  description?: string;
  platform: string;
  status: string;
  rate_multiplier: number;
  is_exclusive?: boolean;
  min_membership_tier?: '' | 'L1' | 'L2' | 'L3' | string;
  subscription_type?: string;
  model_allowlist?: { mode?: string; models?: string[] } | string[] | null;
  peak_rate_enabled?: boolean;
  peak_start?: string;
  peak_end?: string;
  peak_rate_multiplier?: number;
  image_rate_independent?: boolean;
  image_rate_multiplier?: number;
  video_rate_independent?: boolean;
  video_rate_multiplier?: number;
}

/** A group as the admin group list returns it; only what the lottery editor reads. */
export interface AdminGroup {
  id: number;
  name: string;
  platform: string;
  status: string;
  subscription_type?: string;
}

export interface PlatformRate {
  platform: string;
  rate: number;
}

export interface Rates {
  /** From the relay admin's exchange rate setting. */
  cny_per_usd: number;
  rates: PlatformRate[];
}

/** Input, output and the two cache counts, as the relay reports them. */
export interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
}

export interface UsageStats {
  total_requests: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_creation_tokens: number;
  total_cache_read_tokens: number;
  total_tokens: number;
  /** What the account was charged. */
  total_actual_cost: number;
  average_duration_ms: number;
}

export interface TrendPoint extends TokenCounts {
  /** `YYYY-MM-DD`, or `YYYY-MM-DD HH:00` for hourly points. */
  date: string;
  requests: number;
  total_tokens: number;
  actual_cost: number;
}

export interface ModelUsage extends TokenCounts {
  model: string;
  requests: number;
  total_tokens: number;
  actual_cost: number;
}

export interface UsageSnapshot {
  granularity: 'hour' | 'day';
  trend: TrendPoint[];
  models: ModelUsage[];
}

export interface UsageRecord {
  id: number;
  user_id?: number;
  api_key_id?: number;
  request_id?: string;
  model: string;
  request_type?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
  actual_cost?: number;
  total_cost?: number;
  duration_ms?: number | null;
  first_token_ms?: number | null;
  stream?: boolean;
  billing_mode?: string | null;
  created_at: string;
  api_key?: { id?: number; name?: string } | null;
  group?: { id?: number; name?: string } | null;
  upstream_model?: string | null;
  upstream_response_model?: string | null;
  status?: string | null;
  error?: string | null;
}

export interface AdminUsageRecord extends UsageRecord {
  user?: { id?: number; email?: string; username?: string } | null;
  account?: { id?: number; name?: string; provider?: string } | null;
  channel_id?: number | null;
  model_mapping_chain?: string | null;
  upstream_request_id?: string | null;
  ip_address?: string | null;
}

export interface UserConcurrencyInfo {
  user_id: number;
  user_email?: string;
  username?: string;
  current_in_use: number;
  max_capacity: number;
  load_percentage: number;
  waiting_in_queue: number;
}

export interface AdminUserConcurrency {
  enabled: boolean;
  user: Record<string, UserConcurrencyInfo>;
  timestamp?: string;
}

/** One group's share of a user's requests in flight, summed over the user's API keys in it. */
export interface GroupConcurrency {
  /** 0 for keys without a group. */
  group_id: number;
  group_name: string;
  in_use: number;
  keys: number;
}

export interface UserGroupConcurrency {
  user_id: number;
  in_use: number;
  /** 0 or less is unlimited. */
  max: number;
  waiting: number;
  /** Busiest first. */
  groups: GroupConcurrency[];
  /** In flight but not on any current key (e.g. a key deleted mid-request). */
  unlinked: number;
}

export interface TransferResult {
  /** What the recipient got. */
  amount: number;
  /** 5% of `amount`, paid by the sender on top. Missing from relays before the fee. */
  fee?: number;
  /** `amount + fee`. */
  debited?: number;
  /** The sender's balance after the transfer. */
  balance: number;
  /** Username, or a masked email. */
  recipient: string;
}

export interface Invite {
  id: number;
  code: string;
  url: string;
  /** `unused` (open), `used`, or `expired` (also revoked). */
  status: string;
  created_at: string;
  expires_at: string | null;
  used_at?: string | null;
  /** Masked name of the account it opened. */
  used_by?: string;
}

export interface Invites {
  /** Only accounts the admin allowed can create links. */
  allowed: boolean;
  limit: number;
  open: number;
  ttl_days: number;
  items: Invite[];
}

export interface UsageKey {
  id: number;
  name: string;
  /** Set when this client created the key for one of its tools. */
  tool: ToolId | null;
  /** Universal all-model Omni Key (L2: 1 desktop-bound, L3+: up to 3 multi-agent). */
  is_omni?: boolean;
}

export type UsageQuery = Record<string, string | number>;

function usage<T>(kind: 'stats' | 'snapshot' | 'records', q: UsageQuery) {
  return invoke<T>('usage', { kind, query: Object.entries(q).map(([k, v]) => [k, String(v)]) });
}

export interface ApiKey {
  id: number;
  key: string;
  name: string;
  group_id: number | null;
  group?: Group | null;
  status: 'active' | 'inactive' | 'quota_exhausted' | 'expired' | string;
  ip_whitelist: string[] | null;
  ip_blacklist: string[] | null;
  last_used_at: string | null;
  /** Dollars; 0 is unlimited. */
  quota: number;
  quota_used: number;
  expires_at: string | null;
  created_at: string;
  rate_limit_5h: number;
  rate_limit_1d: number;
  rate_limit_7d: number;
  usage_5h: number;
  usage_1d: number;
  usage_7d: number;
  /** Added by the client from the usage endpoint. */
  today_cost: number;
  /** Last 7 days. */
  week_cost: number;
  /** Set when this client created the key for one of its tools. */
  tool: ToolId | null;
  /** Universal all-model Omni Key (L2: 1 desktop-bound, L3+: up to 3 multi-agent). */
  is_omni?: boolean;
}

export interface MonitorPoint {
  status: string;
  latency_ms: number | null;
  checked_at: string;
}

export interface Monitor {
  id: number;
  provider: string;
  primary_status: string;
  primary_latency_ms: number | null;
  /** Percent. */
  availability_7d: number;
  /** Newest first. */
  timeline: MonitorPoint[] | null;
}

export type PublicStatusLevel = 'operational' | 'degraded' | 'disrupted';

export interface PublicStatusSlot {
  bucket_start: string;
  status: PublicStatusLevel;
}

export interface PublicStatusProvider {
  provider: string;
  status: PublicStatusLevel;
  slots: PublicStatusSlot[];
}

export interface PublicStatusV2 {
  overall: PublicStatusLevel;
  updated_at: string;
  providers: PublicStatusProvider[];
}

export interface MembershipTierPerks {
  max_notify_emails: number;
  max_agent_pats: number;
  max_webhook_channels: number;
  daily_spend_alert_enabled: boolean;
  usage_history_days: number;
  usage_export_csv: boolean;
  monthly_statement_export: boolean;
  custom_identity_mode: 'none' | 'welcome' | 'preset' | 'custom';
  early_access_groups: boolean;
  batch_image_auto_unlock: boolean;
  invite_link_limit: number;
  priority_support: 'standard' | 'priority' | 'concierge';
  promotion_concurrency_bonus: number;
  max_omni_keys?: number;
  omni_key_external_allowed?: boolean;
}

export interface MembershipIdentityPreset {
  id: string;
  title_zh: string;
  title_en: string;
  seal_zh: string;
  seal_en: string;
}

export interface MembershipUserIdentity {
  display_name: string;
  preset_id: string;
  custom_title: string;
  custom_seal: string;
  updated_at?: string | null;
  presets: MembershipIdentityPreset[];
}

export interface UserMembershipTierInfo {
  code: string;
  name: string;
  name_en: string;
  min_recharge_cny: number;
  discount_percent: number;
  promotion_concurrency_bonus?: number;
  perks?: MembershipTierPerks;
}

export interface UserMembershipNextTier extends UserMembershipTierInfo {
  remaining_recharge_cny?: number;
}

export interface UserEffectiveGroupRate {
  group_id: number;
  name: string;
  description?: string;
  platform: string;
  base_rate: number;
  effective_rate: number;
  source: 'default' | 'tier' | 'manual' | 'partner';
  is_exclusive?: boolean;
  min_membership_tier?: '' | 'L1' | 'L2' | 'L3';
}

export interface UserMembershipExclusiveGroup {
  id: number;
  name: string;
  description: string;
  platform: string;
  rate_multiplier: number;
  min_membership_tier: 'L1' | 'L2' | 'L3';
  unlocked: boolean;
}

export interface UserMembershipInfo {
  enabled: boolean;
  shadow_mode: boolean;
  eligible: boolean;
  ineligible_reason?:
    | 'partner'
    | 'partner_managed'
    | 'locked'
    | 'high_concurrency_vip'
    | 'admin'
    | 'non_user_role'
    | 'inactive'
    | '';
  current_tier: UserMembershipTierInfo;
  next_tier: UserMembershipNextTier | null;
  qualified_recharge_total: number;
  concurrency: number;
  auto_concurrency_granted: number;
  tier_promotion_concurrency_granted?: number;
  concurrency_step_cny: number;
  next_concurrency_remaining_cny: number | null;
  tiers: UserMembershipTierInfo[];
  effective_group_rates: UserEffectiveGroupRate[];
  tier_exclusive_groups?: UserMembershipExclusiveGroup[];
  member_since?: string | null;
  tier_achieved_at?: string | null;
  member_savings_total_usd?: number;
  member_savings_30d_usd?: number;
  identity?: MembershipUserIdentity;
  identity_read_only?: boolean;
  perks?: MembershipTierPerks;
  daily_spend_alert_threshold?: number | null;
  concierge_contact?: string;
  overdraft?: MembershipOverdraftStatus | null;
}

export interface MembershipOverdraftPolicy {
  ratio_percent: number;
  default_cap_cny: number;
  min_fee_debt_cny: number;
  grace_hours: number;
  initial_fee_percent: number;
  repeat_fee_percent: number;
  repeat_interval_days: number;
  cutoff_days: number;
  cn_enabled: boolean;
}

export interface MembershipOverdraftStatus {
  enabled: boolean;
  eligible: boolean;
  read_only: boolean;
  currency?: string;
  weekly_paid_spend: number;
  base_limit: number;
  effective_limit: number;
  override_limit: number | null;
  user_enabled: boolean;
  user_self_cap: number | null;
  balance: number;
  principal_debt: number;
  accrued_fee: number;
  total_due: number;
  available_credit: number;
  in_overdraft: boolean;
  in_grace_period: boolean;
  frozen: boolean;
  auto_frozen: boolean;
  freeze_reason?: string;
  cycle_started_at?: string | null;
  grace_ends_at?: string | null;
  next_fee_at?: string | null;
  cutoff_at?: string | null;
  snapshot_week_start?: string | null;
  snapshot_updated_at?: string | null;
  policy?: MembershipOverdraftPolicy;
}

export interface PaymentMethodLimit {
  currency?: string;
  display_name?: string;
  daily_limit: number;
  daily_used: number;
  daily_remaining: number;
  single_min: number;
  single_max: number;
  fee_rate: number;
  available: boolean;
}

export interface PaymentCheckoutInfo {
  methods: Record<string, PaymentMethodLimit>;
  global_min: number;
  global_max: number;
  balance_disabled: boolean;
  balance_recharge_multiplier: number;
  subscription_usd_to_cny_rate: number;
  recharge_fee_rate: number;
  refund_fee_rate?: number;
  help_text?: string;
  alipay_desktop_web_only?: boolean;
}

export interface CreateOrderResult {
  order_id: number;
  amount: number;
  pay_amount: number;
  fee_rate: number;
  expires_at: string;
  pay_url?: string;
  qr_code?: string;
  out_trade_no?: string;
  currency?: string;
  payment_type?: string;
  order_type?: string;
  resume_token?: string;
}

export interface PaymentOrder {
  can_resume?: boolean;
  id: number;
  amount: number;
  pay_amount: number;
  currency?: string;
  fee_rate: number;
  payment_type: string;
  out_trade_no: string;
  status: string;
  order_type: string;
  created_at: string;
  expires_at: string;
  paid_at?: string;
  completed_at?: string;
  refund_amount?: number;
  refund_reason?: string;
  provider_instance_id?: string;
  gift_theme?: GiftCardTheme;
  gift_greeting?: string;
  gift_sender_name?: string;
  gift_card?: GiftCard | null;
}

export interface ExportedFile {
  path: string;
  filename: string;
  bytes: number;
}

export interface UsageMonthlyStatement {
  month: string;
  account_email: string;
  display_name: string;
  tier_code: string;
  tier_name: string;
  total_requests: number;
  total_tokens: number;
  total_actual_cost_usd: number;
  estimated_savings_usd: number;
  by_model: {
    model: string;
    requests: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    total_tokens: number;
    actual_cost_usd: number;
  }[];
  by_api_key: {
    api_key_id: number;
    api_key_name: string;
    requests: number;
    total_tokens: number;
    actual_cost_usd: number;
  }[];
  daily: {
    date: string;
    requests: number;
    total_tokens: number;
    actual_cost_usd: number;
  }[];
}

export interface UsageErrorRequest {
  id: number;
  request_id?: string;
  model: string;
  status_code?: number;
  error_type?: string;
  error_message?: string;
  duration_ms?: number | null;
  created_at: string;
  api_key_name?: string;
}

export type AlertWebhookChannelType = 'feishu' | 'wecom' | 'dingtalk' | 'bark' | 'telegram' | 'generic';
export type AlertWebhookEventType = 'balance_low' | 'daily_spend_surge';

export interface UserAlertWebhook {
  id: number;
  name: string;
  channel_type: AlertWebhookChannelType;
  url_masked: string;
  has_secret: boolean;
  events: AlertWebhookEventType[];
  enabled: boolean;
  last_triggered_at?: string | null;
  last_status_code?: number | null;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface UserAlertWebhooksResponse {
  items: UserAlertWebhook[];
  max_channels: number;
  daily_spend_alert_enabled: boolean;
  daily_spend_alert_threshold: number | null;
}

export interface ModelPlazaModel {
  name: string;
  platform: string;
  pricing: {
    input_price?: number | null;
    output_price?: number | null;
    cache_read_price?: number | null;
    cache_write_price?: number | null;
    billing_mode?: string;
  } | null;
  official_pricing: {
    input_price: number | null;
    output_price: number | null;
    cache_write_price: number | null;
    cache_read_price: number | null;
  } | null;
}

export interface ModelPlazaGroup {
  id: number;
  name: string;
  description: string;
  platform: string;
  subscription_type: string;
  rate_multiplier: number;
  user_rate_multiplier?: number;
  peak_rate_enabled: boolean;
  peak_start: string;
  peak_end: string;
  peak_rate_multiplier: number;
  is_exclusive: boolean;
  min_membership_tier?: '' | 'L1' | 'L2' | 'L3' | string;
  image_rate_independent: boolean;
  image_rate_multiplier: number;
  models: ModelPlazaModel[];
}

export interface ModelPlazaResponse {
  description: string;
  groups: ModelPlazaGroup[];
}

export interface PartnerOverview {
  partner_user_id: number;
  display_name: string;
  status: string;
  commission_mode?: 'gross_profit' | 'legacy_spread' | string;
  commission_rate_bps?: number;
  commission_settled_total?: number;
  commission_7d?: number;
  commission_30d?: number;
  last_settled_date?: string | null;
  invite_code?: string;
  invite_path?: string;
  total_managed_users?: number;
  active_managed_users?: number;
}

export interface PartnerCommissionSummary {
  commission_mode?: string;
  commission_rate_bps?: number;
  settled_total?: number;
  commission_7d?: number;
  commission_30d?: number;
  last_settled_date?: string | null;
}

export interface PartnerSettlementItem {
  id: number;
  settlement_date?: string;
  settled_date?: string;
  commission_usd?: number;
  amount?: number;
  status?: string;
  created_at?: string;
}

export interface PartnerShowcase {
  display_name?: string;
  showcase_enabled?: boolean;
  showcase_slug?: string;
  public_path?: string;
}

export interface ToolBackupsInfo {
  count: number;
  total_bytes: number;
}

export interface ToolBackupsPruneResult {
  removed: number;
  freed_bytes: number;
}

export type InstallStarted =
  | { kind: 'terminal' }
  | { kind: 'package'; path: string }
  | { kind: 'needs_node' };

export interface AgentToken {
  id: number;
  name: string;
  token_prefix: string;
  scopes: string[];
  allowed_ips: string[];
  source: 'manual' | 'desktop_local_mcp' | 'desktop_assistant' | string;
  expires_at: string | null;
  last_used_at: string | null;
  last_used_ip: string;
  last_used_ua: string;
  revoked_at: string | null;
  status: 'active' | 'expired' | 'revoked' | string;
  created_at: string;
  updated_at: string;
}

export interface CreateAgentTokenRequest {
  name: string;
  scopes: string[];
  expires_in_days?: number | null;
  allowed_ips?: string[];
  source?: string;
}

export interface UpdateAgentTokenRequest {
  name?: string;
  allowed_ips?: string[];
  scopes?: string[];
}

export interface CreatedAgentToken {
  token: string;
  agent_token: AgentToken;
}

export interface AgentTokenAuditLog {
  id: number;
  created_at: string;
  action: string;
  method: string;
  path: string;
  status_code: number;
  latency_ms: number;
  client_ip: string;
  user_agent: string;
  extra?: Record<string, unknown> | null;
}

export interface AgentTokenAuditLogPage {
  items: AgentTokenAuditLog[];
  total: number;
  page: number;
  page_size: number;
}

export type McpToolId = 'claude' | 'codex' | 'antigravity';

export interface NetworkConfig {
  mode: 'direct' | 'system' | 'custom';
  proxy_url?: string | null;
}

export interface GitFileDiff {
  path: string;
  status: string;
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  additions: number;
  deletions: number;
  diff: string;
}

export interface GitStatusInfo {
  is_git: boolean;
  branch: string | null;
  clean: boolean;
  staged_count?: number;
  unstaged_count?: number;
  has_head?: boolean;
  files: GitFileDiff[];
  summary_diff: string;
}

export interface GitCommitResult {
  hash: string;
  branch: string | null;
  status: GitStatusInfo;
}

export interface WorktreeCreated {
  worktree_path: string;
  branch: string;
  base_workdir: string;
}

export interface WorkbenchFileEntry {
  name: string;
  rel_path: string;
  is_dir: boolean;
  size: number;
}

export interface WorkbenchFileContent {
  rel_path: string;
  content: string;
  truncated: boolean;
}

export interface WorkbenchExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
}

export interface McpToolStatus {
  id: McpToolId;
  name: string;
  installed: boolean;
  connected: boolean;
  config_path: string;
  token_id: number | null;
  token_prefix: string | null;
  scopes: string[];
}

export interface McpConnectResult {
  tool: McpToolStatus;
  token: AgentToken;
  previous_token_revoked: boolean | null;
  warning: string | null;
}

export interface McpDisconnectResult {
  tool: McpToolStatus;
  token_revoked: boolean;
  revoke_error: string | null;
  unrevoked_token_id: number | null;
}

export const api = {
  login: (email: string, password: string, remember: boolean) => invoke<LoginOutcome>('login', { email, password, remember }),
  login2fa: (code: string) => invoke<LoginOutcome>('login_2fa', { code }),
  authCapabilities: () => invoke<AuthCapabilities>('auth_capabilities'),
  passkeyLogin: (lang?: string) => invoke<User>('passkey_login_start', { lang: lang ?? null }),
  passkeyLoginCancel: () => invoke<void>('passkey_login_cancel'),
  /** Signs the current account out (it stays saved); resolves to the account that took over, if any. */
  logout: () => invoke<User | null>('logout'),
  me: () => invoke<User | null>('me'),
  accounts: () => invoke<SavedAccount[]>('accounts_list'),
  switchAccount: (userId: number) => invoke<SwitchOutcome>('account_switch', { userId }),
  addAccountBegin: () => invoke<SavedAccount[]>('account_add_begin'),
  removeAccount: (userId: number) => invoke<User | null>('account_remove', { userId }),
  toolsStatus: () => invoke<ToolStatus[]>('tools_status'),
  groupsFor: (tool: ToolId) => invoke<Group[]>('groups_for', { tool }),
  connect: (
    tool: ToolId,
    groupId: number | null,
    opts?: { apiKeyId?: number | null; scope?: ConnectScope | null },
  ) =>
    invoke<ConnectResult>('connect_tool', {
      tool,
      groupId: groupId ?? null,
      apiKeyId: opts?.apiKeyId ?? null,
      scope: opts?.scope ?? null,
    }),
  disconnect: (tool: ToolId, deleteKey: boolean, scope?: ConnectScope | null) =>
    invoke<DisconnectResult | string[]>('disconnect_tool', { tool, deleteKey, scope: scope ?? null }),
  install: (tool: ToolId) => invoke<InstallStarted>('install_tool', { tool }),
  omniKeyCreate: (name?: string) => invoke<ApiKey>('omni_key_create', { name: name ?? null }),
  networkConfigGet: () => invoke<NetworkConfig>('network_config_get'),
  networkConfigSet: (config: NetworkConfig) => invoke<NetworkConfig>('network_config_set', { config }),
  workbenchPickFolder: () => invoke<string | null>('workbench_pick_folder'),
  workbenchGitStatus: (workdir: string) => invoke<GitStatusInfo>('workbench_git_status', { workdir }),
  workbenchGitStage: (workdir: string, paths?: string[] | null) =>
    invoke<GitStatusInfo>('workbench_git_stage', { workdir, paths: paths ?? null }),
  workbenchGitUnstage: (workdir: string, paths?: string[] | null) =>
    invoke<GitStatusInfo>('workbench_git_unstage', { workdir, paths: paths ?? null }),
  workbenchGitDiscard: (workdir: string, path: string) =>
    invoke<GitStatusInfo>('workbench_git_discard', { workdir, path }),
  workbenchGitCommit: (workdir: string, message: string, stageAll = false) =>
    invoke<GitCommitResult>('workbench_git_commit', { workdir, message, stageAll }),
  workbenchCreateWorktree: (workdir: string, label?: string | null) =>
    invoke<WorktreeCreated>('workbench_create_worktree', { workdir, label: label ?? null }),
  workbenchRemoveWorktree: (worktreePath: string) =>
    invoke<void>('workbench_remove_worktree', { worktreePath }),
  workbenchListFiles: (workdir: string, relPath?: string | null) =>
    invoke<WorkbenchFileEntry[]>('workbench_list_files', { workdir, relPath: relPath ?? null }),
  workbenchReadFile: (workdir: string, relPath: string) =>
    invoke<WorkbenchFileContent>('workbench_read_file', { workdir, relPath }),
  workbenchWriteFile: (workdir: string, relPath: string, content: string) =>
    invoke<void>('workbench_write_file', { workdir, relPath, content }),
  workbenchExec: (workdir: string, command: string) =>
    invoke<WorkbenchExecResult>('workbench_exec', { workdir, command }),
  workbenchSearchFiles: (workdir: string, query: string, limit = 20) =>
    invoke<string[]>('workbench_search_files', { workdir, query, limit }),
  rates: () => invoke<Rates>('rates'),
  usageStats: (q: UsageQuery) => usage<UsageStats>('stats', q),
  usageSnapshot: (q: UsageQuery) => usage<UsageSnapshot>('snapshot', q),
  usageRecords: (q: UsageQuery) => usage<Page<UsageRecord>>('records', q),
  usageKeys: () => invoke<UsageKey[]>('usage_keys'),
  keys: () => invoke<ApiKey[]>('keys_list'),
  keyGroups: () => invoke<Group[]>('key_groups'),
  createKey: (body: Record<string, unknown>) => invoke<ApiKey>('key_create', { body }),
  updateKey: (id: number, body: Record<string, unknown>) => invoke<ApiKey>('key_update', { id, body }),
  deleteKey: (id: number) => invoke<void>('key_delete', { id }),
  keyModels: (key: string) => invoke<string[]>('key_models', { key }),
  agentTokens: () => invoke<AgentToken[]>('agent_tokens_list'),
  agentTokenCreate: (req: CreateAgentTokenRequest) => invoke<CreatedAgentToken>('agent_token_create', { req }),
  agentTokenUpdate: (id: number, req: UpdateAgentTokenRequest) => invoke<AgentToken>('agent_token_update', { id, req }),
  agentTokenRevoke: (id: number) => invoke<void>('agent_token_revoke', { id }),
  agentTokenAuditLogs: (id: number, page = 1, pageSize = 20) =>
    invoke<AgentTokenAuditLogPage>('agent_token_audit_logs', { id, page, pageSize }),
  mcpToolsStatus: () => invoke<McpToolStatus[]>('mcp_tools_status'),
  mcpConnectTool: (tool: McpToolId, preset: 'readonly' | 'key_manager', expiresInDays?: number | null) =>
    invoke<McpConnectResult>('mcp_connect_tool', { tool, preset, expiresInDays: expiresInDays ?? null }),
  mcpDisconnectTool: (tool: McpToolId, revokeToken: boolean) =>
    invoke<McpDisconnectResult>('mcp_disconnect_tool', { tool, revokeToken }),
  openCcSwitch: (url: string) => invoke<void>('open_ccswitch', { url }),
  serviceStatus: () => invoke<{ items: Monitor[] }>('service_status'),
  relayOrigin: () => invoke<string>('relay_origin'),
  lottery: () => invoke<LotteryStatus>('lottery_status'),
  /** `draws` is missing on relays without batch open; `draw` is always there. */
  lotteryOpen: (count = 1) => invoke<{ draws?: Draw[]; draw: Draw; status: LotteryStatus }>('lottery_open', { count }),
  lotteryBuy: (count: number) => invoke<{ bought: number; status: LotteryStatus }>('lottery_buy', { count }),
  redeem: (code: string) => invoke<RedeemItem>('redeem', { code }),
  redeemHistory: (page: number, pageSize: number) => invoke<Page<RedeemItem>>('redeem_history', { page, pageSize }),
  giftCardsMine: () => invoke<GiftCardMineResponse>('gift_cards_mine'),
  giftCardClaim: (payload: { share_token?: string; code?: string; confirm_partner_bind?: boolean }) =>
    invoke<GiftCardClaimResponse>('gift_card_claim', { payload }),
  giftCardUpdate: (id: number, payload: { greeting?: string; sender_name?: string; theme?: GiftCardTheme }) =>
    invoke<GiftCard>('gift_card_update', { id, payload }),
  giftCardRotateShare: (id: number) => invoke<GiftCard>('gift_card_rotate_share', { id }),
  tokenPacks: () => invoke<TokenPack[]>('token_packs'),
  transfer: (recipient: string, amount: number, password: string) => invoke<TransferResult>('transfer', { recipient, amount, password }),
  invites: () => invoke<Invites>('invites'),
  inviteCreate: () => invoke<Invite>('invite_create'),
  inviteRevoke: (id: number) => invoke<{ id: number }>('invite_revoke', { id }),
  announcements: () => invoke<Announcement[]>('announcements'),
  announcementRead: (id: number) => invoke<unknown>('announcement_read', { id }),
  adminOverview: (today: string, start: string, timezone: string) =>
    invoke<AdminOverview>('admin_overview', { today, start, timezone }),
  adminUsers: (page: number, pageSize: number, search: string, sortBy = 'created_at', sortOrder: 'asc' | 'desc' = 'desc') =>
    invoke<Page<AdminUser>>('admin_users', { page, pageSize, search, sortBy, sortOrder }),
  adminUser: (id: number) => invoke<AdminUser>('admin_user', { id }),
  adminUsage: (q: UsageQuery) => invoke<Page<AdminUsageRecord>>('admin_usage', { query: Object.entries(q).map(([k, v]) => [k, String(v)]) }),
  adminUserConcurrency: () => invoke<AdminUserConcurrency>('admin_user_concurrency'),
  adminUserBalance: (id: number, amount: number, add: boolean, notes: string) =>
    invoke<AdminUser>('admin_user_balance', { id, amount, add, notes }),
  adminUserStatus: (id: number, active: boolean) => invoke<AdminUser>('admin_user_status', { id, active }),
  adminUserGroups: (id: number) => invoke<UserGroupConcurrency>('admin_user_groups', { id }),
  adminUserInviter: (id: number) => invoke<{ allowed: boolean }>('admin_user_inviter', { id }),
  adminUserSetInviter: (id: number, allowed: boolean) => invoke<{ allowed: boolean }>('admin_user_set_inviter', { id, allowed }),
  adminLotterySettings: () => invoke<LotterySettings>('admin_lottery_settings'),
  /** Active groups; the token-pack prize editor offers the non-subscription ones. */
  adminGroups: () => invoke<AdminGroup[]>('admin_groups'),
  adminLotterySave: (settings: LotterySettings) => invoke<LotterySettings>('admin_lottery_save', { settings }),
  adminLotteryDefaults: () => invoke<LotterySettings>('admin_lottery_defaults'),
  adminLotterySummary: (date: string) => invoke<LotterySummary>('admin_lottery_summary', { date }),
  adminLotteryDraws: (q: { date?: string; rarity?: string; userId?: number; page: number; pageSize: number }) =>
    invoke<Page<Draw>>('admin_lottery_draws', {
      date: q.date ?? '',
      rarity: q.rarity ?? '',
      userId: q.userId ?? null,
      page: q.page,
      pageSize: q.pageSize,
    }),
  setLanguage: (code: string) => invoke<void>('set_language', { code }),
  // v1.0 Station & Public Settings
  stationGet: () => invoke<StationInfo>('station_get'),
  stationSwitch: (station: 'global' | 'cn') => invoke<StationSwitchResult>('station_switch', { station }),
  publicSettings: () => invoke<PublicSettings>('public_settings'),
  // v1.0 Service Status V2 (Zero-number privacy)
  serviceStatusV2: () => invoke<PublicStatusV2>('service_status_v2'),
  // v1.0 Membership
  membershipInfo: () => invoke<UserMembershipInfo>('membership_info'),
  membershipUpdateIdentity: (payload: {
    display_name?: string;
    preset_id?: string;
    custom_title?: string;
    custom_seal?: string;
  }) => invoke<{ identity: MembershipUserIdentity; username: string }>('membership_update_identity', { payload }),
  membershipUpdateOverdraft: (payload: {
    user_enabled: boolean;
    user_self_cap: number | null;
  }) => invoke<MembershipOverdraftStatus>('membership_update_overdraft', { payload }),
  // v1.0 Online Payment & Orders
  paymentCheckoutInfo: () => invoke<PaymentCheckoutInfo>('payment_checkout_info'),
  paymentCreateOrder: (payload: Record<string, unknown>) => invoke<CreateOrderResult>('payment_create_order', { payload }),
  paymentOrderResume: (id: number, payload?: { return_url?: string; is_mobile?: boolean }) =>
    invoke<CreateOrderResult>('payment_order_resume', { id, payload: payload ?? null }),
  paymentOrderGet: (id: number) => invoke<PaymentOrder>('payment_order_get', { id }),
  paymentOrderVerify: (outTradeNo: string) => invoke<PaymentOrder>('payment_order_verify', { outTradeNo }),
  paymentOrderCancel: (id: number) => invoke<{ message?: string }>('payment_order_cancel', { id }),
  paymentOrdersList: (page: number, pageSize: number, status?: string) =>
    invoke<Page<PaymentOrder>>('payment_orders_list', { page, pageSize, status: status || null }),
  paymentRefundRequest: (id: number, reason: string) => invoke<unknown>('payment_refund_request', { id, reason }),
  paymentRefundEligibleProviders: () => invoke<{ provider_instance_ids: string[] }>('payment_refund_eligible_providers'),
  // v1.0 Usage Export, Monthly Statement & Errors
  usageExportCsv: (startDate: string, endDate: string, timezone: string, apiKeyId?: number | null) =>
    invoke<ExportedFile>('usage_export_csv', { startDate, endDate, apiKeyId: apiKeyId ?? null, timezone }),
  usageMonthlyStatement: (month: string, timezone: string) =>
    invoke<UsageMonthlyStatement>('usage_monthly_statement', { month, timezone }),
  usageMonthlyStatementExport: (month: string, timezone: string) =>
    invoke<ExportedFile>('usage_monthly_statement_export', { month, timezone }),
  usageErrors: (q: UsageQuery) =>
    invoke<Page<UsageErrorRequest>>('usage_errors', { query: Object.entries(q).map(([k, v]) => [k, String(v)]) }),
  usageErrorDetail: (id: number) => invoke<Record<string, unknown>>('usage_error_detail', { id }),
  openExportedFile: (path: string) => invoke<void>('open_exported_file', { path }),
  // v1.0 Profile, Notify Emails & Alert Webhooks
  profileUpdate: (payload: Record<string, unknown>) => invoke<User>('profile_update', { payload }),
  passwordChange: (oldPassword: string, newPassword: string, revokeAgentTokens?: boolean) =>
    invoke<{ message?: string }>('password_change', { oldPassword, newPassword, revokeAgentTokens: revokeAgentTokens ?? null }),
  notifyEmailSendCode: (email: string) => invoke<unknown>('notify_email_send_code', { email }),
  notifyEmailVerify: (email: string, code: string) => invoke<unknown>('notify_email_verify', { email, code }),
  notifyEmailToggle: (email: string, disabled: boolean) => invoke<User>('notify_email_toggle', { email, disabled }),
  notifyEmailRemove: (email: string) => invoke<unknown>('notify_email_remove', { email }),
  alertWebhooksList: () => invoke<UserAlertWebhooksResponse>('alert_webhooks_list'),
  alertWebhookCreate: (payload: Record<string, unknown>) => invoke<UserAlertWebhook>('alert_webhook_create', { payload }),
  alertWebhookUpdate: (id: number, payload: Record<string, unknown>) => invoke<UserAlertWebhook>('alert_webhook_update', { id, payload }),
  alertWebhookDelete: (id: number) => invoke<{ id: number; deleted: boolean }>('alert_webhook_delete', { id }),
  alertWebhookTest: (id: number) => invoke<{ ok: boolean; status_code: number; message: string }>('alert_webhook_test', { id }),
  alertSettingsUpdate: (dailySpendAlertThreshold: number | null) =>
    invoke<{ daily_spend_alert_threshold: number | null }>('alert_settings_update', { dailySpendAlertThreshold }),
  // v1.0 Model Plaza, Partner, Step-Up TOTP, Backups
  modelPlaza: () => invoke<ModelPlazaResponse>('model_plaza'),
  partnerOverview: () => invoke<PartnerOverview>('partner_overview'),
  partnerCommissionSummary: () => invoke<PartnerCommissionSummary>('partner_commission_summary'),
  partnerCommissionSettlements: (page = 1, pageSize = 20) =>
    invoke<Page<PartnerSettlementItem>>('partner_commission_settlements', { page, pageSize }),
  partnerShowcase: () => invoke<PartnerShowcase>('partner_showcase'),
  totpStepUp: (code: string) => invoke<{ verified: boolean; expires_in?: number }>('totp_step_up', { code }),
  toolBackupsInfo: () => invoke<ToolBackupsInfo>('tool_backups_info'),
  toolBackupsPrune: (keepPerFile = 3) => invoke<ToolBackupsPruneResult>('tool_backups_prune', { keepPerFile }),
};

/** Extracts machine-readable relay error code when Rust returned Error::Coded. */
export function errorCode(e: unknown): string | null {
  if (e && typeof e === 'object' && 'code' in e && typeof (e as { code?: unknown }).code === 'string') {
    return (e as { code: string }).code;
  }
  return null;
}

/** Tauri rejects with the Rust error's string or coded `{ code, message }` form. */
export function errorText(e: unknown, fallback: string): string {
  if (typeof e === 'string') return e || fallback;
  if (e instanceof Error) return e.message || fallback;
  if (e && typeof e === 'object' && 'message' in e && typeof (e as { message?: unknown }).message === 'string') {
    return (e as { message: string }).message || fallback;
  }
  return fallback;
}
