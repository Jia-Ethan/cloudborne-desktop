export interface MentionMatch {
  /** Index of the `@` character inside `text`. */
  start: number;
  /** Caret index immediately after the query token. */
  end: number;
  /** Partial file query after `@`. */
  query: string;
}

const MENTION_PREFIX_RE = /(?:^|[\s([（【「『])@([^\s@]*)$/;

/**
 * Finds an active `@file` mention token ending at `caret`.
 * Requires `@` to sit at start of input or after whitespace / opening punctuation
 * so email addresses like `foo@bar.com` never trigger file completion.
 */
export function findMentionAtCaret(text: string, caret: number): MentionMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = MENTION_PREFIX_RE.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const start = safeCaret - query.length - 1;
  if (start < 0 || text[start] !== '@') return null;
  return { start, end: safeCaret, query };
}

const NEEDS_QUOTING_RE = /[\s@\\`"'“”‘’()[\]{}（）【】「」『』]|[,.;:!?，。、；：？！]$/;

/** Formats a project relative path as an `@file` token, quoting and escaping paths with special chars or trailing punctuation (M01). */
export function formatMentionToken(relPath: string): string {
  if (!NEEDS_QUOTING_RE.test(relPath)) return `@${relPath}`;
  const escaped = relPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `@"${escaped}"`;
}

/** Replaces the active `@query` span with `@relPath` (adding a trailing space if not already followed by whitespace). */
export function applyMentionChoice(
  text: string,
  mention: MentionMatch,
  relPath: string,
): { text: string; caret: number } {
  const suffix = text.slice(mention.end);
  const needsSpace = suffix === '' || !/^\s/.test(suffix);
  const token = formatMentionToken(relPath);
  const insertion = needsSpace ? `${token} ` : token;
  const nextText = `${text.slice(0, mention.start)}${insertion}${suffix}`;
  return {
    text: nextText,
    caret: mention.start + insertion.length + (needsSpace ? 0 : 1),
  };
}
