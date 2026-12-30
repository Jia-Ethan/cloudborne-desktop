export interface AnsiSegment {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const FG_CLASS: Record<number, string> = {
  30: 'ansi-fg-black',
  31: 'ansi-fg-red',
  32: 'ansi-fg-green',
  33: 'ansi-fg-yellow',
  34: 'ansi-fg-blue',
  35: 'ansi-fg-magenta',
  36: 'ansi-fg-cyan',
  37: 'ansi-fg-white',
  90: 'ansi-fg-bright-black',
  91: 'ansi-fg-bright-red',
  92: 'ansi-fg-bright-green',
  93: 'ansi-fg-bright-yellow',
  94: 'ansi-fg-bright-blue',
  95: 'ansi-fg-bright-magenta',
  96: 'ansi-fg-bright-cyan',
  97: 'ansi-fg-bright-white',
};

const BG_CLASS: Record<number, string> = {
  40: 'ansi-bg-black',
  41: 'ansi-bg-red',
  42: 'ansi-bg-green',
  43: 'ansi-bg-yellow',
  44: 'ansi-bg-blue',
  45: 'ansi-bg-magenta',
  46: 'ansi-bg-cyan',
  47: 'ansi-bg-white',
  100: 'ansi-bg-bright-black',
  101: 'ansi-bg-bright-red',
  102: 'ansi-bg-bright-green',
  103: 'ansi-bg-bright-yellow',
  104: 'ansi-bg-bright-blue',
  105: 'ansi-bg-bright-magenta',
  106: 'ansi-bg-bright-cyan',
  107: 'ansi-bg-bright-white',
};

// Matches SGR (`\x1b[...m`), other CSI (`\x1b[...<letter>`), and OSC (`\x1b]...(\x07|\x1b\\)`).
const ANSI_TOKEN_RE = /\x1b(?:\[([0-9;?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Normalizes CRLF and resolves carriage-return progress overwrites (`a\rb` -> `b`). */
export function normalizeTerminalText(raw: string): string {
  if (!raw) return '';
  const unified = raw.replace(/\r\n/g, '\n');
  if (!unified.includes('\r')) return unified;
  return unified
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r');
      // Keep the last non-empty overwrite segment (or empty if intentionally cleared).
      let cur = '';
      for (const part of parts) {
        if (part.length > 0) cur = part;
      }
      return cur;
    })
    .join('\n');
}

function applySgr(style: AnsiStyle, rawParams: string): AnsiStyle {
  const next: AnsiStyle = { ...style };
  const codes = rawParams === '' ? [0] : rawParams.split(';').map((n) => (n === '' ? 0 : Number.parseInt(n, 10)));

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (Number.isNaN(code)) continue;
    if (code === 0) {
      return {};
    }
    if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) {
      next.bold = false;
      next.dim = false;
    } else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 39) next.fg = undefined;
    else if (code === 49) next.bg = undefined;
    else if (FG_CLASS[code]) next.fg = FG_CLASS[code];
    else if (BG_CLASS[code]) next.bg = BG_CLASS[code];
    else if ((code === 38 || code === 48) && codes[i + 1] === 5 && i + 2 < codes.length) {
      // 256-color palette: map standard 0-15 into semantic classes, skip exotic indices cleanly.
      const idx = codes[i + 2];
      if (idx >= 0 && idx <= 7) {
        if (code === 38) next.fg = FG_CLASS[30 + idx];
        else next.bg = BG_CLASS[40 + idx];
      } else if (idx >= 8 && idx <= 15) {
        if (code === 38) next.fg = FG_CLASS[82 + idx];
        else next.bg = BG_CLASS[92 + idx];
      }
      i += 2;
    } else if ((code === 38 || code === 48) && codes[i + 1] === 2 && i + 4 < codes.length) {
      i += 4;
    }
  }
  return next;
}

/** Parses ANSI-escaped terminal output into styled segments with non-SGR control codes stripped. */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  const normalized = normalizeTerminalText(input);
  if (!normalized) return [];
  if (!normalized.includes('\x1b')) {
    return [{ text: normalized }];
  }

  const out: AnsiSegment[] = [];
  let style: AnsiStyle = {};
  let lastIndex = 0;

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushSegment(out, normalized.slice(lastIndex, match.index), style);
    }
    const params = match[1];
    const cmd = match[2];
    if (cmd === 'm' && params !== undefined && !params.includes('?')) {
      style = applySgr(style, params);
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;
  }

  if (lastIndex < normalized.length) {
    pushSegment(out, normalized.slice(lastIndex), style);
  }
  return out;
}

function pushSegment(out: AnsiSegment[], text: string, style: AnsiStyle) {
  if (!text) return;
  const prev = out[out.length - 1];
  if (
    prev &&
    prev.fg === style.fg &&
    prev.bg === style.bg &&
    Boolean(prev.bold) === Boolean(style.bold) &&
    Boolean(prev.dim) === Boolean(style.dim) &&
    Boolean(prev.italic) === Boolean(style.italic) &&
    Boolean(prev.underline) === Boolean(style.underline)
  ) {
    prev.text += text;
    return;
  }
  out.push({
    text,
    ...(style.fg ? { fg: style.fg } : {}),
    ...(style.bg ? { bg: style.bg } : {}),
    ...(style.bold ? { bold: true } : {}),
    ...(style.dim ? { dim: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.underline ? { underline: true } : {}),
  });
}

export function stripAnsi(input: string): string {
  return parseAnsiSegments(input)
    .map((s) => s.text)
    .join('');
}
