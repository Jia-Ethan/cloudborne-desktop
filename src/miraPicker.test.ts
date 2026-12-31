import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentApi,
  credentialCacheKey,
  CUSTOM_PROVIDER_PRESETS,
  harnessSupportsLocalAccount,
  normalizeCredentialSelection,
  type CustomApiKeyProfile,
} from './agent';
import { HARNESS_LOGO_MAP, vendorOf } from './brands';
import { credentialFromSession, loadScopedCredentialForHarness, resolveCatalogModel, useAgent } from './useAgent';

describe('Mira-aligned 11-agent, 3-credential & BYOK model selector state', () => {
  it('maps all 11 workbench agents to brand logos and recognizes orchestrator models', () => {
    const expectedAgents = [
      'builtin',
      'claude',
      'codex',
      'antigravity',
      'dsh',
      'grok',
      'kimi',
      'pi',
      'qwen',
      'zcode',
      'opencode',
    ];
    for (const id of expectedAgents) {
      expect(HARNESS_LOGO_MAP[id]).toBeTruthy();
    }
    expect(vendorOf('orchestrator-neon').id).toBe('gemini');
    expect(CUSTOM_PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(10);
  });

  it('normalizes credential selection safely across builtin vs CLI harnesses and deleted keys', () => {
    const valid = new Set(['k1']);
    expect(normalizeCredentialSelection(null)).toEqual({ kind: 'cloudborne' });
    expect(normalizeCredentialSelection({ kind: 'local' }, { supportsLocal: false })).toEqual({
      kind: 'cloudborne',
    });
    expect(normalizeCredentialSelection({ kind: 'local' }, { supportsLocal: true })).toEqual({
      kind: 'local',
    });
    expect(
      normalizeCredentialSelection({ kind: 'api_key', key_id: 'k1' }, { validKeyIds: valid }),
    ).toEqual({ kind: 'api_key', key_id: 'k1' });
    expect(
      normalizeCredentialSelection({ kind: 'api_key', key_id: 'deleted' }, { validKeyIds: valid }),
    ).toEqual({ kind: 'cloudborne' });
    expect(credentialCacheKey({ kind: 'cloudborne' })).toBe('cloudborne');
    expect(credentialCacheKey({ kind: 'local' })).toBe('local');
    expect(credentialCacheKey({ kind: 'api_key', key_id: 'k1' })).toBe('api_key:k1');
    expect(harnessSupportsLocalAccount('builtin')).toBe(false);
    expect(harnessSupportsLocalAccount('dsh')).toBe(false);
    expect(harnessSupportsLocalAccount('pi')).toBe(false);
    expect(harnessSupportsLocalAccount('claude')).toBe(true);
    expect(harnessSupportsLocalAccount('opencode')).toBe(true);
  });

  it('allows arbitrary model IDs in local and api_key modes while validating against catalog in cloudborne mode', () => {
    const catalog = { models: ['deepseek-chat'], default: 'deepseek-chat' };
    expect(
      resolveCatalogModel({
        catalog,
        saved: 'my-custom-finetune',
        allowArbitrary: false,
      }),
    ).toBe('deepseek-chat');
    expect(
      resolveCatalogModel({
        catalog,
        saved: 'my-custom-finetune',
        allowArbitrary: true,
      }),
    ).toBe('my-custom-finetune');
  });

  describe('useAgent per-harness credential persistence & BYOK lifecycle', () => {
    let root: ReturnType<typeof createRoot>;
    let agent: ReturnType<typeof useAgent>;

    function Probe({ scope }: { scope: string }) {
      agent = useAgent('zh-CN', scope);
      return null;
    }

    afterEach(() => {
      if (root) act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('persists independent credential choices per harness and sends non-cloudborne credential in agent_send', async () => {
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
      });
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('window', { HTMLIFrameElement: class {} });
      root = createRoot({
        nodeType: 11,
        ownerDocument: null,
        addEventListener() {},
      } as unknown as DocumentFragment);

      const savedProfile: CustomApiKeyProfile = {
        id: 'key-ds-1',
        name: 'DeepSeek Official',
        provider: 'deepseek',
        base_url: 'https://api.deepseek.com',
        wire: 'openai_chat',
        masked_key: 'sk-••••8899',
        models: ['deepseek-chat', 'deepseek-reasoner'],
        created_at: 1,
        updated_at: 1,
      };

      vi.spyOn(agentApi, 'listCustomKeys').mockResolvedValue([savedProfile]);
      vi.spyOn(agentApi, 'harnesses').mockResolvedValue([
        { id: 'builtin', name: 'Cloudborne Code', installed: true, builtin: true, supports_local_account: false },
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          supports_local_account: true,
          local_account: { available: true, label: 'e•••@gmail.com' },
        },
        { id: 'opencode', name: 'OpenCode', installed: false, supports_local_account: true },
      ]);
      vi.spyOn(agentApi, 'sessions').mockResolvedValue([]);
      const modelsSpy = vi
        .spyOn(agentApi, 'models')
        .mockResolvedValue({ models: ['claude-opus-4-6', 'deepseek-chat'], default: 'claude-opus-4-6' });
      const sendSpy = vi.spyOn(agentApi, 'send').mockImplementation(async (opts) => opts.session);
      vi.spyOn(agentApi, 'session').mockRejectedValue(new Error('none'));

      await act(async () => {
        root.render(createElement(Probe, { scope: 'global:7' }));
      });

      // Switch primary slot to `claude` and set its credential to `local` (本机账号)
      await act(async () => {
        agent.setSessionHarness(null, 'primary', 'claude');
      });
      await act(async () => {
        agent.setSessionCredential(null, 'primary', 'claude', { kind: 'local' });
      });

      expect(agent.harness).toBe('claude');
      expect(agent.credential).toEqual({ kind: 'local' });
      expect(agent.getCredentialFor('claude')).toEqual({ kind: 'local' });
      expect(agent.getCredentialFor('builtin')).toEqual({ kind: 'cloudborne' });
      expect(modelsSpy).toHaveBeenLastCalledWith('claude', { kind: 'local' }, undefined);

      // Sending turn passes `{ kind: 'local' }`
      await act(async () => {
        await agent.send('hello local claude', []);
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![0]).toMatchObject({
        harness: 'claude',
        credential: { kind: 'local' },
      });

      // Switch `builtin` to BYOK `key-ds-1`, then delete `key-ds-1` -> falls back cleanly to `cloudborne`
      vi.spyOn(agentApi, 'deleteCustomKey').mockResolvedValue();
      await act(async () => {
        agent.setSessionHarness(null, 'primary', 'builtin');
      });
      await act(async () => {
        agent.setSessionCredential(null, 'primary', 'builtin', { kind: 'api_key', key_id: 'key-ds-1' });
      });
      expect(agent.credential).toEqual({ kind: 'api_key', key_id: 'key-ds-1' });
      expect(loadScopedCredentialForHarness('global:7', 'global', 'builtin', new Set(['key-ds-1']))).toEqual({
        kind: 'api_key',
        key_id: 'key-ds-1',
      });

      await act(async () => {
        await agent.deleteCustomKey('key-ds-1');
      });
      expect(agent.customKeys).toHaveLength(0);
      expect(agent.credential).toEqual({ kind: 'cloudborne' });
      expect(
        credentialFromSession(
          { harness: 'claude', credential_kind: 'local', credential_key_id: null },
          'claude',
        ),
      ).toEqual({ kind: 'local' });
    });
  });
});
