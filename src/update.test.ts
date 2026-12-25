import { describe, expect, it } from 'vitest';
import { updateLabel } from './components/UpdateButton';
import type { T } from './i18n';
import {
  ACTIVE_INTERACTION_COOLDOWN_MS,
  AUTO_UPDATE_KEY,
  acquireAutoUpdateBlocker,
  getAutoUpdateBlockerCount,
  loadAutoUpdatePref,
  saveAutoUpdatePref,
  shouldAutoInstallNow,
} from './update';

const stubT: T = (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}`;

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('auto-update preference, blocker registry & idle decision gate', () => {
  it('defaults to enabled when unset and persists explicit toggles', () => {
    const store = createMemoryStorage();
    expect(loadAutoUpdatePref(store)).toBe(true);

    saveAutoUpdatePref(false, store);
    expect(store.getItem(AUTO_UPDATE_KEY)).toBe('0');
    expect(loadAutoUpdatePref(store)).toBe(false);

    saveAutoUpdatePref(true, store);
    expect(store.getItem(AUTO_UPDATE_KEY)).toBe('1');
    expect(loadAutoUpdatePref(store)).toBe(true);
  });

  it('auto-installs immediately on untouched startup once verified bytes are staged and idle', () => {
    expect(
      shouldAutoInstallNow({
        autoUpdate: true,
        ready: true,
        busy: false,
        hadActivitySinceMount: false,
        msSinceLastActivity: 0,
      }),
    ).toBe(true);
  });

  it('defers auto-install whenever agent tasks, unsaved inspector edits, or TOTP modals make the app busy', () => {
    expect(
      shouldAutoInstallNow({
        autoUpdate: true,
        ready: true,
        busy: true,
        hadActivitySinceMount: false,
        msSinceLastActivity: 120_000,
      }),
    ).toBe(false);
  });

  it('halts automatic retry loops after an automatic install failure for the same version (M-01)', () => {
    expect(
      shouldAutoInstallNow({
        autoUpdate: true,
        ready: true,
        busy: false,
        autoFailed: true,
        hadActivitySinceMount: false,
        msSinceLastActivity: 120_000,
      }),
    ).toBe(false);
  });

  it('never auto-installs when autoUpdate is turned off', () => {
    expect(
      shouldAutoInstallNow({
        autoUpdate: false,
        ready: true,
        busy: false,
        hadActivitySinceMount: false,
        msSinceLastActivity: 120_000,
      }),
    ).toBe(false);
  });

  it('waits for cooldown after user interaction or completed work so fresh replies are never cut off (M-03)', () => {
    expect(
      shouldAutoInstallNow({
        autoUpdate: true,
        ready: true,
        busy: false,
        hadActivitySinceMount: true,
        msSinceLastActivity: ACTIVE_INTERACTION_COOLDOWN_MS - 1,
      }),
    ).toBe(false);

    expect(
      shouldAutoInstallNow({
        autoUpdate: true,
        ready: true,
        busy: false,
        hadActivitySinceMount: true,
        msSinceLastActivity: ACTIVE_INTERACTION_COOLDOWN_MS,
      }),
    ).toBe(true);
  });

  it('counts and idempotently releases auto-update blockers across Inspector and TOTP modals (H-01 / M-05)', () => {
    expect(getAutoUpdateBlockerCount()).toBe(0);
    const releaseInspector = acquireAutoUpdateBlocker();
    const releaseTotp = acquireAutoUpdateBlocker();
    expect(getAutoUpdateBlockerCount()).toBe(2);

    releaseInspector();
    releaseInspector(); // idempotent double-release guard
    expect(getAutoUpdateBlockerCount()).toBe(1);

    releaseTotp();
    expect(getAutoUpdateBlockerCount()).toBe(0);
  });

  it('formats actionable update pills while keeping silent background downloads unobtrusive', () => {
    expect(updateLabel({ kind: 'downloading', version: '2.0.4', percent: 45, background: true }, stubT)).toBeNull();
    expect(
      updateLabel(
        { kind: 'downloading', version: '2.0.4', percent: 45, background: true },
        stubT,
        { includeBackgroundDownload: true },
      ),
    ).toBe('update.downloadingPct{"pct":45}');
    expect(updateLabel({ kind: 'ready', version: '2.0.4' }, stubT)).toBe('update.restartToUpdate{"version":"2.0.4"}');
    expect(updateLabel({ kind: 'available', version: '2.0.4' }, stubT)).toBe('menu.updateTo{"version":"2.0.4"}');
    expect(updateLabel({ kind: 'installing', version: '2.0.4', percent: 100 }, stubT)).toBe('update.installing');
  });
});
