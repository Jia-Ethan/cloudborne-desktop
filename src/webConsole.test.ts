import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn<(_url: string) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: openUrlMock,
}));

import { api, type PublicSettings, type User } from './api';
import { buildWebConsoleUrl, openWebConsole, resolveWebConsolePath } from './webConsole';

const retailUser: User = {
  id: 42,
  email: 'dev@example.com',
  username: 'Dev',
  balance: 18.5,
  status: 'active',
  role: 'user',
};

const topupEnabledSettings = {
  reachable: true,
  origin: 'https://api.cloudborne.cn',
  payment_enabled: true,
  payment_balance_disabled: false,
} as PublicSettings;

describe('webConsole URL routing', () => {
  beforeEach(() => {
    openUrlMock.mockClear();
    vi.restoreAllMocks();
  });

  it('routes wallet target to /purchase when online top-up is enabled', () => {
    expect(
      resolveWebConsolePath('wallet', {
        publicSettings: topupEnabledSettings,
        user: retailUser,
      }),
    ).toBe('/purchase');
  });

  it('falls back to /redeem for partner-managed, CN-local exempt, or topup-disabled accounts', () => {
    expect(
      resolveWebConsolePath('wallet', {
        publicSettings: topupEnabledSettings,
        user: { ...retailUser, managed_by_partner: true },
      }),
    ).toBe('/redeem');
    expect(
      resolveWebConsolePath('wallet', {
        publicSettings: { ...topupEnabledSettings, balance_synced_from_primary: true },
        user: { ...retailUser, email: 'admin@cn.cloudborne.cn', role: 'admin' },
      }),
    ).toBe('/redeem');
    expect(
      resolveWebConsolePath('wallet', {
        publicSettings: { ...topupEnabledSettings, payment_enabled: false },
        user: retailUser,
      }),
    ).toBe('/redeem');
  });

  it('strips trailing slashes when joining station origin and route', () => {
    expect(buildWebConsoleUrl('https://api.cloudborne.cn///', 'usage')).toBe('https://api.cloudborne.cn/usage');
    expect(buildWebConsoleUrl('https://api.cloudborne.cn/', 'packs')).toBe('https://api.cloudborne.cn/redeem/packs');
    expect(
      buildWebConsoleUrl('https://cn.cloudborne.cn/', 'packs', {
        publicSettings: {
          ...topupEnabledSettings,
          origin: 'https://cn.cloudborne.cn',
          balance_synced_from_primary: true,
          primary_site_url: 'https://api.cloudborne.cn/',
        },
        user: retailUser,
      }),
    ).toBe('https://api.cloudborne.cn/redeem/packs');
    expect(buildWebConsoleUrl('https://cn.cloudborne.cn/', 'profile')).toBe('https://cn.cloudborne.cn/profile');
    expect(buildWebConsoleUrl('https://api.cloudborne.cn', 'console')).toBe('https://api.cloudborne.cn/keys');
  });

  it('re-reads live station settings and user on openWebConsole("wallet") to prevent station-switch skew', async () => {
    vi.spyOn(api, 'relayOrigin').mockResolvedValue('https://cn.cloudborne.cn');
    vi.spyOn(api, 'publicSettings').mockResolvedValue({
      ...topupEnabledSettings,
      origin: 'https://cn.cloudborne.cn',
      balance_synced_from_primary: true,
      payment_enabled: false,
    });
    vi.spyOn(api, 'me').mockResolvedValue(retailUser);

    // Even if caller passes stale SG settings where payment_enabled was true, live CN settings win.
    await openWebConsole('wallet', {
      publicSettings: topupEnabledSettings,
      user: retailUser,
    });

    expect(openUrlMock).toHaveBeenCalledWith('https://cn.cloudborne.cn/redeem');
  });
});
