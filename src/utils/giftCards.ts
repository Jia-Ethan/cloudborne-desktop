import markPath from '../../brand/dist/mark-path.json';
import type { Draw, GiftCard, GiftCardTheme } from '../api';

export interface GiftCardThemeSpec {
  id: GiftCardTheme;
  nameZh: string;
  nameEn: string;
  brandEn: string;
  occasionZh: string;
  occasionEn: string;
  sealTop: string;
  sealBottom: string;
  defaultWishZh: string;
  defaultWishEn: string;
  purchasable: boolean;
  swatchGradient: string;
  swatchBorder?: string;
  isDarkStage: boolean;
  posterBg: [string, string, string];
  posterInk: string;
  posterAccent: string;
  posterSubtle: string;
}

export const CLOUDBORNE_MARK_VIEWBOX = markPath.viewBox.join(' ');
export const CLOUDBORNE_MARK_PATH = markPath.d;

export const GIFT_CARD_THEMES: readonly GiftCardThemeSpec[] = [
  {
    id: 'cloud',
    nameZh: '霜笺 · 云白',
    nameEn: 'Cloud Parchment',
    brandEn: 'CLOUDBORNE GIFT',
    occasionZh: '日常致谢',
    occasionEn: 'Everyday Thanks',
    sealTop: '栖云',
    sealBottom: '礼笺',
    defaultWishZh: '轻笺一纸，聊表心意',
    defaultWishEn: 'A quiet token of appreciation',
    purchasable: true,
    swatchGradient: 'linear-gradient(135deg, #FBF8F3 0%, #E4DAC9 100%)',
    swatchBorder: '#CFC3AF',
    isDarkStage: false,
    posterBg: ['#FBF8F3', '#F1EAE0', '#E4DAC9'],
    posterInk: '#26211C',
    posterAccent: '#B93B27',
    posterSubtle: '#725421',
  },
  {
    id: 'celadon',
    nameZh: '青瓷 · 烟雨',
    nameEn: 'Ru-Kiln Celadon',
    brandEn: 'CLOUDBORNE GIFT',
    occasionZh: '知己同行',
    occasionEn: 'For Builders',
    sealTop: '烟雨',
    sealBottom: '青瓷',
    defaultWishZh: '天青等烟雨，好码正逢时',
    defaultWishEn: 'Crafted for fellow builders',
    purchasable: true,
    swatchGradient: 'linear-gradient(135deg, #CFE3DD 0%, #74A096 100%)',
    isDarkStage: false,
    posterBg: ['#CFE3DD', '#9EC2B8', '#74A096'],
    posterInk: '#16332D',
    posterAccent: '#16332D',
    posterSubtle: '#224C43',
  },
  {
    id: 'cinnabar',
    nameZh: '朱砂 · 鸿运',
    nameEn: 'Cinnabar Lacquer',
    brandEn: 'CLOUDBORNE GIFT',
    occasionZh: '生日 / 佳节',
    occasionEn: 'Celebration',
    sealTop: '大吉',
    sealBottom: '鸿运',
    defaultWishZh: '万事胜意，所愿皆成',
    defaultWishEn: 'Wishing you joy & abundance',
    purchasable: true,
    swatchGradient: 'linear-gradient(135deg, #B12C22 0%, #580D0B 100%)',
    isDarkStage: false,
    posterBg: ['#B12C22', '#861B15', '#580D0B'],
    posterInk: '#FBF0D9',
    posterAccent: '#F4CE7C',
    posterSubtle: '#FCE2A6',
  },
  {
    id: 'dawn',
    nameZh: '暮霞 · 绯云',
    nameEn: 'Apricot Dawn',
    brandEn: 'CLOUDBORNE GIFT',
    occasionZh: '品牌招牌色',
    occasionEn: 'Signature Dawn',
    sealTop: '朝霞',
    sealBottom: '绯云',
    defaultWishZh: '满载朝霞，赠君好风',
    defaultWishEn: 'Warmth & bright horizons',
    purchasable: true,
    swatchGradient: 'linear-gradient(135deg, #DE6744 0%, #D9554C 48%, #9B2E62 100%)',
    isDarkStage: false,
    posterBg: ['#DE6744', '#D9554C', '#9B2E62'],
    posterInk: '#FFFBF7',
    posterAccent: '#FFF4E6',
    posterSubtle: '#FFE6D4',
  },
  {
    id: 'obsidian',
    nameZh: '玄金 · 墨玉',
    nameEn: 'Obsidian Gold',
    brandEn: 'CLOUDBORNE BLACK',
    occasionZh: '大额尊享',
    occasionEn: 'Prestige VIP',
    sealTop: '墨玉',
    sealBottom: '玄金',
    defaultWishZh: '重器相赠，不负同行',
    defaultWishEn: 'Reserved for extraordinary minds',
    purchasable: true,
    swatchGradient: 'linear-gradient(135deg, #25221D 0%, #090908 100%)',
    isDarkStage: true,
    posterBg: ['#1E1C19', '#11100E', '#070706'],
    posterInk: '#F4E6C8',
    posterAccent: '#ECC572',
    posterSubtle: '#D6A854',
  },
  {
    id: 'pearl',
    nameZh: '星曜 · 螺钿',
    nameEn: 'Celestial Pearl',
    brandEn: 'PACK EDITION',
    occasionZh: '卡包限定',
    occasionEn: 'Pack Exclusive',
    sealTop: '星曜',
    sealBottom: '螺钿',
    defaultWishZh: '奇遇落入掌心，亦可赠予良朋',
    defaultWishEn: 'Pulled from a pack, meant to share',
    purchasable: false,
    swatchGradient: 'linear-gradient(135deg, #1E2852 0%, #2E245C 52%, #0B0E1D 100%)',
    isDarkStage: true,
    posterBg: ['#161C38', '#10142A', '#090B1A'],
    posterInk: '#F4F5FF',
    posterAccent: '#B5EEFF',
    posterSubtle: '#D7B8FF',
  },
];

