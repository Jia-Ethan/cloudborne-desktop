export type DiffLineKind = 'meta' | 'hunk' | 'context' | 'add' | 'del' | 'note';

export interface ParsedDiffLine {
  /** Zero-based index within the parsed line array. */
  idx: number;
  kind: DiffLineKind;
  /** Raw diff line text (including leading '+', '-', or ' '). */
  raw: string;
  /** Line content without the unified diff marker ('+', '-', ' '). */
  content: string;
  /** 1-based line number in the original (left) file, when applicable. */
  oldLine: number | null;
  /** 1-based line number in the modified (right) file, when applicable. */
  newLine: number | null;
  /** Whether a user can attach an inline code-review comment to this row. */
  commentable: boolean;
  /** Canonical 1-based file line number used in review prompts. */
  anchorLine: number | null;
  /** Which file revision `anchorLine` refers to. */
  side: 'new' | 'old';
}

export interface SplitDiffRow {
  idx: number;
  kind: 'meta' | 'hunk' | 'note' | 'pair';
  raw?: string;
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

/**
 * Parses a standard unified Git diff into structured rows with accurate old/new
 * 1-based file line numbers derived from `@@ -a,b +c,d @@` hunk headers.
 */
export function parseUnifiedDiff(diff: string): ParsedDiffLine[] {
  if (!diff) return [];
  const rawLines = diff.split('\n');
  // Drop a single trailing empty entry created by a terminal newline.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const out: ParsedDiffLine[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const hunkMatch = raw.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[3], 10);
      inHunk = true;
      out.push({
        idx: out.length,
        kind: 'hunk',
        raw,
        content: raw,
        oldLine: null,
        newLine: null,
        commentable: false,
        anchorLine: null,
        side: 'new',
      });
      continue;
    }

    if (!inHunk) {
      out.push({
        idx: out.length,
        kind: 'meta',
        raw,
        content: raw,
        oldLine: null,
        newLine: null,
        commentable: false,
        anchorLine: null,
        side: 'new',
      });
      continue;
    }

    if (raw.startsWith('\\ ') || raw === '[truncated]') {
      out.push({
        idx: out.length,
        kind: 'note',
        raw,
        content: raw,
        oldLine: null,
        newLine: null,
        commentable: false,
        anchorLine: null,
        side: 'new',
      });
      continue;
    }

    if (raw.startsWith('+')) {
      const ln = newLine++;
      out.push({
        idx: out.length,
        kind: 'add',
        raw,
        content: raw.slice(1),
        oldLine: null,
        newLine: ln,
        commentable: true,
        anchorLine: ln,
        side: 'new',
      });
      continue;
    }

    if (raw.startsWith('-')) {
      const ln = oldLine++;
      out.push({
        idx: out.length,
        kind: 'del',
        raw,
        content: raw.slice(1),
        oldLine: ln,
        newLine: null,
        commentable: true,
        anchorLine: ln,
        side: 'old',
      });
      continue;
    }

    // Standard context line (' ...') or empty context line inside a hunk.
    const oLn = oldLine++;
    const nLn = newLine++;
    out.push({
      idx: out.length,
      kind: 'context',
      raw,
      content: raw.startsWith(' ') ? raw.slice(1) : raw,
      oldLine: oLn,
      newLine: nLn,
      commentable: true,
      anchorLine: nLn,
      side: 'new',
    });
  }

  return out;
}

/**
 * Pairs adjacent deletions and additions into side-by-side split rows so users
 * can inspect modifications in either unified or split view.
 */
export function buildSplitRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === 'meta' || line.kind === 'hunk' || line.kind === 'note') {
      rows.push({ idx: rows.length, kind: line.kind, raw: line.raw, left: null, right: null });
      i += 1;
      continue;
    }
    if (line.kind === 'context') {
      rows.push({ idx: rows.length, kind: 'pair', left: line, right: line });
      i += 1;
      continue;
    }
    // Collect consecutive del + add block and align them pairwise.
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i]);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({
        idx: rows.length,
        kind: 'pair',
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return rows;
}

/** Formats an accurate file:line review header for agent prompts. */
export function formatReviewReference(file: string, lineNo: number, side: 'new' | 'old'): string {
  return side === 'old' ? `\`${file}:${lineNo}\` (old/deleted line)` : `\`${file}:${lineNo}\``;
}
