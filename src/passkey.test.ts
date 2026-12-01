import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { api } from './api';

describe('desktop passkey IPC contract', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('queries relay auth capabilities without arguments', async () => {
    invokeMock.mockResolvedValueOnce({
      passkey_enabled: true,
      origin: 'https://api.cloudborne.cn',
      reachable: true,
    });

    const caps = await api.authCapabilities();
    expect(invokeMock).toHaveBeenCalledWith('auth_capabilities');
    expect(caps).toEqual({
      passkey_enabled: true,
      origin: 'https://api.cloudborne.cn',
      reachable: true,
    });
  });

  it('starts passkey sign-in with optional language tag and supports cancellation', async () => {
    invokeMock.mockResolvedValueOnce({
      id: 42,
      email: 'alice@example.com',
      username: 'alice',
      balance: 10,
      status: 'active',
      role: 'user',
    });

    const user = await api.passkeyLogin('zh-CN');
    expect(invokeMock).toHaveBeenCalledWith('passkey_login_start', { lang: 'zh-CN' });
    expect(user.id).toBe(42);

    invokeMock.mockResolvedValueOnce({
      id: 42,
      email: 'alice@example.com',
      username: 'alice',
      balance: 10,
      status: 'active',
      role: 'user',
    });
    await api.passkeyLogin();
    expect(invokeMock).toHaveBeenCalledWith('passkey_login_start', { lang: null });

    invokeMock.mockResolvedValueOnce(undefined);
    await api.passkeyLoginCancel();
    expect(invokeMock).toHaveBeenCalledWith('passkey_login_cancel');
  });
});
