import type { IconName } from './components/Icon';

export type MemoryCloudTheme = 'voice' | 'craft' | 'stack' | 'project' | 'guard' | 'general';

export interface MemoryCloudCategory {
  id: string;
  label: string;
  theme: MemoryCloudTheme;
  icon: IconName;
  count: number;
}

export interface MemoryCloudItem {
  id: string;
  label: string;
  categoryId: string;
  categoryLabel: string;
  theme: MemoryCloudTheme;
  /** Concise single-line friendly summary revealed only when the user clicks a cloudlet. */
  gist: string;
  /** Visual prominence inside the floating cloud layer (3 = focal, 2 = medium, 1 = airy). */
  weight: 1 | 2 | 3;
}

export interface MemoryCloudModel {
  categories: MemoryCloudCategory[];
  items: MemoryCloudItem[];
  totalSignals: number;
}

const META_LIST_KEYS = new Set([
  'os',
  'arch',
  'os / arch',
  'os/arch',
  'shell',
  'tools',
  'tool',
  'stack',
  'tech stack',
  'tech',
  'languages',
  'language',
  'frameworks',
  'recent projects',
  'projects',
  'environment',
  'env',
  '常用工具',
  '工具',
  '常用环境',
  '开发环境',
  '技术栈',
  '常用技术栈',
  '语言',
  '编程语言',
  '框架',
  '近期项目',
  '项目',
  '系统环境',
  '终端',
]);

const KNOWN_TECH_RE =
  /\b(TypeScript|JavaScript|React|Vue|Svelte|Next\.js|Vite|Vitest|Tailwind|Node\.js|Bun|pnpm|npm|yarn|Rust|Cargo|Tauri|Go|Golang|Python|FastAPI|Django|Swift|Kotlin|Java|Docker|Kubernetes|PostgreSQL|Postgres|MySQL|SQLite|Redis|Prisma|GraphQL|Git|GitHub|macOS|Linux|Windows|zsh|bash|fish|Claude|Codex|DeepSeek|Gemini|Grok|MCP|SSH|Nginx)\b/gi;

const CANONICAL_TECH: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  react: 'React',
  vue: 'Vue',
  svelte: 'Svelte',
  'next.js': 'Next.js',
  vite: 'Vite',
  vitest: 'Vitest',
  tailwind: 'Tailwind',
  'node.js': 'Node.js',
  bun: 'Bun',
  pnpm: 'pnpm',
  npm: 'npm',
  yarn: 'yarn',
  rust: 'Rust',
  cargo: 'Cargo',
  tauri: 'Tauri',
  go: 'Go',
  golang: 'Go',
  python: 'Python',
  fastapi: 'FastAPI',
  django: 'Django',
  swift: 'Swift',
  kotlin: 'Kotlin',
  java: 'Java',
  docker: 'Docker',
  kubernetes: 'Kubernetes',
  postgresql: 'PostgreSQL',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  redis: 'Redis',
  prisma: 'Prisma',
  graphql: 'GraphQL',
  git: 'Git',
  github: 'GitHub',
  macos: 'macOS',
  darwin: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
  aarch64: 'Apple Silicon',
  arm64: 'Apple Silicon',
  x86_64: 'x86_64',
  zsh: 'zsh',
  bash: 'bash',
  fish: 'fish',
  claude: 'Claude',
  codex: 'Codex',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  grok: 'Grok',
  mcp: 'MCP',
  ssh: 'SSH',
  nginx: 'Nginx',
};

const STOP_LABELS = new Set([
  '偏好',
  '习惯',
  '说明',
  '备注',
  '其他',
  '注意',
  '默认',
  '规则',
  '要求',
  '建议',
  '总结',
  '概述',
  '简介',
  'notes',
  'note',
  'other',
  'misc',
  'general',
  'rules',
  'default',
  'defaults',
  'summary',
  'none',
  'n/a',
  'not found',
  'not connected',
]);

function cjkVisualWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/.test(ch) ? 1 : 0.54;
  }
  return w;
}

function stripMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateVisual(text: string, maxWidth: number): string {
  const clean = text.trim();
  if (cjkVisualWidth(clean) <= maxWidth) return clean;
  let out = '';
  let w = 0;
  for (const ch of clean) {
    const cw = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/.test(ch) ? 1 : 0.54;
    if (w + cw > maxWidth - 0.6) break;
    out += ch;
    w += cw;
  }
  return `${out.replace(/[\s,，、；;:：\-·]+$/, '')}…`;
}

