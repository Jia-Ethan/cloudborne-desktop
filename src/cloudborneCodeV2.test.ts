import { describe, expect, it } from 'vitest';
import { applyEvent, EFFORTS, normalizeEffort, type AgentModels, type Session, type SkillInfo, type Turn } from './agent';
import { latestStepsOf } from './components/LiveStepsBar';
import { v2En, v2Zh } from './locales/v2';
import { buildSlashOptions, expandSlashPrompt, findSlashAtCaret } from './slashCommands';
import { findTranscriptMatches } from './transcriptSearch';
import { normalizePermissionMode, resolveCatalogModel } from './useAgent';
import { DREAM_IDLE_COOLDOWN_MS, shouldTriggerDreamNow } from './useDreamMode';

const CATALOG: AgentModels = {
  models: ['deepseek-v4.1-flash', 'claude-sonnet-5-6', 'gpt-6.3-astra'],
  all_models: ['deepseek-v4.1-flash', 'claude-sonnet-5-6', 'gpt-6.3-astra', 'claude-opus-4-6'],
  default: 'deepseek-v4.1-flash',
};

describe('model persistence (resolveCatalogModel)', () => {
  it('keeps existing catalog default when the user has never explicitly chosen a model', () => {
    expect(
      resolveCatalogModel({
        catalog: CATALOG,
        saved: null,
        current: '',
        isNewTask: true,
      }),
    ).toBe('deepseek-v4.1-flash');
  });

  it('remembers user last model across restarts and new tasks even after viewing an older session', () => {
    // User chose claude-sonnet-5-6 previously, then opened an older session using deepseek-v4.1-flash.
    expect(
      resolveCatalogModel({
        catalog: CATALOG,
        sessionPreferred: 'deepseek-v4.1-flash',
        sessionMatches: true,
        saved: 'claude-sonnet-5-6',
        current: 'claude-sonnet-5-6',
        isNewTask: false,
      }),
    ).toBe('deepseek-v4.1-flash');

    // Now user clicks New Task -> must restore saved model (`claude-sonnet-5-6`), not `current` from old session!
    expect(
      resolveCatalogModel({
        catalog: CATALOG,
        saved: 'claude-sonnet-5-6',
        current: 'deepseek-v4.1-flash',
        isNewTask: true,
      }),
    ).toBe('claude-sonnet-5-6');
  });

  it('falls back cleanly to catalog default when the remembered model is no longer served', () => {
    expect(
      resolveCatalogModel({
        catalog: CATALOG,
        saved: 'retired-model-x',
        current: '',
        isNewTask: true,
      }),
    ).toBe('deepseek-v4.1-flash');
  });

  it('accepts remembered legacy models still present in all_models', () => {
    expect(
      resolveCatalogModel({
        catalog: CATALOG,
        saved: 'claude-opus-4-6',
        current: '',
        isNewTask: true,
      }),
    ).toBe('claude-opus-4-6');
  });
});

describe('permission mode normalization', () => {
  it('defaults to workspace and accepts only valid tiers', () => {
    expect(normalizePermissionMode(undefined)).toBe('workspace');
    expect(normalizePermissionMode(null)).toBe('workspace');
    expect(normalizePermissionMode('invalid')).toBe('workspace');
    expect(normalizePermissionMode('ask')).toBe('ask');
    expect(normalizePermissionMode('workspace')).toBe('workspace');
    expect(normalizePermissionMode('full')).toBe('full');
  });
});

describe('slash commands & discovered skills', () => {
  const skills: SkillInfo[] = [
    {
      id: 'project:deploy',
      name: 'deploy-check',
      description: 'Run deployment preflight checklist',
      description_zh: '执行上线前检查清单',
      source: 'project',
      path: '/repo/.cloudborne/skills/deploy-check/SKILL.md',
    },
    {
      id: 'claude:pdf',
      name: 'pdf-tools',
      description: 'Extract tables from PDF files',
      source: 'claude',
      path: '/Users/demo/.claude/skills/pdf-tools/SKILL.md',
    },
  ];

  it('detects leading slash tokens while ignoring file paths and URLs', () => {
    expect(findSlashAtCaret('/pl', 3)).toEqual({ start: 0, end: 3, query: 'pl' });
    expect(findSlashAtCaret('hello\n/rev', 10)).toEqual({ start: 6, end: 10, query: 'rev' });
    expect(findSlashAtCaret('check src/app.ts', 16)).toBeNull();
    expect(findSlashAtCaret('https://example.com/path', 24)).toBeNull();
    expect(findSlashAtCaret('/a/b', 4)).toBeNull();
  });

  it('filters built-in commands and discovered skills and gates /compact on active sessions', () => {
    const noSession = buildSlashOptions(skills, '', { hasSession: false });
    expect(noSession.some((x) => x.command === '/compact')).toBe(false);
    expect(noSession.some((x) => x.command === '/deploy-check')).toBe(true);

    const withSession = buildSlashOptions(skills, 'com', { hasSession: true });
    expect(withSession.map((x) => x.command)).toEqual(['/compact']);

    const skillSearch = buildSlashOptions(skills, 'pdf', { hasSession: true });
    expect(skillSearch.map((x) => x.command)).toEqual(['/pdf-tools']);
  });

  it('expands built-in workflow commands and skill invocations cleanly', () => {
    const plan = expandSlashPrompt('/plan 重构鉴权模块', skills, 'zh-CN');
    expect(plan.matchedCommand).toBe('/plan');
    expect(plan.prompt).toContain('先规划模式');
    expect(plan.prompt).toContain('重构鉴权模块');

    const skill = expandSlashPrompt('/deploy-check production', skills, 'en');
    expect(skill.matchedCommand).toBe('/deploy-check');
    expect(skill.prompt).toContain('read_skill');
    expect(skill.prompt).toContain('deploy-check');
    expect(skill.prompt).toContain('production');

    const plain = expandSlashPrompt('normal question', skills, 'zh-CN');
    expect(plain).toEqual({ prompt: 'normal question', matchedCommand: null });
  });
});

