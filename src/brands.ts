import type { LogoId } from './components/Logo';

export interface BrandMeta {
  id: string;
  name: string;
  logo: LogoId | null;
  color: string;
  /** Official price listed in CNY on the relay (read directly as share vs USD). */
  cny?: boolean;
}

/** Canonical display name, icon, accent color and pricing currency for every relay platform. */
export const BRANDS: Record<string, BrandMeta> = {
  anthropic: { id: 'anthropic', name: 'Claude', logo: 'claude', color: '#d97757' },
  openai: { id: 'openai', name: 'GPT', logo: 'openai', color: '#10a37f' },
  gemini: { id: 'gemini', name: 'Gemini', logo: 'gemini', color: '#4285f4' },
  grok: { id: 'grok', name: 'Grok', logo: 'grok', color: '#78716c' },
  deepseek: { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek', color: '#4d6bfe', cny: true },
  zhipu: { id: 'zhipu', name: 'GLM', logo: 'zhipu', color: '#3b82f6', cny: true },
  kimi: { id: 'kimi', name: 'Kimi', logo: 'kimi', color: '#6366f1', cny: true },
  minimax: { id: 'minimax', name: 'MiniMax', logo: 'minimax', color: '#ec4899', cny: true },
  qwen: { id: 'qwen', name: 'Qwen', logo: 'qwen', color: '#7c3aed', cny: true },
  hunyuan: { id: 'hunyuan', name: '混元', logo: 'hunyuan', color: '#0ea5e9', cny: true },
  mimo: { id: 'mimo', name: 'MiMo', logo: 'mimo', color: '#f97316', cny: true },
  antigravity: { id: 'antigravity', name: 'Antigravity', logo: 'antigravity', color: '#8b5cf6' },
};

export const PLATFORM_ORDER = [
  'openai',
  'anthropic',
  'gemini',
  'grok',
  'deepseek',
  'zhipu',
  'kimi',
  'minimax',
  'qwen',
  'hunyuan',
  'mimo',
  'antigravity',
] as const;

export const DISCOUNT_PLATFORMS = [
  'openai',
  'anthropic',
  'gemini',
  'grok',
  'deepseek',
  'zhipu',
  'kimi',
  'minimax',
  'qwen',
] as const;

export function brandOf(platform: string | null | undefined): BrandMeta {
  const key = (platform ?? '').toLowerCase();
  return BRANDS[key] ?? { id: key || 'other', name: platform ?? '', logo: null, color: '#8e8a93' };
}

export interface Vendor {
  id: string;
  name: string;
  logo: LogoId | null;
}

const MODEL_VENDORS: [RegExp, Vendor][] = [
  [/^claude/, { id: 'anthropic', name: 'Claude', logo: 'claude' }],
  [/^(gpt|o\d|codex|chatgpt)/, { id: 'openai', name: 'GPT', logo: 'openai' }],
  [/^(gemini|orchestrator)/, { id: 'gemini', name: 'Gemini', logo: 'gemini' }],
  [/^grok/, { id: 'grok', name: 'Grok', logo: 'grok' }],
  [/^deepseek/, { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' }],
  [/^(glm|chatglm)/, { id: 'zhipu', name: 'GLM', logo: 'zhipu' }],
  [/^(kimi|moonshot)/, { id: 'kimi', name: 'Kimi', logo: 'kimi' }],
  [/^qwen/, { id: 'qwen', name: 'Qwen', logo: 'qwen' }],
  [/^minimax/, { id: 'minimax', name: 'MiniMax', logo: 'minimax' }],
  [/^(hy\d|hunyuan)/, { id: 'hunyuan', name: '混元', logo: 'hunyuan' }],
  [/^mimo/, { id: 'mimo', name: 'MiMo', logo: 'mimo' }],
];

/** Canonical harness icon aligned with Mira's multi-agent switcher. */
export const HARNESS_LOGO_MAP: Record<string, LogoId> = {
  builtin: 'cloudborne',
  claude: 'claude',
  codex: 'openai',
  antigravity: 'antigravity',
  dsh: 'deepseek',
  grok: 'grok',
  kimi: 'kimi',
  pi: 'pi',
  qwen: 'qwen',
  zcode: 'zai',
  opencode: 'opencode',
};

const OTHER_VENDOR: Vendor = { id: 'other', name: '', logo: null };

/** The vendor behind a model id, judged by its name. */
export function vendorOf(model: string): Vendor {
  const m = model.toLowerCase().replace(/^.*\//, '');
  return MODEL_VENDORS.find(([re]) => re.test(m))?.[1] ?? OTHER_VENDOR;
}