function makeGist(raw: string): string {
  const plain = stripMarkdown(raw)
    .replace(/^[-*+•]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .trim();
  return truncateVisual(plain, 34);
}

function classifyHeading(heading: string): { theme: MemoryCloudTheme; icon: IconName } {
  const h = heading.toLowerCase();
  if (/沟通|风格|回复|语言|表达|语气|tone|style|reply|voice|comm|language/.test(h)) {
    return { theme: 'voice', icon: 'comment' };
  }
  if (/工作|协作|流程|习惯|方式|节奏|workflow|habit|collab|process|method/.test(h)) {
    return { theme: 'craft', icon: 'sliders' };
  }
  if (/技术|栈|环境|工具|设备|终端|stack|tech|env|tool|setup|hardware/.test(h)) {
    return { theme: 'stack', icon: 'cpu' };
  }
  if (/项目|架构|代码|构建|测试|仓库|约定|project|arch|code|build|test|repo|convention/.test(h)) {
    return { theme: 'project', icon: 'code' };
  }
  if (/边界|禁忌|安全|原则|底线|规范|避坑|guard|rule|safety|avoid|pitfall|limit/.test(h)) {
    return { theme: 'guard', icon: 'shield' };
  }
  return { theme: 'general', icon: 'sparkle' };
}

function normalizeTag(raw: string): string {
  let s = stripMarkdown(raw)
    .replace(/^[「『"'(（【\[]+|[」』"')）】\]]+$/g, '')
    .replace(/^[-*+•·\d.)、\s]+/, '')
    .replace(/[。！？；;：:,，.!?]+$/, '')
    .trim();
  if (!s) return '';
  if (/^\/(?:bin|usr\/bin|opt\/homebrew\/bin)\/[a-z0-9._-]+$/i.test(s)) {
    s = s.split('/').pop() ?? s;
  }
  const canon = CANONICAL_TECH[s.toLowerCase()];
  if (canon) return canon;
  return s;
}

function isUsableTag(tag: string): boolean {
  if (!tag) return false;
  const lower = tag.toLowerCase();
  if (STOP_LABELS.has(lower)) return false;
  if (/^https?:\/\//i.test(tag)) return false;
  if (/^\[redacted/i.test(tag)) return false;
  const w = cjkVisualWidth(tag);
  return w >= 1.5 && w <= 11.5;
}

function condenseClause(clause: string): string {
  let s = normalizeTag(clause);
  if (!s) return '';
  // Strip trailing conditional framing particles ("...时", "...的时候", "...前") cleanly.
  s = s.replace(/(?:的时候|之前|之后|时)$/, '').trim();
  // Strip weak Chinese adverbial lead-ins ("只", "再", "并") so tags read as crisp nouns/phrases.
  s = s.replace(/^(?:只|再|并|且|同时|以及)\s*/, '').trim();
  if (cjkVisualWidth(s) > 9.5) {
    s = s
      .replace(/^(?:用户(?:用|在|平时|日常|习惯|希望|更喜欢)?|默认(?:使用)?|请(?:务必|尽量|优先)?|在|当|如果|遇到|进行|给出|常规任务做到)\s*/, '')
      .replace(/^(?:always\s+|prefer\s+to\s+|prefer\s+|default\s+to\s+|please\s+|user\s+prefers\s+|when\s+)/i, '')
      .replace(/(?:的时候|之前|之后|时)$/, '')
      .trim();
  }
  if (cjkVisualWidth(s) > 9.5) {
    // Take the tightest sub-clause separated by comma/顿号/and if still long.
    const sub = s
      .split(/[，,、；;]|(?:\s+(?:and|or|with|for|to)\s+)/i)
      .map((x) => normalizeTag(x).replace(/(?:的时候|之前|之后|时)$/, '').replace(/^(?:只|再|并)\s*/, '').trim())
      .find((x) => {
        const w = cjkVisualWidth(x);
        return w >= 2 && w <= 9;
      });
    if (sub) return sub;
    return truncateVisual(s, 9);
  }
  return s;
}

interface Candidate {
  label: string;
  gist: string;
  weight: 1 | 2 | 3;
}

function extractLineCandidates(rawLine: string, isUmbrellaParent: boolean): Candidate[] {
  const line = rawLine
    .trim()
    .replace(/^[-*+•]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .trim();
  if (!line || line.length < 2) return [];

  const gist = makeGist(line);
  const out: Candidate[] = [];

  // 1. Explicit `Label：Detail` or `Label: Detail` structure
  const colonMatch = line.match(/^([^:：]{2,32})[:：]\s*(.*)$/);
  if (colonMatch) {
    const rawKey = normalizeTag(colonMatch[1]);
    const rawVal = colonMatch[2].trim();
    const keyLower = rawKey.toLowerCase();

    // Skip umbrella intro sentences like "给出诊断、方案或动手改代码前，先在内部完成闭环：" when sub-items follow.
    if (!rawVal && isUmbrellaParent) {
      return out;
    }

    // Metadata list keys (e.g. "OS / Arch: macos / aarch64", "技术栈：Rust、TypeScript")
    if (META_LIST_KEYS.has(keyLower) && rawVal) {
      const parts = stripMarkdown(rawVal)
        .split(/[、,，|·•;；]+|\s+\/\s+/)
        .map((p) => normalizeTag(p))
        .filter((p) => isUsableTag(p) && !/not found|not connected/i.test(p));
      for (const p of parts.slice(0, 5)) {
        out.push({ label: p, gist, weight: 2 });
      }
      return out;
    }

    // Concise conceptual label before colon (e.g. "全链路核实：亲自顺着真实代码...")
    if (isUsableTag(rawKey)) {
      out.push({
        label: rawKey,
        gist: rawVal ? makeGist(rawVal) : gist,
        weight: 3,
      });
      return out;
    }
  }

  if (isUmbrellaParent) return out;

  // 2. Explicit bold spans (**Concise Rule**) or short inline code (`vitest`)
  const boldRe = /\*\*([^*]{2,26})\*\*/g;
  let m: RegExpExecArray | null;
  while ((m = boldRe.exec(line)) !== null) {
    const tag = normalizeTag(m[1]);
    if (isUsableTag(tag)) {
      out.push({ label: tag, gist, weight: 3 });
    }
  }
  const codeRe = /`([^`\n]{2,24})`/g;
  while ((m = codeRe.exec(line)) !== null) {
    const rawCode = m[1].trim();
    if (!rawCode.includes('/') && !rawCode.includes('\\')) {
      const tag = normalizeTag(rawCode);
      if (isUsableTag(tag)) {
        out.push({ label: tag, gist, weight: 2 });
      }
    }
  }
  if (out.length > 0) return out.slice(0, 3);

  // 3. Prose bullets: pull crisp short clauses first, plus recognized tech terms
  const plain = stripMarkdown(line);
  const sentences = plain
    .split(/[。！？；;.!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sent of sentences) {
    if (out.length >= 2) break;
    const direct = normalizeTag(sent);
    if (isUsableTag(direct) && cjkVisualWidth(direct) <= 9) {
      out.push({ label: direct, gist, weight: out.length === 0 ? 3 : 2 });
      continue;
    }
    // Check concise comma-separated clauses inside a rich Chinese/English sentence
    const clauses = sent
      .split(/[，,]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const pickedFromClauses: string[] = [];
    for (const cl of clauses) {
      const rawClean = normalizeTag(cl);
      // Skip framing clauses like "用户用日常口语简短提问时" or "复盘死结与架构设计时"
      if (/(?:的时候|时|前)$/.test(rawClean) && clauses.length > 1) continue;
      const clean = rawClean.replace(/^(?:只|再|并|且)\s*/, '').trim();
      const w = cjkVisualWidth(clean);
      if (w >= 2.5 && w <= 9 && isUsableTag(clean)) {
        pickedFromClauses.push(clean);
      }
    }
    if (pickedFromClauses.length > 0) {
      for (const p of pickedFromClauses.slice(0, 2 - out.length)) {
        out.push({ label: p, gist, weight: out.length === 0 ? 2 : 1 });
      }
    } else {
      const condensed = condenseClause(sent);
      if (isUsableTag(condensed)) {
        out.push({ label: condensed, gist, weight: out.length === 0 ? 2 : 1 });
      }
    }
  }

  // Supplement with canonical tech keywords if still sparse
  if (out.length < 2) {
    KNOWN_TECH_RE.lastIndex = 0;
    while ((m = KNOWN_TECH_RE.exec(plain)) !== null && out.length < 3) {
      const tag = normalizeTag(m[1]);
      if (isUsableTag(tag)) {
        out.push({ label: tag, gist, weight: 2 });
      }
    }
  }

  return out;
}

/**
 * Deterministically distills Markdown memory into categorized, concise keyword
 * cloudlets for the interactive floating cloud view — never exposing walls of
 * raw prompt prose to the user.
 */
export function extractMemoryCloud(markdown: string, lang: string, maxItems = 15): MemoryCloudModel {
  const isZh = lang.startsWith('zh');
  const trimmed = markdown.trim();
  if (!trimmed) {
    return { categories: [], items: [], totalSignals: 0 };
  }

  const defaultCatLabel = isZh ? '核心偏好' : 'Core Preferences';
  const rawLines = trimmed.split(/\r?\n/);

  interface Section {
    id: string;
    label: string;
    theme: MemoryCloudTheme;
    icon: IconName;
    candidates: Candidate[];
  }

  const sections: Section[] = [];
  let current: Section | null = null;

  const ensureSection = (heading: string): Section => {
    const label = normalizeTag(heading) || defaultCatLabel;
    const existing = sections.find((s) => s.label.toLowerCase() === label.toLowerCase());
    if (existing) return existing;
    const { theme, icon } = classifyHeading(label);
    const created: Section = {
      id: `cat-${sections.length}`,
      label: truncateVisual(label, 10),
      theme,
      icon,
      candidates: [],
    };
    sections.push(created);
    return created;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const t = line.trim();
    if (!t || t.startsWith('```') || /^[-*_]{3,}$/.test(t)) continue;

    const headingMatch = t.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[1].trim();
      // Treat top-level H1 like "# 个人偏好与工作环境" as document title unless no H2 follows.
      const isH1 = /^#\s+/.test(t);
      const hasSubHeadings = rawLines.slice(i + 1).some((l) => /^#{2,4}\s+/.test(l.trim()));
      if (isH1 && hasSubHeadings) continue;
      current = ensureSection(headingText);
      continue;
    }

    if (!current) {
      current = ensureSection(defaultCatLabel);
    }

    const nextNonEmpty = rawLines.slice(i + 1).find((l) => l.trim().length > 0) ?? '';
    const currIndent = line.length - line.trimStart().length;
    const nextIndent = nextNonEmpty.length - nextNonEmpty.trimStart().length;
    const isUmbrellaParent =
      /[:：]\s*$/.test(t) &&
      (nextIndent > currIndent || /^\s*\d+[.)、]\s+/.test(nextNonEmpty));

    const extracted = extractLineCandidates(line, isUmbrellaParent);
    current.candidates.push(...extracted);
  }

  // Deduplicate across sections while balancing representation across categories.
  const seen = new Set<string>();
  const dedupedPerSection = sections
    .map((sec) => {
      const kept: Candidate[] = [];
      for (const c of sec.candidates) {
        const key = c.label.toLowerCase();
        if (seen.has(key)) continue;
        // Skip near-duplicate containment within the same memory set
        let redundant = false;
        for (const prev of seen) {
          if (prev.length >= 3 && key.length >= 3 && (prev.includes(key) || key.includes(prev))) {
            redundant = true;
            break;
          }
        }
        if (redundant) continue;
        seen.add(key);
        kept.push(c);
      }
      return { sec, kept };
    })
    .filter((x) => x.kept.length > 0);

  const totalSignals = dedupedPerSection.reduce((sum, x) => sum + x.kept.length, 0);

  // Round-robin pick so every section stays visible within `maxItems`.
  const pickedBySection = new Map<string, MemoryCloudItem[]>();
  let totalPicked = 0;
  let round = 0;
  while (totalPicked < maxItems) {
    let addedThisRound = false;
    for (const { sec, kept } of dedupedPerSection) {
      if (totalPicked >= maxItems) break;
      const cand = kept[round];
      if (!cand) continue;
      addedThisRound = true;
      const list = pickedBySection.get(sec.id) ?? [];
      list.push({
        id: `${sec.id}-${list.length}-${cand.label}`,
        label: cand.label,
        categoryId: sec.id,
        categoryLabel: sec.label,
        theme: sec.theme,
        gist: cand.gist,
        weight: list.length === 0 ? 3 : cand.weight,
      });
      pickedBySection.set(sec.id, list);
      totalPicked++;
    }
    if (!addedThisRound) break;
    round++;
  }

  const categories: MemoryCloudCategory[] = [];
  const items: MemoryCloudItem[] = [];
  for (const { sec } of dedupedPerSection) {
    const list = pickedBySection.get(sec.id) ?? [];
    if (list.length === 0) continue;
    categories.push({
      id: sec.id,
      label: sec.label,
      theme: sec.theme,
      icon: sec.icon,
      count: list.length,
    });
    items.push(...list);
  }

  return { categories, items, totalSignals };
}

/**
 * Appends a concise user-provided preference note to existing Markdown memory
 * without requiring the user to ever view or edit raw Markdown directly.
 */
export function appendQuickMemoryNote(existing: string, note: string, lang: string): string {
  const clean = note.replace(/\r?\n+/g, ' ').trim();
  if (!clean) return existing;
  const heading = lang.startsWith('zh') ? '## 随手记下' : '## Quick Notes';
  const bullet = `- ${clean}`;
  const trimmed = existing.trim();
  if (!trimmed) {
    return `${heading}\n${bullet}\n`;
  }
  const idx = trimmed.indexOf(heading);
  if (idx !== -1) {
    const afterHead = idx + heading.length;
    const nextSection = trimmed.indexOf('\n## ', afterHead);
    if (nextSection === -1) {
      return `${trimmed}\n${bullet}\n`;
    }
    return `${trimmed.slice(0, nextSection).trimEnd()}\n${bullet}\n\n${trimmed.slice(nextSection + 1)}`;
  }
  return `${trimmed}\n\n${heading}\n${bullet}\n`;
}
