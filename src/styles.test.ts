import { describe, expect, it } from 'vitest';

interface NodeFsLike {
  readdirSync(path: URL): string[];
  readFileSync(path: URL, encoding: 'utf8'): string;
}

async function loadStylesheets(): Promise<Array<[string, string]>> {
  const modId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ modId)) as NodeFsLike;
  const stylesDir = new URL('./styles/', import.meta.url);
  return fs
    .readdirSync(stylesDir)
    .filter((file) => file.endsWith('.css'))
    .sort()
    .map((file) => [file, fs.readFileSync(new URL(file, stylesDir), 'utf8')]);
}

/**
 * Strip CSS comments and return any class selectors mistakenly nested inside `@keyframes`
 * blocks (which browsers & LightningCSS silently drop).
 */
function findSelectorsInsideKeyframes(css: string): string[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const violations: string[] = [];
  let inKeyframes = false;
  let depth = 0;
  let kfHeader = '';

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!inKeyframes) {
      if (line.startsWith('@keyframes')) {
        inKeyframes = true;
        kfHeader = line;
        depth = (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
      }
      continue;
    }

    if (depth === 1 && line.includes('{')) {
      const selector = line.slice(0, line.indexOf('{')).trim();
      if (selector.includes('.')) {
        violations.push(`${kfHeader} -> ${selector}`);
      }
    }
    depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    if (depth <= 0) {
      inKeyframes = false;
      depth = 0;
    }
  }
  return violations;
}

describe('stylesheet structural invariants', () => {
  it('never nests class selector rules inside @keyframes blocks', async () => {
    const entries = await loadStylesheets();
    expect(entries.length).toBeGreaterThanOrEqual(4);
    const allViolations: string[] = [];
    for (const [file, css] of entries) {
      expect(css.length).toBeGreaterThan(100);
      for (const v of findSelectorsInsideKeyframes(css)) {
        allViolations.push(`${file}: ${v}`);
      }
    }
    expect(allViolations).toEqual([]);
  });

  it('defines critical sidebar balance, account menu, login picker, and usage record rules', async () => {
    const entries = await loadStylesheets();
    const combined = entries.map(([, css]) => css).join('\n');
    expect(combined.length).toBeGreaterThan(50_000);
    for (const selector of [
      '.cb-sidebar-bottom',
      '.cb-sidebar-util-nav',
      '.cb-sidebar-balance',
      '.cb-sidebar-balance-head',
      '.cb-sidebar-balance-body',
      '.cb-sidebar-balance-val',
      '.cb-sidebar-balance-refresh',
      '.cb-sidebar-topup-btn',
      '.account-menu',
      '.menu-identity-email',
      '.menu-account-list',
      '.menu-account',
      '.menu-account-remove',
      '.acct-cards',
      '.login-suggest',
      '.field-eye',
      '.remember',
      '.pager',
      '.user-status',
    ]) {
      expect(combined).toContain(selector);
    }
  });
});
