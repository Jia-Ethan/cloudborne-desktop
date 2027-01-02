import { openUrl } from '@tauri-apps/plugin-opener';
import { api, type PublicSettings, type User } from './api';
import { canUseOnlineTopup, isMirrorLocalExemptAccount } from './paymentAccess';

export type WebConsoleTarget = 'console' | 'wallet' | 'packs' | 'usage' | 'profile' | 'orders';

export function resolveWebConsolePath(
  target: WebConsoleTarget,
  opts?: { publicSettings?: PublicSettings | null; user?: User | null },
): string {
  switch (target) {
    case 'wallet':
      return canUseOnlineTopup(opts?.publicSettings ?? null, opts?.user ?? null) ? '/purchase' : '/redeem';
    case 'packs':
      return '/redeem/packs';
    case 'orders':
      return '/orders';
    case 'usage':
      return '/usage';
    case 'profile':
      return '/profile';
    case 'console':
    default:
      return '/keys';
  }
}

function resolvePrimaryOrigin(primarySiteUrl?: string | null): string | null {
  const raw = (primarySiteUrl ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin;
    }
  } catch {
    /* ignore malformed primary_site_url */
  }
  return null;
}

export function buildWebConsoleUrl(
  origin: string,
  target: WebConsoleTarget = 'console',
  opts?: { publicSettings?: PublicSettings | null; user?: User | null },
): string {
  let base = origin.trim().replace(/\/+$/, '');
  if (
    target === 'packs' &&
    opts?.publicSettings?.balance_synced_from_primary &&
    !isMirrorLocalExemptAccount(opts?.user)
  ) {
    const primaryOrigin = resolvePrimaryOrigin(opts.publicSettings.primary_site_url);
    if (primaryOrigin) base = primaryOrigin;
  }
  return `${base}${resolveWebConsolePath(target, opts)}`;
}

export async function openWebConsole(
  target: WebConsoleTarget = 'console',
  opts?: { publicSettings?: PublicSettings | null; user?: User | null },
): Promise<void> {
  if (target === 'wallet' || target === 'packs') {
    const [origin, freshSettings, freshUser] = await Promise.all([
      api.relayOrigin(),
      api.publicSettings().catch(() => null),
      api.me().catch(() => null),
    ]);
    const effectiveSettings = freshSettings ?? opts?.publicSettings ?? null;
    const effectiveUser = freshUser ?? opts?.user ?? null;
    const effectiveOrigin = effectiveSettings?.origin?.trim() || origin;
    await openUrl(
      buildWebConsoleUrl(effectiveOrigin, target, {
        publicSettings: effectiveSettings,
        user: effectiveUser,
      }),
    );
    return;
  }
  const origin = await api.relayOrigin();
  await openUrl(buildWebConsoleUrl(origin, target, opts));
}
