import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { displayName, errorText, type PublicSettings, type SavedAccount, type User, type UserMembershipInfo } from '../api';
import { LANGS, useI18n } from '../i18n';
import { getTierDisplayName, normalizeTierCode } from '../membership';
import { useTheme, type ThemeMode } from '../theme';
import type { Updater } from '../update';
import { openWebConsole, type WebConsoleTarget } from '../webConsole';
import { Icon } from './Icon';
import { updateLabel } from './UpdateButton';

// Each account keeps its own wash, so the avatars tell accounts apart at a glance.
const WASHES = [
  ['#94b1ff', '#ffafcb', '#ff8d5c'],
  ['#7dd3c0', '#94b1ff', '#b89cff'],
  ['#ffc46b', '#ff8d5c', '#ff6f91'],
  ['#b89cff', '#ff9ad5', '#ffc46b'],
  ['#6fb7ff', '#7dd3c0', '#c6f08a'],
];

export function Avatar({ name, seed = 0, size }: { name: string; seed?: number; size?: 'lg' }) {
  const [a, b, c] = WASHES[Math.abs(seed) % WASHES.length];
  return (
    <span
      className={`avatar ${size === 'lg' ? 'avatar-lg' : ''}`}
      style={{ background: `linear-gradient(150deg, ${a}, ${b} 55%, ${c})` }}
      aria-hidden
    >
      {(Array.from(name.trim())[0] ?? '?').toUpperCase()}
    </span>
  );
}

/**
 * Sidebar footer: avatar and username; clicking opens a glass menu upward
 * with this account, saved accounts, web console shortcuts (billing, security, console),
 * theme, language, updates, about and sign out.
 */
