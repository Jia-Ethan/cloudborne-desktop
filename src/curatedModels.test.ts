import { describe, expect, it } from 'vitest';
import {
  canonicalModelLabel,
  curatePlazaModels,
  curateVendorModels,
  groupAllVendorModels,
  groupCuratedModels,
  modelTagOf,
} from './curatedModels';

describe('curatedModels', () => {
  it('formats canonical product names cleanly across all vendors', () => {
    expect(canonicalModelLabel('deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash');
    expect(canonicalModelLabel('deepseek-v4.1-flash-1214', { compact: true })).toBe('V4.1 Flash');
    expect(canonicalModelLabel('deepseek-v4-pro')).toBe('DeepSeek V4 Pro');
    expect(canonicalModelLabel('gpt-6.3-astra')).toBe('GPT-6.3 Astra');
    expect(canonicalModelLabel('gpt-6.3-astra', { compact: true })).toBe('6.3 Astra');
    expect(canonicalModelLabel('gpt-6.2-sol', { compact: true })).toBe('6.2 Sol');
    expect(canonicalModelLabel('claude-opus-5-6')).toBe('Claude Opus 5.6');
    expect(canonicalModelLabel('claude-opus-5-6', { compact: true })).toBe('Opus 5.6');
    expect(canonicalModelLabel('claude-sonnet-5-6', { compact: true })).toBe('Sonnet 5.6');
    expect(canonicalModelLabel('claude-fable-5-2', { compact: true })).toBe('Fable');
    expect(canonicalModelLabel('gemini-helium')).toBe('Gemini Helium');
    expect(canonicalModelLabel('gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(canonicalModelLabel('MiniMax-M4')).toBe('MiniMax M4');
    expect(canonicalModelLabel('MiniMax-M4-Highspeed', { compact: true })).toBe('M4 Highspeed');
    expect(canonicalModelLabel('mimo-v2.6-pro')).toBe('MiMo V2.6 Pro');
    expect(canonicalModelLabel('qwen3.8-max')).toBe('Qwen 3.8 Max');
  });

  it('caps Claude at 3 flagship slots (Opus 5.6, Sonnet 5.6, Fable) and ignores legacy 3.x/4.x noise', () => {
    const noisyClaude = [
      'claude-3-7-sonnet-20250219',
      'claude-opus-4-20250514',
      'claude-opus-4-6',
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-4-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-fable-5-2',
      'claude-haiku-4-5-20251001',
    ];
    expect(curateVendorModels('anthropic', noisyClaude)).toEqual([
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-fable-5-2',
    ]);
  });

  it('deduplicates Gemini thinking-tier variants and picks Helium + 4 Neon', () => {
    const noisyGemini = [
      'gemini-2.5-flash',
      'gemini-3.5-flash',
      'gemini-4-argon',
      'gemini-4-neon-low',
      'gemini-4-neon',
      'gemini-helium-minimal',
      'gemini-helium-high',
      'gemini-helium',
      'gemini-helium-xhigh',
    ];
    expect(curateVendorModels('gemini', noisyGemini)).toEqual([
      'gemini-helium',
      'gemini-4-neon',
    ]);
  });

  it('prioritizes MiniMax M4 preserving exact Relay casing and caps every non-Claude vendor at 2', () => {
    const allOmni = [
      'deepseek-chat',
      'deepseek-v4-flash-0731',
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'gpt-5.4',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gpt-6.3-mini',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'kimi-k2.5',
      'kimi-k3',
      'kimi-k3.1-pro',
      'glm-4.6',
      'glm-5.3-flash',
      'glm-5.3',
      'qwen3.6-plus',
      'qwen3.7-plus',
      'qwen3.8-flash',
      'qwen3.8-max',
      'minimax-m2.7',
      'minimax-m3',
      'MiniMax-M4-Highspeed',
      'MiniMax-M4',
      'mimo-v2.5',
      'mimo-v2.6-flash',
      'mimo-v2.6-pro',
    ];
    const groups = groupCuratedModels(allOmni);
    const byVendor = Object.fromEntries(groups.map((g) => [g.vendorId, g.models]));
    expect(byVendor.deepseek).toEqual(['deepseek-v4.1-flash', 'deepseek-v4-pro']);
    expect(byVendor.openai).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
    expect(byVendor.grok).toEqual(['grok-4.7', 'grok-4.6']);
    expect(byVendor.kimi).toEqual(['kimi-k3.1-pro', 'kimi-k3']);
    expect(byVendor.zhipu).toEqual(['glm-5.3', 'glm-5.3-flash']);
    expect(byVendor.qwen).toEqual(['qwen3.8-max', 'qwen3.8-flash']);
    expect(byVendor.minimax).toEqual(['MiniMax-M4', 'MiniMax-M4-Highspeed']);
    expect(byVendor.mimo).toEqual(['mimo-v2.6-pro', 'mimo-v2.6-flash']);
    expect(modelTagOf('MiniMax-M4')).toBe('flagship');
    expect(modelTagOf('deepseek-v4.1-flash')).toBe('fast');
  });

  it('curates composite Model Plaza groups per vendor without losing multi-vendor representation', () => {
    const liteModels = [
      { name: 'deepseek-v4.1-flash' },
      { name: 'deepseek-v4-flash-0731' },
      { name: 'deepseek-v4-pro' },
      { name: 'kimi-k2.5' },
      { name: 'kimi-k3' },
      { name: 'kimi-k3.1-pro' },
      { name: 'MiniMax-M4' },
      { name: 'minimax-m3' },
      { name: 'minimax-m2.5' },
    ];
    expect(curatePlazaModels(liteModels, 'deepseek').map((m) => m.name)).toEqual([
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'kimi-k3.1-pro',
      'kimi-k3',
      'MiniMax-M4',
      'minimax-m3',
    ]);

    // L2 regression: 2 tier variants of the same family still deduplicate to 1
    expect(
      curatePlazaModels([{ name: 'gemini-helium-high' }, { name: 'gemini-helium-low' }], 'gemini').map(
        (m) => m.name,
      ),
    ).toHaveLength(1);
  });

  it('groupAllVendorModels keeps ALL models grouped by vendor with flagships pinned first and instant search', () => {
    const models = [
      'claude-3-7-sonnet-20250219',
      'claude-opus-4-6',
      'claude-sonnet-5-6',
      'claude-opus-5-6',
      'gpt-5.3-codex',
      'gpt-5.4',
      'gpt-6.3-mini',
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gemini-2.5-pro',
      'gemini-4-carbon',
      'gemini-helium',
      'orchestrator-neon',
    ];
    const groups = groupAllVendorModels(models, { preferredVendor: 'anthropic' });
    expect(groups.map((g) => g.vendorId)).toEqual(['anthropic', 'openai', 'gemini']);
    // Flagships pinned first, but NO models dropped!
    expect(groups[0]!.models).toEqual([
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-opus-4-6',
      'claude-3-7-sonnet-20250219',
    ]);
    expect(groups[1]!.models[0]).toBe('gpt-6.3-astra');
    expect(groups[1]!.models[1]).toBe('gpt-6.2-sol');
    expect(groups[1]!.models).toContain('gpt-5.3-codex');
    expect(groups[1]!.models).toContain('gpt-5.4');
    expect(groups[2]!.models[0]).toBe('gemini-helium');
    expect(groups[2]!.models).toContain('gemini-4-carbon');
    expect(groups[2]!.models).toContain('orchestrator-neon');
    expect(canonicalModelLabel('orchestrator-neon')).toBe('Orchestrator (Neon)');

    // Search matches canonical label, raw ID, and vendor name
    const filtered = groupAllVendorModels(models, { query: '5.3 codex' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.models).toEqual(['gpt-5.3-codex']);

    const byVendorSearch = groupAllVendorModels(models, { query: 'claude' });
    expect(byVendorSearch).toHaveLength(1);
    expect(byVendorSearch[0]!.models).toHaveLength(4);
  });
});
