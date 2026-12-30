import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import nginx from 'highlight.js/lib/languages/nginx';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('csharp', csharp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('go', go);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('nginx', nginx);
hljs.registerLanguage('php', php);
hljs.registerLanguage('plaintext', plaintext);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('python', python);
hljs.registerLanguage('ruby', ruby);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('scss', scss);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('swift', swift);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

const ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  py3: 'python',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  console: 'bash',
  ps1: 'powershell',
  pwsh: 'powershell',
  yml: 'yaml',
  toml: 'ini',
  md: 'markdown',
  mdx: 'markdown',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  cs: 'csharp',
  'c#': 'csharp',
  golang: 'go',
  rb: 'ruby',
  kt: 'kotlin',
  kts: 'kotlin',
  docker: 'dockerfile',
  jsonc: 'json',
  json5: 'json',
  patch: 'diff',
  txt: 'plaintext',
  text: 'plaintext',
  plain: 'plaintext',
};

const DISPLAY_LABELS: Record<string, string> = {
  typescript: 'TypeScript',
  tsx: 'TSX',
  ts: 'TypeScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  js: 'JavaScript',
  rust: 'Rust',
  rs: 'Rust',
  python: 'Python',
  py: 'Python',
  go: 'Go',
  bash: 'Bash',
  sh: 'Shell',
  zsh: 'Zsh',
  shell: 'Shell',
  powershell: 'PowerShell',
  ps1: 'PowerShell',
  json: 'JSON',
  jsonc: 'JSONC',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  css: 'CSS',
  scss: 'SCSS',
  html: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  vue: 'Vue',
  svelte: 'Svelte',
  sql: 'SQL',
  markdown: 'Markdown',
  md: 'Markdown',
  diff: 'Diff',
  patch: 'Diff',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  java: 'Java',
  swift: 'Swift',
  kotlin: 'Kotlin',
  ruby: 'Ruby',
  php: 'PHP',
  dockerfile: 'Dockerfile',
  nginx: 'Nginx',
  plaintext: 'Text',
  text: 'Text',
};

const MAX_HIGHLIGHT_CHARS = 80_000;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function resolveLanguage(raw?: string | null): { hljsLang: string | null; label: string } {
  if (!raw) return { hljsLang: null, label: '' };
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/^language-/, '')
    .split(/\s+/)[0];
  if (!clean) return { hljsLang: null, label: '' };
  const mapped = ALIASES[clean] ?? clean;
  const supported = hljs.getLanguage(mapped) ? mapped : null;
  const label = DISPLAY_LABELS[clean] ?? DISPLAY_LABELS[mapped] ?? clean.toUpperCase();
  return { hljsLang: supported, label };
}

export function highlightCode(code: string, rawLang?: string | null): {
  html: string;
  language: string | null;
  label: string;
} {
  const { hljsLang, label } = resolveLanguage(rawLang);
  if (!code || code.length > MAX_HIGHLIGHT_CHARS || !hljsLang || hljsLang === 'plaintext') {
    return {
      html: escapeHtml(code),
      language: hljsLang,
      label,
    };
  }
  try {
    const res = hljs.highlight(code, { language: hljsLang, ignoreIllegals: true });
    return {
      html: res.value,
      language: hljsLang,
      label,
    };
  } catch {
    return {
      html: escapeHtml(code),
      language: null,
      label,
    };
  }
}