export const PURCHASABLE_GIFT_CARD_THEMES = GIFT_CARD_THEMES.filter((item) => item.purchasable);

export const GIFT_CARD_GREETING_PRESETS: readonly {
  labelZh: string;
  labelEn: string;
  textZh: string;
  textEn: string;
  recommendedTheme: GiftCardTheme;
}[] = [
  {
    labelZh: '轻笺致谢',
    labelEn: 'Thank You',
    textZh: '轻笺一纸，聊表心意',
    textEn: 'A small token of appreciation.',
    recommendedTheme: 'cloud',
  },
  {
    labelZh: '赠同行',
    labelEn: 'For Builders',
    textZh: '天青等烟雨，好码正逢时',
    textEn: 'May your builds stay green and ideas flow.',
    recommendedTheme: 'celadon',
  },
  {
    labelZh: '佳节鸿运',
    labelEn: 'Celebration',
    textZh: '万事胜意，所愿皆成',
    textEn: 'Wishing you joy, luck, and every success.',
    recommendedTheme: 'cinnabar',
  },
  {
    labelZh: '上线大吉',
    labelEn: 'Ship It',
    textZh: '满载朝霞，祝项目顺利上线',
    textEn: 'Cheers to an incredible launch!',
    recommendedTheme: 'dawn',
  },
  {
    labelZh: '尊享致礼',
    labelEn: 'Prestige',
    textZh: '重器相赠，不负同行',
    textEn: 'Reserved for extraordinary minds.',
    recommendedTheme: 'obsidian',
  },
];

export function normalizeGiftCardTheme(theme?: string | null): GiftCardTheme {
  switch (theme) {
    case 'cloud':
    case 'celadon':
    case 'cinnabar':
    case 'dawn':
    case 'obsidian':
    case 'pearl':
      return theme;
    default:
      return 'cloud';
  }
}

