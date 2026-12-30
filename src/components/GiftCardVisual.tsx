import { useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { GiftCardSource, GiftCardTheme } from '../api';
import { useI18n } from '../i18n';
import {
  CLOUDBORNE_MARK_PATH,
  CLOUDBORNE_MARK_VIEWBOX,
  formatGiftCardAmount,
  getGiftCardThemeSpec,
  maskGiftCardSerial,
  normalizeGiftCardTheme,
} from '../utils/giftCards';

export interface GiftCardVisualProps {
  theme?: GiftCardTheme | string | null;
  value: number;
  greeting?: string | null;
  senderName?: string | null;
  code?: string | null;
  source?: GiftCardSource | string | null;
  expiresAt?: string | null;
  size?: 'sm' | 'md' | 'lg';
  flippable?: boolean;
  flipped?: boolean;
  onFlippedChange?: (next: boolean) => void;
  interactive?: boolean;
}

export function GiftCardVisual({
  theme = 'cinnabar',
  value,
  greeting = '',
  senderName = '',
  code = '',
  source = 'purchase',
  expiresAt = null,
  size = 'md',
  flippable = false,
  flipped: controlledFlipped,
  onFlippedChange,
  interactive = true,
}: GiftCardVisualProps) {
  const { lang } = useI18n();
  const isZh = lang.startsWith('zh');
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  const resolvedTheme = normalizeGiftCardTheme(theme);
  const spec = getGiftCardThemeSpec(resolvedTheme);
  const formattedAmount = formatGiftCardAmount(value);

  const [localFlipped, setLocalFlipped] = useState(false);
  const isFlipped = flippable ? Boolean(controlledFlipped ?? localFlipped) : false;

  const cardRef = useRef<HTMLDivElement>(null);
  const [tilt, setTilt] = useState({ mx: '72%', my: '24%', rx: 0, ry: 0 });

  const editionLabel =
    resolvedTheme === 'pearl' && source === 'lottery'
      ? isZh
        ? '✦ 卡包限定 · 螺钿'
        : '✦ PACK EDITION'
      : isZh
        ? spec.nameZh
        : spec.nameEn;

  const subtitleText =
    source === 'lottery'
      ? isZh
        ? 'USD · 可自用 · 可转赠'
        : 'USD · REDEEM OR GIFT'
      : resolvedTheme === 'obsidian'
        ? isZh
          ? 'USD · 尊享旗舰礼卡'
          : 'USD · PRESTIGE GIFT CARD'
        : isZh
          ? 'USD · 余额通用礼卡'
          : 'USD · BALANCE GIFT CARD';

  const rawWish = (greeting ?? '').trim() || (isZh ? spec.defaultWishZh : spec.defaultWishEn);
  const displayWish = isZh ? `「${rawWish}」` : `"${rawWish}"`;

  const senderLine = (senderName ?? '').trim()
    ? `From ${(senderName ?? '').trim()}`
    : source === 'lottery'
      ? isZh
        ? '卡包欧气直出 · 可转赠好友'
        : 'Pulled from a Card Pack'
      : '';

  const serialDisplay = maskGiftCardSerial(code);

  const expiryShort = (() => {
    if (!expiresAt) return isZh ? '永不过期' : 'No expiry';
    const ts = Date.parse(expiresAt);
    if (!Number.isFinite(ts)) return isZh ? '限时有效' : 'Limited';
    const d = new Date(ts);
    return isZh
      ? `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} 到期`
      : `Exp ${d.toISOString().slice(0, 10)}`;
  })();

  const tiltStyle: CSSProperties =
    !interactive || isFlipped
      ? ({
          '--mx': '72%',
          '--my': '24%',
          transform: isFlipped ? 'rotateY(180deg)' : undefined,
        } as CSSProperties)
      : ({
          '--mx': tilt.mx,
          '--my': tilt.my,
          transform:
            tilt.rx || tilt.ry ? `rotateX(${tilt.rx.toFixed(2)}deg) rotateY(${tilt.ry.toFixed(2)}deg)` : undefined,
        } as CSSProperties);

  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!interactive || isFlipped || e.pointerType === 'touch') return;
    const el = cardRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    setTilt({
      mx: `${(x * 100).toFixed(1)}%`,
      my: `${(y * 100).toFixed(1)}%`,
      rx: (0.5 - y) * 8,
      ry: (x - 0.5) * 10,
    });
  }

  function handlePointerLeave() {
    setTilt({ mx: '72%', my: '24%', rx: 0, ry: 0 });
  }

  function handleClick() {
    if (!flippable) return;
    const next = !isFlipped;
    setLocalFlipped(next);
    onFlippedChange?.(next);
  }

  return (
    <div className={`cb-gcard-perspective cb-gcard-size--${size} ${flippable ? 'is-flippable' : ''}`}>
      <div
        ref={cardRef}
        className={`cb-gcard-tilt ${isFlipped ? 'is-flipped' : ''}`}
        style={tiltStyle}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onClick={handleClick}
      >
        {/* FRONT FACE */}
        <div className={`cb-gcard cb-gcard--front cb-gcard--${resolvedTheme}`} aria-hidden={isFlipped || undefined}>
          <div className="cb-gcard__grain" aria-hidden />
          <div className="cb-gcard__sheen" aria-hidden />
          <div className="cb-gcard__frame" aria-hidden />

          <ThemeArtwork theme={resolvedTheme} uid={uid} />

          <div className="cb-gcard__body">
            <div className="cb-gcard__top">
              <div className="cb-gcard__brand">
                <svg className="cb-gcard__mark" viewBox={CLOUDBORNE_MARK_VIEWBOX} aria-hidden>
                  <path fill="currentColor" fillRule="evenodd" d={CLOUDBORNE_MARK_PATH} />
                </svg>
                <div className="cb-gcard__brand-text">
                  <span className="cb-gcard__brand-cn">{isZh ? '栖云礼笺' : 'Cloudborne'}</span>
                  {size !== 'sm' && <span className="cb-gcard__brand-en">{spec.brandEn}</span>}
                </div>
              </div>
              <span className="cb-gcard__edition">{editionLabel}</span>
            </div>

            <div className="cb-gcard__mid">
              <div className="cb-gcard__value-wrap">
                <div className="cb-gcard__amount tabular-nums">
                  <span className="cb-gcard__currency">$</span>
                  {formattedAmount}
                </div>
                <div className="cb-gcard__value-sub">{subtitleText}</div>
              </div>
              {size !== 'sm' && (
                <div className="cb-gcard__seal" aria-hidden>
                  {spec.sealTop}
                  <br />
                  {spec.sealBottom}
                </div>
              )}
            </div>

            <div className="cb-gcard__foot">
              <div className="min-w-0 flex-1">
                <div className="cb-gcard__wish truncate">{displayWish}</div>
                {senderLine && size !== 'sm' && <div className="cb-gcard__from truncate">{senderLine}</div>}
              </div>
              {size !== 'sm' && <span className="cb-gcard__serial">{serialDisplay}</span>}
            </div>
          </div>
        </div>

        {/* REVERSE FACE */}
        {flippable && (
          <div className="cb-gcard cb-gcard--back" aria-hidden={!isFlipped || undefined}>
            <div className="cb-gcard-back__frame" aria-hidden />
            <div className="cb-gcard-back__header">
              <span>CLOUDBORNE GIFT CARD · {isZh ? '栖云礼笺' : 'GIFT'}</span>
              <span>{isZh ? spec.nameZh : spec.nameEn}</span>
            </div>

            <div className="cb-gcard-back__note">
              <p className="cb-gcard-back__quote">{displayWish}</p>
              {senderName?.trim() && <p className="cb-gcard-back__sig">—— {senderName.trim()}</p>}
            </div>

            <div className="cb-gcard-back__code-box">
              <div className="cb-gcard-back__code-label">{isZh ? '礼卡兑换码' : 'GIFT CARD CODE'}</div>
              <div className="cb-gcard-back__code-val">{code || '—'}</div>
            </div>

            <div className="cb-gcard-back__fine">
              <span>{isZh ? '登录 Cloudborne 钱包即可兑入余额' : 'Redeem in your Cloudborne wallet'}</span>
              <span>
                ${formattedAmount} · {expiryShort}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ThemeArtwork({ theme, uid }: { theme: GiftCardTheme; uid: string }) {
  if (theme === 'cloud') {
    return (
      <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
        <circle cx="332" cy="78" r="56" stroke="#9C7A3C" strokeOpacity="0.14" strokeWidth="0.9" />
        <circle cx="332" cy="78" r="42" stroke="#9C7A3C" strokeOpacity="0.1" strokeWidth="0.7" strokeDasharray="2 3" />
        <path d="M0 265V188C68 158 134 146 206 168C276 189 332 128 420 116V265H0Z" fill="#B59E7C" fillOpacity="0.14" />
        <path d="M0 265V210C82 188 158 178 242 198C314 214 366 176 420 168V265H0Z" fill="#8C7454" fillOpacity="0.11" />
        <path d="M24 26H42M24 26V44M396 26H378M396 26V44" stroke="#9C7A3C" strokeOpacity="0.32" strokeWidth="1" />
      </svg>
    );
  }
  if (theme === 'celadon') {
    return (
      <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
        <g stroke="#FFFFFF" strokeOpacity="0.26" strokeWidth="0.75">
          <path d="M250 -6L278 46L334 62L376 18L426 42" />
          <path d="M278 46L262 108L318 134L334 62" />
          <path d="M318 134L374 114L376 18" />
          <path d="M374 114L428 142" />
          <path d="M262 108L212 138L238 192L308 184L318 134" />
          <path d="M308 184L362 214L424 188" />
          <path d="M-8 148L46 132L94 166L68 220" />
        </g>
        <path d="M0 265V186C74 162 152 148 232 174C302 196 356 144 420 132V265H0Z" fill="#1E4D44" fillOpacity="0.16" />
        <path d="M0 265V212C94 190 184 184 270 202C334 215 376 188 420 180V265H0Z" fill="#10302A" fillOpacity="0.14" />
      </svg>
    );
  }
  if (theme === 'cinnabar') {
    return (
      <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
        <defs>
          <linearGradient id={`goldFil-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#FFF2C6" stopOpacity="0.72" />
            <stop offset="50%" stopColor="#E7B85B" stopOpacity="0.46" />
            <stop offset="100%" stopColor="#B97B24" stopOpacity="0.16" />
          </linearGradient>
          <radialGradient id={`goldSun-${uid}`} cx="76%" cy="44%" r="36%">
            <stop offset="0%" stopColor="#F6CE78" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#F6CE78" stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect width="420" height="265" fill={`url(#goldSun-${uid})`} />
        <g stroke={`url(#goldFil-${uid})`} strokeWidth="0.75" strokeOpacity="0.55">
          <circle cx="316" cy="116" r="64" />
          <circle cx="316" cy="116" r="50" strokeDasharray="2.5 3.5" />
          <circle cx="316" cy="116" r="34" strokeOpacity="0.38" />
          <path d="M316 44V56M316 176V188M244 116H256M376 116H388M265 65L274 74M358 158L367 167M367 65L358 74M274 158L265 167" />
        </g>
        <path d="M156 265C186 220 228 202 270 212C298 219 322 194 356 180C382 170 404 172 424 182" stroke={`url(#goldFil-${uid})`} strokeWidth="1.25" />
        <path d="M196 265C224 230 264 218 304 225C336 230 364 206 424 200" stroke={`url(#goldFil-${uid})`} strokeWidth="0.95" />
        <path d="M240 265C272 240 308 232 346 238C374 242 396 226 424 222" stroke={`url(#goldFil-${uid})`} strokeWidth="0.8" />
        <path d="M254 206C250 196 262 190 270 196C276 186 292 188 294 200" stroke="#F8D88A" strokeOpacity="0.45" strokeWidth="1.1" strokeLinecap="round" />
        <path d="M18 18H40V24H24V40H18V18ZM402 18H380V24H396V40H402V18ZM18 247H40V241H24V225H18V247ZM402 247H380V241H396V225H402V247Z" fill="#F2CC7B" fillOpacity="0.38" />
      </svg>
    );
  }
  if (theme === 'dawn') {
    return (
      <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
        <path d="M-20 184C68 140 158 214 256 154C328 110 382 128 438 86" stroke="#FFF4EA" strokeOpacity="0.34" strokeWidth="1.2" />
        <path d="M-20 206C82 162 174 236 276 172C342 132 390 148 438 112" stroke="#FFF4EA" strokeOpacity="0.24" strokeWidth="0.9" />
        <path d="M-20 228C94 186 190 256 294 196C356 160 398 172 438 140" stroke="#FFF4EA" strokeOpacity="0.16" strokeWidth="0.8" />
        <path d="M336 62Q338.5 76 352 78.5Q338.5 81 336 95Q333.5 81 320 78.5Q333.5 76 336 62Z" fill="#FFF7EE" fillOpacity="0.72" />
        <path d="M294 102Q295.4 109.5 303 111Q295.4 112.5 294 120Q292.6 112.5 285 111Q292.6 109.5 294 102Z" fill="#FFF7EE" fillOpacity="0.48" />
        <circle cx="368" cy="112" r="2" fill="#FFF7EE" fillOpacity="0.55" />
      </svg>
    );
  }
  if (theme === 'obsidian') {
    return (
      <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
        <defs>
          <filter id={`veinBlur-${uid}`} x="-10%" y="-10%" width="120%" height="120%">
            <feGaussianBlur stdDeviation="2.2" />
          </filter>
        </defs>
        <g filter={`url(#veinBlur-${uid})`} strokeLinecap="round">
          <path d="M-8 232C58 206 104 196 156 168C214 136 264 134 328 96C372 70 398 54 432 22" stroke="#D9982E" strokeOpacity="0.42" strokeWidth="3.2" />
          <path d="M156 168C194 184 226 184 268 208C302 228 334 242 372 266" stroke="#C88B28" strokeOpacity="0.32" strokeWidth="2.2" />
          <path d="M262 132C302 146 346 156 428 176" stroke="#E5A93E" strokeOpacity="0.3" strokeWidth="2.2" />
        </g>
        <g strokeLinecap="round">
          <path d="M-8 232C58 206 104 196 156 168C214 136 264 134 328 96C372 70 398 54 432 22" stroke="#FFF0BD" strokeOpacity="0.78" strokeWidth="0.9" />
          <path d="M156 168C194 184 226 184 268 208C302 228 334 242 372 266" stroke="#F0CC7B" strokeOpacity="0.6" strokeWidth="0.65" />
          <path d="M262 132C302 146 346 156 428 176" stroke="#F4D58B" strokeOpacity="0.62" strokeWidth="0.65" />
          <path d="M206 144C232 118 258 98 292 78" stroke="#F5D790" strokeOpacity="0.48" strokeWidth="0.55" />
        </g>
        <circle cx="312" cy="86" r="1.4" fill="#FFEAB0" fillOpacity="0.72" />
        <circle cx="274" cy="116" r="1.1" fill="#F2C86E" fillOpacity="0.58" />
        <circle cx="358" cy="138" r="1.2" fill="#FFEAB0" fillOpacity="0.5" />
        <circle cx="222" cy="176" r="1" fill="#E9BC62" fillOpacity="0.5" />
      </svg>
    );
  }
  return (
    <svg className="cb-gcard__art" viewBox="0 0 420 265" fill="none" preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={`pearlArc-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#8DF1FF" stopOpacity="0.72" />
          <stop offset="48%" stopColor="#D7B8FF" stopOpacity="0.58" />
          <stop offset="100%" stopColor="#FFE6A8" stopOpacity="0.62" />
        </linearGradient>
        <linearGradient id={`pearlRib-${uid}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#B99CFF" stopOpacity="0.06" />
          <stop offset="45%" stopColor="#89EEFF" stopOpacity="0.28" />
          <stop offset="75%" stopColor="#FFB6DE" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#FFE7AB" stopOpacity="0.08" />
        </linearGradient>
      </defs>
      <path d="M-10 218C88 158 176 196 266 128C324 84 374 72 432 42L432 96C372 126 322 142 262 184C178 242 94 218 -10 258Z" fill={`url(#pearlRib-${uid})`} />
      <circle cx="328" cy="108" r="64" stroke={`url(#pearlArc-${uid})`} strokeWidth="0.9" strokeOpacity="0.75" />
      <circle cx="328" cy="108" r="44" stroke={`url(#pearlArc-${uid})`} strokeWidth="0.65" strokeDasharray="2 4" strokeOpacity="0.7" />
      <path d="M328 56Q331.5 84 360 88Q331.5 92 328 120Q324.5 92 296 88Q324.5 84 328 56Z" fill={`url(#pearlArc-${uid})`} fillOpacity="0.55" />
      <path d="M266 146Q267.5 154 275 155.5Q267.5 157 266 165Q264.5 157 257 155.5Q264.5 154 266 146Z" fill="#E3F7FF" fillOpacity="0.72" />
      <circle cx="294" cy="64" r="1.4" fill="#9AF2FF" />
      <circle cx="372" cy="76" r="1.3" fill="#E4C4FF" />
      <circle cx="364" cy="144" r="1.5" fill="#FFE8AE" />
    </svg>
  );
}
