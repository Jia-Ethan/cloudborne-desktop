export const AGENT_SCOPE_IDS = [
  'profile:read',
  'pricing:read',
  'usage:read',
  'billing:read',
  'keys:read',
  'keys:write',
  'keys:delete',
  'settings:write',
  'keys:secret_read',
] as const;

export type AgentScope = (typeof AGENT_SCOPE_IDS)[number];

export type AgentScopePreset = 'readonly' | 'key_manager' | 'custom';
export type PromptLang = 'zh' | 'en';

export interface AgentScopeMeta {
  id: AgentScope;
  group: 'read' | 'write' | 'danger';
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export const AGENT_SCOPES: AgentScopeMeta[] = [
  {
    id: 'profile:read',
    group: 'read',
    labelZh: '账号与余额概览',
    labelEn: 'Profile & Balance',
    descZh: '查看余额、并发、订阅进度、平台配额、公告与预警设置',
    descEn: 'Read balance, concurrency, subscriptions, platform quotas, announcements, and alert settings',
  },
  {
    id: 'pricing:read',
    group: 'read',
    labelZh: '分组、定价与渠道健康',
    labelEn: 'Groups, Pricing & Health',
    descZh: '查看可用分组、专属倍率、模型广场定价与渠道监控状态',
    descEn: 'Read available groups, custom rates, model plaza pricing, and channel health monitors',
  },
  {
    id: 'usage:read',
    group: 'read',
    labelZh: '用量与报错日志',
    labelEn: 'Usage & Error Logs',
    descZh: '查看用量统计、趋势、按模型/按 Key 汇总及报错详情',
    descEn: 'Read usage summaries, trends, per-model/per-key breakdown, and error details',
  },
  {
    id: 'billing:read',
    group: 'read',
    labelZh: '账单与资产只读',
    labelEn: 'Billing & Assets (Read)',
    descZh: '查看充值/订阅订单、兑换历史、流量包余量与返佣概览',
    descEn: 'Read orders, redeem history, token packs, and affiliate summary',
  },
  {
    id: 'keys:read',
    group: 'read',
    labelZh: 'API Key 元数据',
    labelEn: 'API Keys (Masked)',
    descZh: '查看 API Key 列表、分组、限额与 IP 规则（默认掩码隐藏明文）',
    descEn: 'List API keys, groups, quotas, and IP rules (plaintext masked by default)',
  },
  {
    id: 'keys:write',
    group: 'write',
    labelZh: '创建与修改 API Key',
    labelEn: 'Create & Update API Keys',
    descZh: '新建 Key（仅创建时返一次明文）、修改名称/分组/启停/限额/限速/IP 规则',
    descEn: 'Create keys (plaintext shown once), update name, group, status, quota, rate limits, and IP rules',
  },
  {
    id: 'settings:write',
    group: 'write',
    labelZh: '余额预警与公告已读',
    labelEn: 'Alert Settings & Read State',
    descZh: '调整余额不足预警开关/阈值、标记公告已读',
    descEn: 'Update low-balance notification toggle/threshold and mark announcements read',
  },
  {
    id: 'keys:delete',
    group: 'danger',
    labelZh: '删除 API Key',
    labelEn: 'Delete API Keys',
    descZh: '永久删除已有 API Key（建议仅在需要自动化清理时开启）',
    descEn: 'Permanently delete existing API keys (enable only when automated cleanup is needed)',
  },
  {
    id: 'keys:secret_read',
    group: 'danger',
    labelZh: '读取存量 Key 明文',
    labelEn: 'Reveal Existing Key Secrets',
    descZh: '高危：允许 Agent 读取已有 API Key 完整明文，默认关闭；更推荐让 Agent 新建限额专用 Key',
    descEn: 'High risk: lets the agent read full plaintext of existing API keys; prefer creating scoped keys instead',
  },
];

export const READONLY_SCOPES: AgentScope[] = [
  'profile:read',
  'pricing:read',
  'usage:read',
  'billing:read',
  'keys:read',
];

export const KEY_MANAGER_SCOPES: AgentScope[] = [
  ...READONLY_SCOPES,
  'keys:write',
  'settings:write',
];

export function scopesForPreset(preset: Exclude<AgentScopePreset, 'custom'>): AgentScope[] {
  return preset === 'key_manager' ? [...KEY_MANAGER_SCOPES] : [...READONLY_SCOPES];
}

export function detectPreset(scopes: string[]): AgentScopePreset {
  const set = new Set(scopes);
  const sameAs = (target: AgentScope[]) => set.size === target.length && target.every((s) => set.has(s));
  if (sameAs(READONLY_SCOPES)) return 'readonly';
  if (sameAs(KEY_MANAGER_SCOPES)) return 'key_manager';
  return 'custom';
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '') || 'https://api.cloudborne.cn';
}

