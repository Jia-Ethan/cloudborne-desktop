import { describe, expect, it } from 'vitest';
import {
  buildClaudeCliCommand,
  buildCodexTomlSnippet,
  buildMcpJsonSnippet,
  buildMcpPrompt,
  buildRestPrompt,
  detectPreset,
  KEY_MANAGER_SCOPES,
  mcpEndpoint,
  openApiEndpoint,
  parseAllowedIps,
  READONLY_SCOPES,
  scopesForPreset,
} from './agentAccess';

describe('agentAccess helpers', () => {
  it('detects readonly, key_manager, and custom presets accurately', () => {
    expect(detectPreset(scopesForPreset('readonly'))).toBe('readonly');
    expect(detectPreset(scopesForPreset('key_manager'))).toBe('key_manager');
    expect(detectPreset([...READONLY_SCOPES, 'keys:secret_read'])).toBe('custom');
    expect(detectPreset(['profile:read'])).toBe('custom');
  });

  it('normalizes origin and builds MCP / OpenAPI endpoints', () => {
    expect(mcpEndpoint('https://api.cloudborne.cn/')).toBe('https://api.cloudborne.cn/api/v1/mcp');
    expect(openApiEndpoint('https://cn.cloudborne.cn///')).toBe('https://cn.cloudborne.cn/api/v1/agent/openapi.json');
  });

  it('generates client snippets using placeholder by default and plaintext only when explicitly opted in', () => {
    const cli = buildClaudeCliCommand('https://api.cloudborne.cn', 'cb_pat_example');
    expect(cli).toContain('https://api.cloudborne.cn/api/v1/mcp');
    expect(cli).toContain('Bearer <YOUR_CLOUDBORNE_PAT>');
    expect(cli).not.toContain('cb_pat_example');

    const toml = buildCodexTomlSnippet('https://api.cloudborne.cn', 'cb_pat_example', true);
    expect(toml).toContain('[mcp_servers.cloudborne]');
    expect(toml).toContain('Authorization = "Bearer cb_pat_example"');

    const json = JSON.parse(buildMcpJsonSnippet('https://api.cloudborne.cn', 'cb_pat_example', true));
    expect(json.mcpServers.cloudborne.type).toBe('http');
    expect(json.mcpServers.cloudborne.url).toBe('https://api.cloudborne.cn/api/v1/mcp');
    expect(json.mcpServers.cloudborne.headers.Authorization).toBe('Bearer cb_pat_example');
  });

  it('builds Chinese and English MCP and REST prompts safely by default and with explicit plaintext opt-in', () => {
    const zhSafe = buildMcpPrompt('https://api.cloudborne.cn', READONLY_SCOPES, 'zh', 'cb_pat_123');
    expect(zhSafe).toContain('Streamable HTTP');
    expect(zhSafe).toContain('<YOUR_CLOUDBORNE_PAT>');
    expect(zhSafe).not.toContain('cb_pat_123');
    expect(zhSafe).toContain('只读分析');
    expect(zhSafe).toContain('get_account_overview');

    const enWrite = buildMcpPrompt('https://api.cloudborne.cn', [...KEY_MANAGER_SCOPES, 'keys:secret_read'], 'en', 'cb_pat_123', true);
    expect(enWrite).toContain('Bearer cb_pat_123');
    expect(enWrite).toContain('wait for my confirmation');
    expect(enWrite).toContain('reveal existing API key secrets');

    const zhRest = buildRestPrompt('https://api.cloudborne.cn', READONLY_SCOPES, 'zh', 'cb_pat_xyz');
    expect(zhRest).toContain('/api/v1/agent/openapi.json');
    expect(zhRest).toContain('<YOUR_CLOUDBORNE_PAT>');
    expect(zhRest).not.toContain('cb_pat_xyz');

    const enRest = buildRestPrompt('https://api.cloudborne.cn', KEY_MANAGER_SCOPES, 'en', 'cb_pat_xyz', true);
    expect(enRest).toContain('Bearer cb_pat_xyz');
    expect(enRest).toContain('present the exact diff');
  });

  it('parses IP and CIDR lists separated by newlines, commas, or semicolons', () => {
    expect(parseAllowedIps('1.2.3.4/32, 10.0.0.1\n; 2001:db8::/32 ')).toEqual([
      '1.2.3.4/32',
      '10.0.0.1',
      '2001:db8::/32',
    ]);
  });
});