export function AccountMenu({
  user,
  accounts,
  updater,
  membership,
  publicSettings,
  switchingStation = false,
  onToast,
  onAbout,
  onSwitch,
  onRemove,
  onAdd,
  onLogout,
}: {
  user: User;
  accounts: SavedAccount[];
  updater: Updater;
  membership?: UserMembershipInfo | null;
  publicSettings?: PublicSettings | null;
  switchingStation?: boolean;
  onToast?: (message: string) => void;
  onAbout: () => void;
  onSwitch: (a: SavedAccount) => void;
  onRemove: (a: SavedAccount) => void;
  onAdd: () => void;
  onLogout: () => void;
}) {
  const { t, lang, setLang } = useI18n();
  const isZh = lang.startsWith('zh');
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [menuDock, setMenuDock] = useState<'top' | 'side'>('top');
  const [listMaxH, setListMaxH] = useState<number | null>(null);
  const { mode: theme, setMode: setThemeMode } = useTheme();
  const wrap = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { state } = updater;
  const badgeOffer = updateLabel(state, t);
  const menuOffer = updateLabel(state, t, { includeBackgroundDownload: true });

  useLayoutEffect(() => {
    if (!open) {
      setMenuDock('top');
      setListMaxH(null);
      return;
    }
    const measure = () => {
      const wrapEl = wrap.current;
      const menuEl = menuRef.current;
      if (!wrapEl || !menuEl || typeof window === 'undefined') return;
      const anchor = wrapEl.getBoundingClientRect();
      const topSafe = document.documentElement.dataset.glass === 'vibrancy' ? 44 : 12;
      const availAbove = Math.max(0, anchor.top - 8 - topSafe);
      const listEl = listRef.current;
      const listNatural = listEl ? listEl.scrollHeight : 0;
      const fixedHeight = menuEl.offsetHeight - (listEl ? listEl.offsetHeight : 0);
      const minListH = listEl ? Math.min(44, listNatural) : 0;

      if (fixedHeight + minListH + (listEl ? 4 : 0) > availAbove) {
        const sideTopSafe = document.documentElement.dataset.glass === 'vibrancy' ? 32 : 12;
        const availSide = Math.max(0, anchor.bottom - sideTopSafe);
        setMenuDock('side');
        if (listEl) {
          setListMaxH(Math.max(44, Math.min(176, Math.floor(availSide - fixedHeight - 4))));
        } else {
          setListMaxH(null);
        }
        return;
      }

      setMenuDock('top');
      if (listEl) {
        const roomForList = Math.floor(availAbove - fixedHeight - 4);
        if (listNatural > roomForList) {
          setListMaxH(Math.max(44, Math.min(176, roomForList)));
        } else {
          setListMaxH(Math.min(176, listNatural));
        }
      } else {
        setListMaxH(null);
      }
    };
    measure();
    const raf = window.requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
    };
  }, [open, accounts.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(id);
  }, [copied]);

  const others = accounts.filter((a) => a.user_id !== user.id);
  const tierCode = membership?.enabled && membership.eligible ? normalizeTierCode(membership.current_tier.code) : null;
  const isL3 = tierCode === 'L3';

  const checkLabel =
    state.kind === 'checking'
      ? t('update.checking')
      : state.kind === 'latest'
        ? t('update.latest')
        : state.kind === 'error'
          ? t('update.failed')
          : t('menu.checkUpdate');

  function pickTheme(mode: ThemeMode, e: MouseEvent<HTMLButtonElement>) {
    setThemeMode(mode, { x: e.clientX, y: e.clientY });
  }

  async function jumpWeb(target: WebConsoleTarget) {
    if (switchingStation) return;
    setOpen(false);
    try {
      await openWebConsole(target, { publicSettings, user });
    } catch (err) {
      onToast?.(errorText(err, t('common.genericError')));
    }
  }

  return (
    <div ref={wrap} className="relative">
      {open && (
        <div
          ref={menuRef}
          className="menu account-menu"
          data-dock={menuDock}
          role="menu"
          aria-label={t('menu.account')}
        >
          <button
            className="menu-identity"
            title={t('menu.copyEmail')}
            onClick={async () => {
              await navigator.clipboard.writeText(user.email).catch(() => {});
              setCopied(true);
            }}
          >
            <span className="avatar-wrap">
              {isL3 && <span className="avatar-halo-l3" aria-hidden />}
              <Avatar name={displayName(user)} seed={user.id} size="lg" />
            </span>
            <span className="min-w-0 flex-1">
              <b className="block truncate">{displayName(user)}</b>
              <span className="menu-identity-email">{copied ? t('menu.copyEmailDone') : user.email}</span>
            </span>
            <span className={`menu-identity-copy ${copied ? 'copied' : ''}`}>
              <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
            </span>
          </button>

          {others.length > 0 && <span className="menu-label">{t('menu.switchAccount')}</span>}
          {others.length > 0 && (
            <div
              ref={listRef}
              className="menu-account-list"
              style={listMaxH !== null ? ({ maxHeight: `${listMaxH}px` } as CSSProperties) : undefined}
            >
              {others.map((a) => (
                <div key={a.user_id} className="menu-account">
                  <button
                    className="menu-item"
                    role="menuitem"
                    title={a.signed_in || a.has_password ? t('menu.switchTo', { email: a.email }) : t('menu.signInAs', { email: a.email })}
                    onClick={() => {
                      setOpen(false);
                      onSwitch(a);
                    }}
                  >
                    <Avatar name={displayName(a)} seed={a.user_id} />
                    <span className="menu-account-text">
                      <b className="truncate">{displayName(a)}</b>
                      <span className="truncate">{a.email}</span>
                    </span>
                    {!a.signed_in && !a.has_password && <span className="menu-meta">{t('login.needsPassword')}</span>}
                  </button>
                  <button
                    className="menu-account-remove"
                    aria-label={t('menu.removeAccount', { email: a.email })}
                    title={t('menu.removeAccount', { email: a.email })}
                    onClick={() => onRemove(a)}
                  >
                    <Icon name="close" className="size-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onAdd();
            }}
          >
            <Icon name="plus" />
            <span className="flex-1">{t('menu.addAccount')}</span>
          </button>
          <div className="menu-sep" />

          <button className="menu-item" role="menuitem" disabled={switchingStation} onClick={() => void jumpWeb('wallet')}>
            <Icon name="wallet" />
            <span className="flex-1">{t('menu.webBilling')}</span>
            <Icon name="externalLink" className="size-3.5 text-ink-3" />
          </button>

          {!user.managed_by_partner && (
            <button className="menu-item" role="menuitem" disabled={switchingStation} onClick={() => void jumpWeb('packs')}>
              <Icon name="pack" />
              <span className="flex-1">{t('menu.webPacks')}</span>
              <Icon name="externalLink" className="size-3.5 text-ink-3" />
            </button>
          )}

          <button className="menu-item" role="menuitem" disabled={switchingStation} onClick={() => void jumpWeb('profile')}>
            <Icon name="user" />
            <span className="flex-1">{t('menu.webAccount')}</span>
            <Icon name="externalLink" className="size-3.5 text-ink-3" />
          </button>

          <button className="menu-item" role="menuitem" disabled={switchingStation} onClick={() => void jumpWeb('console')}>
            <Icon name="console" />
            <span className="flex-1">{t('menu.console')}</span>
            <Icon name="externalLink" className="size-3.5 text-ink-3" />
          </button>

          <div className="menu-sep" />

          <div className="submenu-wrap">
            <button className="menu-item" role="menuitem" aria-haspopup="menu">
              <Icon name={theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'monitor'} />
              <span className="flex-1">{t('theme.label')}</span>
              <span className="menu-meta">{t(`theme.${theme}`)}</span>
              <Icon name="chevronRight" className="size-3.5 text-ink-3" />
            </button>
            <div className="menu submenu" role="menu">
              {(['system', 'light', 'dark'] as ThemeMode[]).map((m) => (
                <button
                  key={m}
                  className="menu-item"
                  role="menuitemradio"
                  aria-checked={theme === m}
                  onClick={(e) => pickTheme(m, e)}
                >
                  <span className="flex-1">{t(`theme.${m}`)}</span>
                  {theme === m && <Icon name="check" className="size-3.5" />}
                </button>
              ))}
            </div>
          </div>

          <div className="submenu-wrap">
            <button className="menu-item" role="menuitem" aria-haspopup="menu">
              <Icon name="globe" />
              <span className="flex-1">{t('menu.language')}</span>
              <span className="menu-meta">{LANGS.find((l) => l.id === lang)?.name}</span>
              <Icon name="chevronRight" className="size-3.5 text-ink-3" />
            </button>
            <div className="menu submenu" role="menu">
              {LANGS.map((l) => (
                <button key={l.id} className="menu-item" role="menuitemradio" aria-checked={l.id === lang} onClick={() => setLang(l.id)}>
                  <span className="flex-1">{l.name}</span>
                  {l.id === lang && <Icon name="check" className="size-3.5" />}
                </button>
              ))}
            </div>
          </div>

          {menuOffer ? (
            <button
              className="menu-item"
              role="menuitem"
              disabled={state.kind === 'installing' || state.kind === 'downloading'}
              onClick={updater.install}
            >
              <Icon
                name="update"
                className={state.kind === 'installing' || state.kind === 'downloading' ? 'animate-spin' : ''}
              />
              <span className="flex-1">{menuOffer}</span>
              {state.kind !== 'installing' && state.kind !== 'downloading' && <span className="update-dot" />}
            </button>
          ) : (
            <button
              className="menu-item"
              role="menuitem"
              disabled={state.kind === 'checking'}
              title={state.kind === 'error' ? state.message : undefined}
              onClick={updater.check}
            >
              <Icon name="update" className={`size-4 ${state.kind === 'checking' ? 'animate-spin' : ''}`} />
              <span className="flex-1">{checkLabel}</span>
              {updater.current && <span className="menu-meta">v{updater.current}</span>}
            </button>
          )}

          <button
            className="menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onAbout();
            }}
          >
            <Icon name="info" />
            <span className="flex-1">{t('menu.about')}</span>
          </button>

          <div className="menu-sep" />
          <button className="menu-item danger" role="menuitem" onClick={onLogout}>
            <Icon name="logout" />
            <span className="flex-1">{t('menu.logout')}</span>
          </button>
        </div>
      )}

      <button className="account-button" aria-expanded={open} aria-label={t('menu.account')} onClick={() => setOpen((o) => !o)}>
        <span className="avatar-wrap">
          {isL3 && <span className="avatar-halo-l3" aria-hidden />}
          <Avatar name={displayName(user)} seed={user.id} />
        </span>
        <span className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold">{displayName(user)}</span>
        {tierCode && tierCode !== 'L0' && membership && (
          <span className="cb-tier-tag cb-tier-tag--compact" data-tier={tierCode}>
            {isZh ? getTierDisplayName(membership.current_tier, true) : tierCode}
          </span>
        )}
        <Icon name="chevronUpDown" className="size-3.5 text-ink-3" />
        {badgeOffer && <span className="update-dot" />}
      </button>
    </div>
  );
}
