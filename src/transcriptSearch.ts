import type { Session } from './agent';

export interface TranscriptMatch {
  id: string;
  turnIndex: number;
  kind: 'prompt' | 'message' | 'reasoning' | 'command' | 'file' | 'explore' | 'steer';
  snippet: string;
}

function makeSnippet(text: string, at: number, qLen: number): string {
  const from = Math.max(0, at - 24);
  const to = Math.min(text.length, at + qLen + 48);
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`;
}

/**
 * Finds case-insensitive matches across a session's turns for in-session Cmd/Ctrl+F search.
 * Returns one entry per matching segment so keyboard navigation jumps in reading order.
 */
export function findTranscriptMatches(session: Session, rawQuery: string): TranscriptMatch[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const matches: TranscriptMatch[] = [];

  for (let turnIndex = 0; turnIndex < session.turns.length; turnIndex++) {
    const turn = session.turns[turnIndex];
    const promptLower = turn.prompt.toLowerCase();
    const promptAt = promptLower.indexOf(query);
    if (promptAt !== -1) {
      matches.push({
        id: `t${turnIndex}-prompt`,
        turnIndex,
        kind: 'prompt',
        snippet: makeSnippet(turn.prompt, promptAt, query.length),
      });
    }

    for (let itemIndex = 0; itemIndex < turn.items.length; itemIndex++) {
      const item = turn.items[itemIndex];
      let text = '';
      let kind: TranscriptMatch['kind'] | null = null;
      switch (item.type) {
        case 'agent_message':
          text = item.text;
          kind = 'message';
          break;
        case 'reasoning':
          text = item.text;
          kind = 'reasoning';
          break;
        case 'steer_message':
          text = item.text;
          kind = 'steer';
          break;
        case 'command_execution':
          text = `${item.command}\n${item.aggregated_output}`;
          kind = 'command';
          break;
        case 'file_change':
          text = item.changes.map((c) => `${c.path}\n${c.diff ?? ''}`).join('\n');
          kind = 'file';
          break;
        case 'explore':
          text = item.target;
          kind = 'explore';
          break;
        case 'subagent':
          text = `${item.task}\n${item.summary ?? ''}`;
          kind = 'explore';
          break;
        case 'web_search':
          text = `${item.query}\n${(item.results ?? []).map((r) => `${r.title} ${r.snippet ?? ''}`).join('\n')}`;
          kind = 'explore';
          break;
        default:
          break;
      }
      if (!kind || !text) continue;
      const at = text.toLowerCase().indexOf(query);
      if (at !== -1) {
        matches.push({
          id: `t${turnIndex}-i${itemIndex}-${item.id}`,
          turnIndex,
          kind,
          snippet: makeSnippet(text, at, query.length),
        });
      }
    }
  }

  return matches;
}