export function getGiftCardThemeSpec(theme?: string | null): GiftCardThemeSpec {
  const id = normalizeGiftCardTheme(theme);
  return GIFT_CARD_THEMES.find((t) => t.id === id) ?? GIFT_CARD_THEMES[0];
}

export function buildGiftCardShareUrl(shareToken?: string | null, origin?: string | null): string {
  const token = (shareToken ?? '').trim();
  if (!token) return '';
  const base = (origin ?? '').trim().replace(/\/+$/, '');
  if (!base) return `/gift/${encodeURIComponent(token)}`;
  return `${base}/gift/${encodeURIComponent(token)}`;
}

export function maskGiftCardSerial(code?: string | null): string {
  const raw = (code ?? '').trim();
  if (!raw) return 'CBG · •••• · ••••';
  const parts = raw.split('-');
  if (parts.length >= 3) {
    return `${parts[0]} · ${parts[1]} · ••••`;
  }
  return `${raw.slice(0, 6)} · ••••`;
}

export function formatGiftCardAmount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? rounded.toLocaleString('en-US') : rounded.toFixed(2);
}

/** Builds a GiftCard preview/manage object directly from a lottery `gift_card` draw detail. */
export function giftCardFromDraw(draw: Draw): GiftCard | null {
  if (draw.kind !== 'gift_card') return null;
  const d = draw.detail ?? {};
  const id = Number(d.gift_card_id ?? 0);
  const code = String(d.gift_card_code ?? '');
  if (!id && !code) return null;
  return {
    id,
    code,
    share_token: typeof d.share_token === 'string' ? d.share_token : null,
    type: 'balance',
    value: Number(d.gift_value ?? draw.value ?? draw.amount ?? 0),
    status: 'unused',
    theme: normalizeGiftCardTheme(typeof d.gift_theme === 'string' ? d.gift_theme : 'pearl'),
    greeting: '',
    sender_name: '',
    source: 'lottery',
    expires_at: typeof d.expires_at === 'string' ? d.expires_at : null,
    created_at: draw.created_at,
  };
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const chars = Array.from(text);
  const lines: string[] = [];
  let line = '';
  for (const ch of chars) {
    if (ch === '\n') {
      lines.push(line);
      line = '';
      if (lines.length >= maxLines) break;
      continue;
    }
    const candidate = line + ch;
    if (ctx.measureText(candidate).width > maxWidth && line.length > 0) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) break;
    } else {
      line = candidate;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}

/**
 * Generates a 2x Retina PNG Gift Card Poster ready to save & send to friends.
 */