describe('live steps & new transcript item types', () => {
  it('extracts latest todo_list steps and applies subagent/memory/web_search events', () => {
    let turn: Turn = { prompt: 'audit', images: [], items: [], status: 'running' };
    turn = applyEvent(turn, {
      type: 'item',
      item: {
        id: 'sub-1',
        type: 'subagent',
        role: 'explore',
        task: 'Inspect auth middleware',
        status: 'in_progress',
      },
    });
    expect(turn.activity?.phase).toBe('exploring');
    expect(turn.activity?.tool).toBe('subagent');

    turn = applyEvent(turn, {
      type: 'item',
      item: {
        id: 'sub-1',
        type: 'subagent',
        role: 'explore',
        task: 'Inspect auth middleware',
        status: 'completed',
        summary: 'Found token validation in auth.rs',
      },
    });
    turn = applyEvent(turn, {
      type: 'item',
      item: {
        id: 'plan-1',
        type: 'todo_list',
        items: [
          { text: 'Inspect auth', completed: true },
          { text: 'Add tests', completed: false },
        ],
      },
    });
    turn = applyEvent(turn, {
      type: 'item',
      item: {
        id: 'web-1',
        type: 'web_search',
        query: 'tauri v2 csp',
        results: [{ title: 'Tauri Security', url: 'https://v2.tauri.app', snippet: 'CSP guide' }],
      },
    });

    const session: Session = {
      id: 's1',
      title: 'Audit',
      updated_at: 1,
      turns: [turn],
    };
    expect(latestStepsOf(session)).toEqual([
      { text: 'Inspect auth', completed: true },
      { text: 'Add tests', completed: false },
    ]);
    expect(findTranscriptMatches(session, 'auth.rs')).toHaveLength(1);
    expect(findTranscriptMatches(session, 'CSP guide')).toHaveLength(1);
  });
});

describe('7-tier fine-grained reasoning effort ladder', () => {
  it('exposes the ordered 7-tier effort ladder and normalizes legacy/invalid values safely', () => {
    expect(EFFORTS).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    for (const tier of EFFORTS) {
      expect(normalizeEffort(tier)).toBe(tier);
      expect(v2Zh[`effort.desc.${tier}`]).toBeTruthy();
      expect(v2En[`effort.desc.${tier}`]).toBeTruthy();
    }
    expect(normalizeEffort(undefined)).toBe('medium');
    expect(normalizeEffort(null)).toBe('medium');
    expect(normalizeEffort('')).toBe('medium');
    expect(normalizeEffort('bogus')).toBe('medium');
  });
});

describe('dream mode idle trigger gate', () => {
  const base = {
    enabled: true,
    due: true,
    busy: false,
    running: false,
    hasScope: true,
    msSinceLastActivity: DREAM_IDLE_COOLDOWN_MS,
    msSinceLastFailure: null,
  };

  it('triggers only when enabled, due, signed in, idle past cooldown, and not backed off', () => {
    expect(shouldTriggerDreamNow(base)).toBe(true);
    expect(shouldTriggerDreamNow({ ...base, enabled: false })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, due: false })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, busy: true })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, running: true })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, hasScope: false })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, msSinceLastActivity: DREAM_IDLE_COOLDOWN_MS - 1 })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, msSinceLastFailure: 60_000 })).toBe(false);
    expect(shouldTriggerDreamNow({ ...base, msSinceLastFailure: 31 * 60 * 1000 })).toBe(true);
  });

  it('keeps bilingual v2 memory & effort localization keys complete', () => {
    const zhKeys = Object.keys(v2Zh).sort();
    const enKeys = Object.keys(v2En).sort();
    expect(enKeys).toEqual(zhKeys);
  });
});