export function mcpEndpoint(origin: string): string {
  return `${normalizeOrigin(origin)}/api/v1/mcp`;
}

export function openApiEndpoint(origin: string): string {
  return `${normalizeOrigin(origin)}/api/v1/agent/openapi.json`;
}

export function tokenOrPlaceholder(token?: string | null, includePlaintext: boolean = false): string {
  if (!includePlaintext) return '<YOUR_CLOUDBORNE_PAT>';
  const clean = token?.trim();
  return clean ? clean : '<YOUR_CLOUDBORNE_PAT>';
}

export function parseAllowedIps(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function scopeLabel(scope: string, lang: PromptLang): string {
  const meta = AGENT_SCOPES.find((item) => item.id === scope);
  if (!meta) return scope;
  return lang === 'zh' ? meta.labelZh : meta.labelEn;
}

export function describeScopesSummary(scopes: string[], lang: PromptLang): string {
  const preset = detectPreset(scopes);
  const names = scopes.map((s) => `${scopeLabel(s, lang)} (${s})`).join(lang === 'zh' ? '、' : ', ');
  if (lang === 'zh') {
    const prefix =
      preset === 'readonly' ? '只读分析：' : preset === 'key_manager' ? 'Key 管家：' : '自定义权限：';
    return `${prefix}${names || '无'}`;
  }
  const prefix =
    preset === 'readonly' ? 'Read-only Analytics: ' : preset === 'key_manager' ? 'Key Manager: ' : 'Custom scopes: ';
  return `${prefix}${names || 'none'}`;
}

export function buildClaudeCliCommand(origin: string, token?: string | null, includePlaintext: boolean = false): string {
  const t = tokenOrPlaceholder(token, includePlaintext);
  return `claude mcp add --transport http cloudborne ${mcpEndpoint(origin)} --header "Authorization: Bearer ${t}"`;
}

export function buildCodexTomlSnippet(origin: string, token?: string | null, includePlaintext: boolean = false): string {
  const t = tokenOrPlaceholder(token, includePlaintext);
  return [
    '[mcp_servers.cloudborne]',
    `url = "${mcpEndpoint(origin)}"`,
    `http_headers = { Authorization = "Bearer ${t}" }`,
  ].join('\n');
}

export function buildMcpJsonSnippet(origin: string, token?: string | null, includePlaintext: boolean = false): string {
  const t = tokenOrPlaceholder(token, includePlaintext);
  return JSON.stringify(
    {
      mcpServers: {
        cloudborne: {
          type: 'http',
          url: mcpEndpoint(origin),
          headers: {
            Authorization: `Bearer ${t}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpPrompt(
  origin: string,
  scopes: string[],
  lang: PromptLang,
  token?: string | null,
  includePlaintext: boolean = false,
): string {
  const t = tokenOrPlaceholder(token, includePlaintext);
  const endpoint = mcpEndpoint(origin);
  const summary = describeScopesSummary(scopes, lang);
  const hasWrite = scopes.some((s) => s === 'keys:write' || s === 'keys:delete' || s === 'settings:write');
  const hasSecretRead = scopes.includes('keys:secret_read');

  if (lang === 'zh') {
    const rules = [
      '1. 不要在对话、日志、报错截图或代码仓库中明文打印或提交我的令牌。',
      hasWrite
        ? '2. 涉及创建/修改/删除 API Key 或调整余额预警前，必须先列出具体变更内容并向我确认后再执行。'
        : '2. 当前令牌为只读权限，只做查询、对账与排障，不尝试调用写接口。',
    ];
    if (hasSecretRead) {
      rules.push('3. 该令牌包含存量 Key 明文读取权限，除我明确要求写入本地配置外，不要主动读取或输出任何 Key 明文。');
    }
    const placeholderNote =
      t === '<YOUR_CLOUDBORNE_PAT>'
        ? '（请把下方 `<YOUR_CLOUDBORNE_PAT>` 替换成我单独提供或存于本机环境变量中的令牌）'
        : '';
    return [
      `请帮我接入 Cloudborne 中转站的 Remote MCP 服务，用于查看或管理我的账号设置${placeholderNote}：`,
      '- 传输类型：Streamable HTTP',
      `- MCP 地址：${endpoint}`,
      `- 请求头：Authorization: Bearer ${t}`,
      `- 已授权限：${summary}`,
      '',
      '安全要求：',
      ...rules,
      '',
      '接入完成后，请调用 get_account_overview 帮我核对当前余额、并发和活跃订阅，确认连通。',
    ].join('\n');
  }

  const rules = [
    '1. Never print, log, or commit my token in plaintext anywhere.',
    hasWrite
      ? '2. Before creating, updating, or deleting any API key or changing alert settings, show me the exact planned changes and wait for my confirmation.'
      : '2. This token is read-only; use it strictly for inspection, cost analysis, and troubleshooting.',
  ];
  if (hasSecretRead) {
    rules.push('3. This token can reveal existing API key secrets; never inspect or output plaintext keys unless I explicitly ask you to write them into a local config.');
  }
  const placeholderNote =
    t === '<YOUR_CLOUDBORNE_PAT>'
      ? ' (replace `<YOUR_CLOUDBORNE_PAT>` with the token I provide separately or store in an environment variable)'
      : '';
  return [
    `Please connect the Cloudborne Relay Remote MCP server so you can inspect and manage my account settings${placeholderNote}:`,
    '- Transport: Streamable HTTP',
    `- MCP Endpoint: ${endpoint}`,
    `- Header: Authorization: Bearer ${t}`,
    `- Granted scopes: ${summary}`,
    '',
    'Safety rules:',
    ...rules,
    '',
    'Once connected, call `get_account_overview` to verify connectivity and summarize my current balance and subscriptions.',
  ].join('\n');
}

export function buildRestPrompt(
  origin: string,
  scopes: string[],
  lang: PromptLang,
  token?: string | null,
  includePlaintext: boolean = false,
): string {
  const t = tokenOrPlaceholder(token, includePlaintext);
  const base = `${normalizeOrigin(origin)}/api/v1`;
  const schemaUrl = openApiEndpoint(origin);
  const summary = describeScopesSummary(scopes, lang);
  const hasWrite = scopes.some((s) => s === 'keys:write' || s === 'keys:delete' || s === 'settings:write');
  const hasSecretRead = scopes.includes('keys:secret_read');

  if (lang === 'zh') {
    const rules = [
      '1. 不要在对话、日志或提交记录中明文打印我的令牌；调用接口时仅通过 Authorization 请求头发送。',
      '2. 先读取下方 OpenAPI 文档确认可用路径和字段，不要盲猜未列出的管理端、支付、转账或安全接口。',
      hasWrite
        ? '3. 调用 POST/PUT/DELETE 修改 Key 或余额预警前，先列出目标与改动并向我确认。'
        : '3. 当前令牌为只读权限，仅执行 GET 查询与分析。',
    ];
    if (hasSecretRead) {
      rules.push('4. 令牌具备存量 Key 明文读取权限，未经我明确要求不要输出完整 API Key。');
    }
    return [
      '请使用 Cloudborne 中转站的个人访问令牌（PAT）通过 REST API 帮我查看或管理账号设置：',
      `- API Base URL：${base}`,
      `- 鉴权请求头：Authorization: Bearer ${t}`,
      `- 接口文档（按当前权限自动裁剪）：GET ${schemaUrl}`,
      `- 已授权限：${summary}`,
      '',
      '调用与安全要求：',
      ...rules,
      '',
      `请先带上述 Authorization 头请求 GET ${schemaUrl} 了解可用端点，然后请求 GET ${base}/user/profile 核对我的余额并汇报结果。`,
    ].join('\n');
  }

  const rules = [
    '1. Never print, log, or commit my token in plaintext; send it only in the Authorization header.',
    '2. Fetch the scoped OpenAPI document first to see the exact endpoints and parameters available to this token; do not probe unlisted billing, transfer, security, or admin routes.',
    hasWrite
      ? '3. Before calling POST/PUT/DELETE to change API keys or alert settings, present the exact diff and ask for my confirmation.'
      : '3. This token is read-only; perform GET queries and analysis only.',
  ];
  if (hasSecretRead) {
    rules.push('4. This token can reveal existing API key secrets; never output plaintext API keys unless I explicitly ask.');
  }
  return [
    'Please use my Cloudborne Relay Personal Access Token (PAT) via the REST API to inspect or manage my account settings:',
    `- API Base URL: ${base}`,
    `- Auth Header: Authorization: Bearer ${t}`,
    `- Scoped OpenAPI Schema: GET ${schemaUrl}`,
    `- Granted scopes: ${summary}`,
    '',
    'Usage & safety rules:',
    ...rules,
    '',
    `First fetch GET ${schemaUrl} with the Authorization header above to discover allowed endpoints, then call GET ${base}/user/profile to verify connectivity and report my current balance.`,
  ].join('\n');
}
