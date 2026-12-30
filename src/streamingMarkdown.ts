export interface MarkdownBlockSplit {
  completed: string[];
  active: string;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s/;
const CONTINUATION_RE = /^(?: {2,}|\t)/;
const TABLE_ROW_RE = /^ {0,3}\|/;

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, '');
  let count = 0;
  while (count < trimmed.length && trimmed[count] === char) count++;
  if (count < minLen) return false;
  return trimmed.slice(count).trim() === '';
}

function nextNonBlankLine(lines: string[], from: number): string | null {
  for (let i = from; i < lines.length; i++) {
    if (lines[i].trim() !== '') return lines[i];
  }
  return null;
}

/**
 * Splits a Markdown document into independent top-level blocks so completed
 * blocks can stay memoized while only the active streaming tail re-parses.
 */
export function splitMarkdownBlocks(raw: string, streaming: boolean): MarkdownBlockSplit {
  if (!raw) return { completed: [], active: '' };
  const text = raw.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let inList = false;

  const flush = () => {
    while (buf.length > 0 && buf[buf.length - 1].trim() === '') buf.pop();
    while (buf.length > 0 && buf[0].trim() === '') buf.shift();
    if (buf.length > 0) {
      blocks.push(buf.join('\n'));
    }
    buf = [];
    inList = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (fenceChar !== null) {
      buf.push(line);
      if (isFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
        // Close standalone code fence block cleanly when not nested inside a list/blockquote.
        const firstLine = buf.find((l) => l.trim() !== '') ?? '';
        if (FENCE_OPEN_RE.test(firstLine)) {
          flush();
        }
      }
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      // Start a new block for top-level fenced code if previous lines weren't a list/quote container.
      if (buf.length > 0 && !inList && !buf[buf.length - 1].trimStart().startsWith('>')) {
        flush();
      }
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      buf.push(line);
      continue;
    }

    if (line.trim() === '') {
      if (buf.length === 0) continue;
      // Keep loose list items together so ordered list numbering never resets.
      if (inList) {
        const next = nextNonBlankLine(lines, i + 1);
        if (next && (LIST_ITEM_RE.test(next) || CONTINUATION_RE.test(next))) {
          buf.push(line);
          continue;
        }
      }
      flush();
      continue;
    }

    // Separate a GFM table cleanly from preceding prose if there was no blank line.
    if (
      buf.length > 0 &&
      !inList &&
      TABLE_ROW_RE.test(line) &&
      !TABLE_ROW_RE.test(buf[buf.length - 1]) &&
      !buf[buf.length - 1].trimStart().startsWith('>')
    ) {
      flush();
    }

    if (buf.length === 0 && LIST_ITEM_RE.test(line)) {
      inList = true;
    } else if (inList && !LIST_ITEM_RE.test(line) && !CONTINUATION_RE.test(line)) {
      // Lazy paragraph continuation or transition away from list
      if (buf.length > 0 && buf[buf.length - 1].trim() === '') {
        flush();
        if (LIST_ITEM_RE.test(line)) inList = true;
      }
    }

    buf.push(line);
  }

  const trailingBlankBoundary = fenceChar === null && /\n[ \t]*\n[ \t]*$/.test(text);
  const hadOpenBuffer = buf.some((l) => l.trim() !== '');
  flush();

  if (!streaming) {
    return { completed: blocks, active: '' };
  }
  if (blocks.length === 0) {
    return { completed: [], active: '' };
  }
  // If the stream ended right after a completed fence or double newline, all blocks so far are stable.
  if (trailingBlankBoundary || (!hadOpenBuffer && fenceChar === null)) {
    return { completed: blocks, active: '' };
  }
  return {
    completed: blocks.slice(0, -1),
    active: blocks[blocks.length - 1],
  };
}

/**
 * Repairs unclosed Markdown constructs on the active streaming tail so tokens
 * render smoothly without flashing raw fence/emphasis/code delimiters.
 */
export function repairStreamingMarkdown(tail: string): string {
  if (!tail) return tail;
  const lines = tail.split('\n');
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const m = line.match(FENCE_OPEN_RE);
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
      }
    } else if (isFenceClose(line, fenceChar, fenceLen)) {
      fenceChar = null;
      fenceLen = 0;
    }
  }

  if (fenceChar !== null) {
    const closer = fenceChar.repeat(fenceLen);
    return `${tail}\n${closer}`;
  }

  let out = tail;
  const lastNl = out.lastIndexOf('\n');
  const prefix = lastNl >= 0 ? out.slice(0, lastNl + 1) : '';
  let lastLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;

  // Close an unclosed inline code span on the active line (skip fenced-like leading ticks).
  let backtickRun = 0;
  let openTickLen: number | null = null;
  for (let i = 0; i < lastLine.length; i++) {
    if (lastLine[i] === '`') {
      backtickRun++;
      continue;
    }
    if (backtickRun > 0) {
      if (openTickLen === null) openTickLen = backtickRun;
      else if (openTickLen === backtickRun) openTickLen = null;
      backtickRun = 0;
    }
  }
  if (backtickRun > 0) {
    if (openTickLen === null) openTickLen = backtickRun;
    else if (openTickLen === backtickRun) openTickLen = null;
  }
  if (openTickLen !== null && openTickLen < 3 && !lastLine.endsWith('`')) {
    lastLine += '`'.repeat(openTickLen);
    return prefix + lastLine;
  }

  // Only inspect emphasis / links outside inline code spans on the active line.
  const outsideCode = lastLine.replace(/`[^`]*`/g, '');

  // Complete a half-typed markdown link `[label](https://...` so brackets do not flash raw.
  if (/\[[^\]\n]+\]\([^\s)\n]+$/.test(outsideCode)) {
    lastLine += ')';
  }

  // Close unclosed bold (`**`) when content has already started after the opening marker.
  const boldMarkers = outsideCode.match(/\*\*/g);
  if (boldMarkers && boldMarkers.length % 2 === 1 && !/\*\*\s*$/.test(outsideCode)) {
    if (lastLine.endsWith('*') && !lastLine.endsWith('**')) {
      lastLine += '*';
    } else {
      lastLine += '**';
    }
  }

  // Close unclosed strikethrough (`~~`).
  const strikeMarkers = outsideCode.match(/~~/g);
  if (strikeMarkers && strikeMarkers.length % 2 === 1 && !/~~\s*$/.test(outsideCode)) {
    if (lastLine.endsWith('~') && !lastLine.endsWith('~~')) {
      lastLine += '~';
    } else {
      lastLine += '~~';
    }
  }

  out = prefix + lastLine;
  return out;
}
