import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

export type FloatingPlacement = 'top-start' | 'bottom-start';

export interface AnchorBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface ViewportBox {
  width: number;
  height: number;
}

export interface FloatingLayoutOptions {
  preferredPlacement?: FloatingPlacement;
  desiredMaxHeight?: number;
  menuWidth?: number;
  gap?: number;
  topSafe?: number;
  bottomSafe?: number;
  sideSafe?: number;
  minFlipHeight?: number;
}

export interface FloatingLayout {
  side: 'top' | 'bottom';
  left: number;
  top: number | null;
  bottom: number | null;
  maxHeight: number;
}

const MIN_MENU_HEIGHT = 136;

/**
 * Pure viewport-collision layout solver for anchored popovers.
 * Prevents clipping inside overflow-hidden/auto panes, keeps clear of the
 * top window drag strip / toolbar, flips direction when the preferred side
 * lacks room, and clamps width/left inside the viewport.
 */
export function computeFloatingMenuLayout(
  anchor: AnchorBox,
  viewport: ViewportBox,
  opts: FloatingLayoutOptions = {},
): FloatingLayout {
  const {
    preferredPlacement = 'top-start',
    desiredMaxHeight = 420,
    menuWidth = 240,
    gap = 8,
    topSafe = 36,
    bottomSafe = 12,
    sideSafe = 12,
    minFlipHeight = 220,
  } = opts;

  const spaceAbove = Math.max(0, anchor.top - gap - topSafe);
  const effectiveDownTop = Math.max(topSafe, anchor.bottom + gap);
  const spaceBelow = Math.max(0, viewport.height - effectiveDownTop - bottomSafe);

  let side: 'top' | 'bottom' = preferredPlacement === 'top-start' ? 'top' : 'bottom';
  if (side === 'top' && spaceAbove < minFlipHeight && spaceBelow > spaceAbove) {
    side = 'bottom';
  } else if (side === 'bottom' && spaceBelow < minFlipHeight && spaceAbove > spaceBelow) {
    side = 'top';
  }

  const rawAvail = side === 'top' ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(
    Math.min(MIN_MENU_HEIGHT, Math.max(spaceAbove, spaceBelow, MIN_MENU_HEIGHT)),
    Math.min(desiredMaxHeight, Math.floor(rawAvail)),
  );

  const maxLeft = Math.max(sideSafe, viewport.width - menuWidth - sideSafe);
  const left = Math.round(Math.max(sideSafe, Math.min(anchor.left, maxLeft)));

  if (side === 'top') {
    return {
      side: 'top',
      left,
      top: null,
      bottom: Math.round(Math.max(bottomSafe, viewport.height - anchor.top + gap)),
      maxHeight,
    };
  }

  return {
    side: 'bottom',
    left,
    top: Math.round(effectiveDownTop),
    bottom: null,
    maxHeight,
  };
}

export function FloatingMenu({
  open,
  anchorRef,
  boundaryTopRef,
  boundaryTopGap = 6,
  onClose,
  preferredPlacement = 'top-start',
  maxHeight = 420,
  defaultWidth = 240,
  topSafe = 36,
  className = '',
  role = 'menu',
  ariaLabel,
  children,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  boundaryTopRef?: RefObject<HTMLElement | null>;
  boundaryTopGap?: number;
  onClose: () => void;
  preferredPlacement?: FloatingPlacement;
  maxHeight?: number;
  defaultWidth?: number;
  topSafe?: number;
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [layout, setLayout] = useState<FloatingLayout | null>(null);

  const measure = useCallback(() => {
    const anchorEl = anchorRef.current;
    if (!anchorEl || typeof window === 'undefined') return;
    const rect = anchorEl.getBoundingClientRect();
    const measuredWidth = menuRef.current?.offsetWidth || defaultWidth;
    const boundaryBottom = boundaryTopRef?.current?.getBoundingClientRect().bottom;
    const effectiveTopSafe =
      boundaryBottom !== undefined ? Math.max(topSafe, Math.ceil(boundaryBottom) + boundaryTopGap) : topSafe;

    setLayout(
      computeFloatingMenuLayout(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        {
          preferredPlacement,
          desiredMaxHeight: maxHeight,
          menuWidth: measuredWidth,
          topSafe: effectiveTopSafe,
        },
      ),
    );
  }, [anchorRef, boundaryTopGap, boundaryTopRef, defaultWidth, maxHeight, preferredPlacement, topSafe]);

  useLayoutEffect(() => {
    if (!open) {
      setLayout(null);
      return;
    }
    measure();
    const raf = window.requestAnimationFrame(measure);
    return () => window.cancelAnimationFrame(raf);
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onCloseRef.current();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      // Dismiss open dropdowns before global Cmd/Ctrl shortcuts (⌘K search, ⌘B rail, ⌘N new task).
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.length === 1) {
        onCloseRef.current();
        return;
      }
      if (e.key === 'Escape') {
        // If a higher-layer modal/palette is open (z-index 70 > 60), let the modal consume Escape first.
        if (document.querySelector('.modal-backdrop, .palette-backdrop')) {
          onCloseRef.current();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };

    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      measure();
    };

    const onTransitionEnd = () => measure();
    const onBlur = () => onCloseRef.current();

    const paneEl = document.querySelector('.main-pane') ?? document.documentElement;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure()) : null;
    ro?.observe(paneEl);

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('transitionend', onTransitionEnd, true);
    window.addEventListener('blur', onBlur);
    return () => {
      ro?.disconnect();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('transitionend', onTransitionEnd, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open, anchorRef, measure]);

  if (!open || typeof document === 'undefined') return null;

  const style: CSSProperties = layout
    ? {
        position: 'fixed',
        left: `${layout.left}px`,
        top: layout.top !== null ? `${layout.top}px` : 'auto',
        bottom: layout.bottom !== null ? `${layout.bottom}px` : 'auto',
        maxHeight: `${layout.maxHeight}px`,
        transformOrigin: layout.side === 'top' ? 'bottom left' : 'top left',
      }
    : {
        position: 'fixed',
        left: '-9999px',
        top: '0px',
        bottom: 'auto',
        maxHeight: `${maxHeight}px`,
        visibility: 'hidden',
      };

  return createPortal(
    <div
      ref={menuRef}
      className={`menu cb-floating-menu ${className}`.trim()}
      data-side={layout?.side ?? 'top'}
      role={role}
      aria-label={ariaLabel}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}
