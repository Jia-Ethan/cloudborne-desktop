import type { SkillInfo } from './agent';

export type BuiltinSlashId = 'plan' | 'review' | 'fix' | 'compact' | 'memory' | 'clear';

export interface SlashMatch {
  start: number;
  end: number;
  query: string;
}

export interface SlashCommandOption {
  id: string;
  kind: 'builtin' | 'skill';
  command: string;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  action?: 'compact' | 'memory' | 'clear';
  skill?: SkillInfo;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandOption[] = [
  {
    id: 'builtin:plan',
    kind: 'builtin',
    command: '/plan',
    titleZh: '先做方案',
    titleEn: 'Plan first',
    descZh: '先深入调研代码与边界，给出分步方案再动手改',
    descEn: 'Inspect the codebase and outline a step-by-step plan before editing',
  },
  {
    id: 'builtin:review',
    kind: 'builtin',
    command: '/review',
    titleZh: '审查变更',
    titleEn: 'Review diff',
    descZh: '审查当前 Git 变更中的逻辑漏洞、安全隐患与边界问题',
    descEn: 'Audit current Git diff for logic bugs, security gaps, and edge cases',
  },
  {
    id: 'builtin:fix',
    kind: 'builtin',
    command: '/fix',
    titleZh: '排障并验证',
    titleEn: 'Debug & verify',
    descZh: '定位根因、最小改动修复，并运行编译与测试闭环验证',
    descEn: 'Find root cause, apply a minimal fix, and verify with build/tests',
  },
  {
    id: 'builtin:compact',
    kind: 'builtin',
    command: '/compact',
    titleZh: '压缩上下文',
    titleEn: 'Compact context',
    descZh: '将较早的对话提炼为结构化摘要，释放上下文窗口',
    descEn: 'Distill older turns into a structured summary to free context space',
    action: 'compact',
  },
  {
    id: 'builtin:memory',
    kind: 'builtin',
    command: '/memory',
    titleZh: '管理记忆',
    titleEn: 'Manage memory',
    descZh: '查看或编辑全局个人记忆与当前项目记忆',
    descEn: 'Inspect or edit global personal memory and project memory',
    action: 'memory',
  },
  {
    id: 'builtin:clear',
    kind: 'builtin',
    command: '/clear',
    titleZh: '开启新任务',
    titleEn: 'New task',
    descZh: '开启一个干净的 Cloudborne Code 会话',
    descEn: 'Start a fresh Cloudborne Code session',
    action: 'clear',
  },
];

/**
 * Detects an active `/command` token at the composer caret (either at the start
 * of the prompt or preceded by whitespace) so the slash command / skills menu
 * can appear without interfering with URLs or filesystem paths like `src/app.ts`.
 */
export function findSlashAtCaret(text: string, caret: number): SlashMatch | null {
  if (caret <= 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  let i = before.length - 1;
  while (i >= 0 && !/\s/.test(before[i])) i--;
  const start = i + 1;
  if (before[start] !== '/') return null;
  // Require start of input or whitespace before `/` (skip paths or multi-slash URLs)
  const token = before.slice(start);
  if (token.includes('/', 1)) return null;
  // Only trigger at the beginning of the prompt or after a newline to avoid mid-sentence `/foo` noise
  if (start > 0 && before[start - 1] !== '\n') return null;
  const query = token.slice(1);
  if (/\s/.test(query)) return null;
  return { start, end: caret, query };
}

export function buildSlashOptions(
  skills: readonly SkillInfo[],
  query: string,
  options?: { hasSession?: boolean },
): SlashCommandOption[] {
  const q = query.trim().toLowerCase();
  const builtins = BUILTIN_SLASH_COMMANDS.filter((cmd) => {
    if (cmd.action === 'compact' && !options?.hasSession) return false;
    return true;
  });

  const skillItems: SlashCommandOption[] = skills.map((s) => ({
    id: `skill:${s.id}`,
    kind: 'skill',
    command: `/${s.name}`,
    titleZh: s.name,
    titleEn: s.name,
    descZh: s.description_zh?.trim() || s.description,
    descEn: s.description,
    skill: s,
  }));

  const all = [...builtins, ...skillItems];
  if (!q) return all;

  return all
    .map((opt) => {
      const cmd = opt.command.slice(1).toLowerCase();
      const haystack = `${cmd} ${opt.titleZh} ${opt.titleEn} ${opt.descZh} ${opt.descEn}`.toLowerCase();
      if (!haystack.includes(q)) return null;
      const score = cmd === q ? 0 : cmd.startsWith(q) ? 1 : cmd.includes(q) ? 2 : 3;
      return { opt, score };
    })
    .filter((x): x is { opt: SlashCommandOption; score: number } => x !== null)
    .sort((a, b) => a.score - b.score || a.opt.command.localeCompare(b.opt.command))
    .map((x) => x.opt);
}

/**
 * Expands a leading built-in workflow slash command (`/plan ...`, `/review`, `/fix ...`)
 * or a discovered skill invocation (`/<skill-name> ...`) into a structured prompt
 * before sending to the agent, so even weaker models execute the exact workflow.
 */
export function expandSlashPrompt(
  rawPrompt: string,
  skills: readonly SkillInfo[],
  lang: string,
): { prompt: string; matchedCommand: string | null } {
  const trimmed = rawPrompt.trim();
  if (!trimmed.startsWith('/')) return { prompt: rawPrompt, matchedCommand: null };
  const match = trimmed.match(/^\/([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { prompt: rawPrompt, matchedCommand: null };
  const name = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();
  const isZh = lang.startsWith('zh');

  if (name === 'plan') {
    const body = rest || (isZh ? '当前目标' : 'the current goal');
    const prompt = isZh
      ? `请进入【先规划模式】：先充分阅读相关代码与上下文，梳理架构边界、关键风险与分步实施计划（用 todo_write 或清晰清单列出），在我确认方案前先不要直接修改文件。\n\n任务：${body}`
      : `Enter planning mode first: thoroughly inspect relevant files, map key boundaries and risks, and present a crisp step-by-step plan before editing any files.\n\nTask: ${body}`;
    return { prompt, matchedCommand: '/plan' };
  }

  if (name === 'review') {
    const focus = rest ? (isZh ? `\n重点关注：${rest}` : `\nFocus areas: ${rest}`) : '';
    const prompt = isZh
      ? `请对当前工作区的 Git 变更进行严格代码审查（先查看 git status 与 git diff，必要时读取周边上下文），按严重程度列出真实存在的逻辑 Bug、安全隐患、并发竞态与边界回归，并给出最小修复建议。${focus}`
      : `Perform a thorough code review of the current workspace Git diff (inspect git status, git diff, and surrounding context). Report concrete logic bugs, security issues, race conditions, and edge-case regressions ordered by severity, with minimal fix suggestions.${focus}`;
    return { prompt, matchedCommand: '/review' };
  }

  if (name === 'fix') {
    const issue = rest || (isZh ? '检查当前工作区最近的报错或失败测试' : 'inspect recent errors or failing tests in this workspace');
    const prompt = isZh
      ? `请定位以下问题的真实根因，不要猜测或打表面补丁；阅读相关文件并用最小改动修复后，运行对应的编译/类型检查/测试命令完成闭环验证。\n\n问题：${issue}`
      : `Diagnose the true root cause of the issue below (inspect real files/logs instead of guessing), apply the minimal clean fix, and run the relevant build/typecheck/test verification loop.\n\nIssue: ${issue}`;
    return { prompt, matchedCommand: '/fix' };
  }

  const matchedSkill = skills.find((s) => s.name.toLowerCase() === name);
  if (matchedSkill) {
    const tail = rest
      ? isZh
        ? `\n\n用户具体需求：${rest}`
        : `\n\nUser request: ${rest}`
      : '';
    const prompt = isZh
      ? `请先使用 read_skill 工具读取技能 "${matchedSkill.name}" 的完整说明，并严格按该技能的流程执行。${tail}`
      : `First call read_skill for "${matchedSkill.name}" and follow its instructions carefully.${tail}`;
    return { prompt, matchedCommand: `/${matchedSkill.name}` };
  }

  return { prompt: rawPrompt, matchedCommand: null };
}