export async function exportGiftCardPosterPng(
  card: Pick<GiftCard, 'code' | 'value' | 'theme' | 'greeting' | 'sender_name' | 'share_token' | 'source' | 'expires_at'>,
  opts?: { isZh?: boolean; shareUrl?: string },
): Promise<Blob> {
  const isZh = opts?.isZh ?? true;
  const spec = getGiftCardThemeSpec(card.theme);
  const shareUrl = opts?.shareUrl || '';

  const W = 1080;
  const H = 1320;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  // Museum backdrop
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  if (spec.isDarkStage) {
    bgGrad.addColorStop(0, '#1B1A1F');
    bgGrad.addColorStop(1, '#0F0E12');
  } else {
    bgGrad.addColorStop(0, '#F7F4EE');
    bgGrad.addColorStop(1, '#EAE4D8');
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = spec.isDarkStage ? 'rgba(244, 234, 214, 0.72)' : '#6E665D';
  ctx.font = '600 22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(isZh ? '栖云礼笺 · CLOUDBORNE GIFT CARD' : 'CLOUDBORNE GIFT CARD', W / 2, 84);

  // Hero Gift Card rectangle (1.586:1 -> 920 x 580)
  const cx = 80;
  const cy = 124;
  const cw = 920;
  const ch = 580;

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.34)';
  ctx.shadowBlur = 46;
  ctx.shadowOffsetY = 22;
  drawRoundedRect(ctx, cx, cy, cw, ch, 36);
  const cardGrad = ctx.createLinearGradient(cx, cy, cx + cw, cy + ch);
  cardGrad.addColorStop(0, spec.posterBg[0]);
  cardGrad.addColorStop(0.5, spec.posterBg[1]);
  cardGrad.addColorStop(1, spec.posterBg[2]);
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.restore();

  ctx.save();
  drawRoundedRect(ctx, cx, cy, cw, ch, 36);
  ctx.clip();

  const glow = ctx.createRadialGradient(cx + cw * 0.78, cy + ch * 0.18, 20, cx + cw * 0.78, cy + ch * 0.18, 420);
  glow.addColorStop(0, 'rgba(255,255,255,0.22)');
  glow.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(cx, cy, cw, ch);

  ctx.strokeStyle = spec.posterAccent;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(cx + cw * 0.78, cy + ch * 0.44, 150, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([6, 8]);
  ctx.beginPath();
  ctx.arc(cx + cw * 0.78, cy + ch * 0.44, 114, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  drawRoundedRect(ctx, cx + 22, cy + 22, cw - 44, ch - 44, 24);
  ctx.strokeStyle = spec.posterAccent;
  ctx.globalAlpha = 0.32;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.textAlign = 'left';
  ctx.fillStyle = spec.posterInk;
  ctx.font = '600 28px "Songti SC", "STSong", "Noto Serif SC", Georgia, serif';
  ctx.fillText(isZh ? '栖云礼笺' : 'Cloudborne', cx + 56, cy + 88);
  ctx.font = '600 16px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.globalAlpha = 0.68;
  ctx.fillText(spec.brandEn, cx + 56, cy + 114);
  ctx.globalAlpha = 1;

  const pillText =
    card.source === 'lottery' && spec.id === 'pearl'
      ? isZh
        ? '✦ 卡包限定 · 螺钿'
        : '✦ PACK EDITION'
      : isZh
        ? spec.nameZh
        : spec.nameEn;
  ctx.font = '600 22px "Songti SC", "STSong", "Noto Serif SC", serif';
  const pillW = ctx.measureText(pillText).width + 44;
  drawRoundedRect(ctx, cx + cw - 56 - pillW, cy + 58, pillW, 46, 23);
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fill();
  ctx.strokeStyle = spec.posterAccent;
  ctx.globalAlpha = 0.45;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = spec.posterInk;
  ctx.textAlign = 'center';
  ctx.fillText(pillText, cx + cw - 56 - pillW / 2, cy + 89);

  ctx.textAlign = 'left';
  ctx.fillStyle = spec.posterAccent;
  ctx.font = '600 46px "Songti SC", Georgia, serif';
  ctx.fillText('$', cx + 56, cy + 286);
  ctx.font = '600 112px "Songti SC", Georgia, serif';
  ctx.fillText(formatGiftCardAmount(card.value), cx + 92, cy + 318);

  ctx.fillStyle = spec.posterInk;
  ctx.globalAlpha = 0.72;
  ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(isZh ? 'USD · 栖云通用余额礼卡' : 'USD · CLOUDBORNE BALANCE GIFT CARD', cx + 58, cy + 360);
  ctx.globalAlpha = 1;

  const sx = cx + cw - 134;
  const sy = cy + 266;
  drawRoundedRect(ctx, sx, sy, 76, 76, 12);
  ctx.strokeStyle = spec.posterAccent;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.fillStyle = spec.posterAccent;
  ctx.textAlign = 'center';
  ctx.font = '700 22px "Songti SC", "STSong", serif';
  ctx.fillText(spec.sealTop, sx + 38, sy + 34);
  ctx.fillText(spec.sealBottom, sx + 38, sy + 62);

  ctx.strokeStyle = spec.posterAccent;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx + 56, cy + ch - 118);
  ctx.lineTo(cx + cw - 56, cy + ch - 118);
  ctx.stroke();
  ctx.globalAlpha = 1;

  const wish = (card.greeting || '').trim() || (isZh ? spec.defaultWishZh : spec.defaultWishEn);
  ctx.textAlign = 'left';
  ctx.fillStyle = spec.posterInk;
  ctx.font = '500 26px "Songti SC", "STSong", "Noto Serif SC", Georgia, serif';
  ctx.fillText(isZh ? `「${wish.slice(0, 26)}」` : `"${wish.slice(0, 44)}"`, cx + 56, cy + ch - 74);

  if (card.sender_name?.trim()) {
    ctx.globalAlpha = 0.72;
    ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(`From ${card.sender_name.trim()}`, cx + 56, cy + ch - 40);
    ctx.globalAlpha = 1;
  }

  ctx.textAlign = 'right';
  ctx.globalAlpha = 0.68;
  ctx.font = '600 20px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(maskGiftCardSerial(card.code), cx + cw - 56, cy + ch - 40);
  ctx.globalAlpha = 1;
  ctx.restore();

  // Lower keepsake info panel
  const px = 80;
  const py = 748;
  const pw = 920;
  const ph = 492;
  drawRoundedRect(ctx, px, py, pw, ph, 32);
  ctx.fillStyle = spec.isDarkStage ? '#1E1D23' : '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = spec.isDarkStage ? 'rgba(255,255,255,0.1)' : 'rgba(27,25,23,0.08)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = spec.isDarkStage ? '#F4E6C8' : '#1B1917';
  ctx.font = '600 22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(isZh ? '专属礼笺寄语' : 'PERSONAL MESSAGE', px + 52, py + 72);

  ctx.font = '500 30px "Songti SC", "STSong", "Noto Serif SC", Georgia, serif';
  const lines = wrapLines(ctx, isZh ? `「${wish}」` : `"${wish}"`, pw - 104, 3);
  lines.forEach((ln, idx) => {
    ctx.fillText(ln, px + 52, py + 124 + idx * 44);
  });

  if (card.sender_name?.trim()) {
    ctx.fillStyle = spec.isDarkStage ? 'rgba(244,230,200,0.68)' : '#78716C';
    ctx.font = '500 22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(`—— ${card.sender_name.trim()}`, px + 52, py + 236);
  }

  // Code box
  const codeY = py + 278;
  drawRoundedRect(ctx, px + 52, codeY, pw - 104, 146, 20);
  ctx.fillStyle = spec.isDarkStage ? 'rgba(0,0,0,0.34)' : '#F8F6F1';
  ctx.fill();
  ctx.strokeStyle = spec.isDarkStage ? 'rgba(232,190,108,0.36)' : 'rgba(27,25,23,0.12)';
  ctx.setLineDash([8, 6]);
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = spec.isDarkStage ? 'rgba(244,230,200,0.58)' : '#8C857D';
  ctx.font = '600 18px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(isZh ? '礼卡兑换码 · GIFT CARD CODE' : 'GIFT CARD CODE', px + 80, codeY + 46);

  ctx.fillStyle = spec.isDarkStage ? '#F6D88F' : '#1B1917';
  ctx.font = '700 34px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(card.code || '—', px + 80, codeY + 100);

  if (shareUrl) {
    ctx.fillStyle = spec.isDarkStage ? 'rgba(244,230,200,0.64)' : '#78716C';
    ctx.font = '500 17px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(shareUrl.slice(0, 68), px + 80, codeY + 130);
  }

  ctx.textAlign = 'center';
  ctx.fillStyle = spec.isDarkStage ? 'rgba(244,230,200,0.55)' : '#8C857D';
  ctx.font = '500 19px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(
    isZh
      ? '打开礼笺链接拆封，或登录 Cloudborne 钱包输入兑换码兑入账户余额'
      : 'Open the gift link or redeem this code in your Cloudborne wallet',
    W / 2,
    py + ph - 26,
  );

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to render gift card poster'));
    }, 'image/png');
  });
}
