import { describe, expect, it } from 'vitest';
import { ccSwitchLink, createBody, customKeyProblem, emptyForm, exampleModel, maskKey, snippet, updateBody } from './keys';
import { byProvider, stateOf } from './status';

describe('keys', () => {
  it('masks keys', () => {
    expect(maskKey('sk-1234567890abcdefwxyz')).toBe('sk-1234…wxyz');
    expect(maskKey('short')).toBe('short');
  });

  it('leaves unlimited fields out when creating', () => {
    const f = { ...emptyForm(), name: ' Test ', groupId: 3, quota: '0', limit1d: '5', expiry: '30' as const, allow: '1.2.3.4\n10.0.0.0/8' };
    expect(createBody(f)).toEqual({ name: 'Test', group_id: 3, rate_limit_1d: 5, expires_in_days: 30, ip_whitelist: ['1.2.3.4', '10.0.0.0/8'] });
  });

  it('clears limits and expiry on update', () => {
    const f = { ...emptyForm(), name: 'k', groupId: 1, expiry: 'never' as const };
    const b = updateBody(f);
    expect(b).toMatchObject({ quota: 0, rate_limit_5h: 0, ip_whitelist: [], expires_at: '' });
    expect(updateBody({ ...f, expiry: 'keep' })).not.toHaveProperty('expires_at');
    expect(updateBody({ ...f, expiry: '7' }, new Date('2026-10-13T00:00:00Z')).expires_at).toBe('2026-10-20T00:00:00.000Z');
  });

  it('checks custom keys like the relay', () => {
    expect(customKeyProblem('')).toBeNull();
    expect(customKeyProblem('abc')).toBe('short');
    expect(customKeyProblem('abcdefghijklmnop!')).toBe('chars');
    expect(customKeyProblem('abcdefgh_ijkl-mnop')).toBeNull();
  });

  it('writes examples for each API style', () => {
    expect(snippet('curl', 'anthropic', 'https://api.x.cn/', 'sk-a', 'claude-x')).toContain('curl https://api.x.cn/v1/messages');
    expect(snippet('python', 'openai', 'https://api.x.cn', 'sk-a', 'gpt-x')).toContain('base_url="https://api.x.cn/v1"');
    expect(snippet('node', 'antigravity', 'https://api.x.cn', 'sk-a', 'm')).toContain("baseURL: 'https://api.x.cn/antigravity'");
    expect(exampleModel('openai', ['gpt-image-2', 'gpt-6-luna'])).toBe('gpt-6-luna');
    expect(exampleModel('openai', ['deepseek-v4.1-flash-1017-cyber', 'gpt-5.6-luna', 'gpt-6.3-astra'])).toBe('gpt-6.3-astra');
    expect(exampleModel('openai', ['gpt-4o-2024-05-13', 'gpt-4o-2024-11-20'])).toBe('gpt-4o-2024-11-20');
    expect(exampleModel('openai', ['gpt-5.4-mini', 'gpt-5.4'])).toBe('gpt-5.4');
    expect(exampleModel('openai', [])).toBe('gpt-6.3-astra');
    expect(exampleModel('openai', [], ['gpt-6.2-astra', 'gpt-6.3-astra'])).toBe('gpt-6.3-astra');
    expect(exampleModel('grok', [])).toBe('grok-4.5');
  });

  it('builds the CC Switch link the web console uses', () => {
    const oai = new URL(ccSwitchLink('openai', 'https://api.x.cn/', 'sk-a', 'gpt-6.3-astra'));
    expect(oai.protocol).toBe('ccswitch:');
    expect(oai.searchParams.get('app')).toBe('codex');
    expect(oai.searchParams.get('endpoint')).toBe('https://api.x.cn/v1');
    expect(oai.searchParams.get('usageBaseUrl')).toBe('https://api.x.cn');
    expect(oai.searchParams.get('model')).toBe('gpt-6.3-astra');
    const script = atob(oai.searchParams.get('usageScript')!);
    const evalUrl = (baseUrl: string) =>
      (new Function(`return ${script.replace('{{baseUrl}}', baseUrl).replace('{{apiKey}}', 'sk-a')}`)() as { request: { url: string } }).request.url;
    expect(evalUrl('https://api.x.cn/v1')).toBe('https://api.x.cn/v1/usage');
    expect(evalUrl('https://api.x.cn')).toBe('https://api.x.cn/v1/usage');
    expect(evalUrl('https://api.x.cn/antigravity')).toBe('https://api.x.cn/v1/usage');

    const u = new URL(ccSwitchLink('grok', 'https://api.x.cn', 'sk-a', 'grok-4.7'));
    expect(u.protocol).toBe('ccswitch:');
    expect(u.searchParams.get('app')).toBe('grokbuild');
    expect(u.searchParams.get('endpoint')).toBe('https://api.x.cn/v1');
    expect(u.searchParams.get('usageBaseUrl')).toBe('https://api.x.cn');
    expect(u.searchParams.get('model')).toBe('grok-4.7');

    const oaiV1 = new URL(ccSwitchLink('openai', 'https://api.x.cn/v1/', 'sk-a', 'gpt-6.3-astra'));
    expect(oaiV1.searchParams.get('endpoint')).toBe('https://api.x.cn/v1');
    expect(oaiV1.searchParams.get('usageBaseUrl')).toBe('https://api.x.cn');

    const claude = new URL(ccSwitchLink('anthropic', 'https://api.x.cn', 'sk-a'));
    expect(claude.searchParams.get('model')).toBeNull();
    expect(claude.searchParams.get('usageBaseUrl')).toBeNull();

    const gemini = new URL(ccSwitchLink('gemini', 'https://api.x.cn', 'sk-a'));
    expect(gemini.searchParams.get('app')).toBe('gemini');
    expect(gemini.searchParams.get('endpoint')).toBe('https://api.x.cn');
    expect(gemini.searchParams.get('usageBaseUrl')).toBeNull();
  });
});

describe('status', () => {
  const m = (provider: string, status: string, timeline: string[], latency = 800) => ({
    id: 1,
    provider,
    primary_status: status,
    primary_latency_ms: latency,
    availability_7d: 99,
    timeline: timeline.map((s, i) => ({ status: s, latency_ms: 1, checked_at: `2026-10-13T00:0${9 - i}:00Z` })),
  });

  it('rolls probes up per provider, worst first', () => {
    const rows = byProvider([m('openai', 'operational', ['operational', 'failed']), m('openai', 'degraded', ['operational']), m('anthropic', 'operational', [])], 4);
    expect(rows.map((r) => r.provider)).toEqual(['anthropic', 'openai']);
    const gpt = rows[1];
    expect(gpt.state).toBe('slow');
    expect(gpt.history).toEqual(['unknown', 'unknown', 'down', 'up']);
    expect(gpt.lastChecked).toBe('2026-10-13T00:09:00Z');
    expect(stateOf('error')).toBe('down');
  });
});
