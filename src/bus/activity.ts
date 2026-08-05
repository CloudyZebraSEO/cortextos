import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * Cross-agent activity reader — the "group board".
 *
 * Direct messages can be delayed or lost; this is the backup visibility layer, so any agent can
 * see what the org has been doing without depending on a message reaching it.
 *
 * 🔴 STRICTLY NON-CONSUMING. It reads and nothing else. The whole reason this fleet needed
 * `peekInbox` is that `checkInbox` mutated what it measured — a reader built to compensate for
 * that must not repeat it. No renames, no writes, no "helpful" cleanup of malformed files.
 *
 * Events are written by `logEvent` to <analyticsDir>/events/<agent>/<YYYY-MM-DD>.jsonl. This reads
 * the same location by taking `analyticsDir` from the SAME `resolvePaths` call the writer uses,
 * rather than re-deriving the path — a reader that computes its own path can silently drift from
 * the writer and return a confident empty result forever.
 */

export interface ActivityEvent {
  id: string;
  agent: string;
  org: string;
  timestamp: string;
  category: string;
  event: string;
  severity: string;
  metadata: Record<string, unknown>;
}

export interface ActivityRead {
  events: ActivityEvent[];
  /** Agents whose event directory was found and read. */
  agentsRead: string[];
  /**
   * Total events matching the filters BEFORE `limit` was applied. When this exceeds
   * `events.length` the result is truncated — surfaced as a number so a cap can never be mistaken
   * for "that is all there is".
   */
  totalMatched: number;
  /** True when `limit` dropped matching events. Never truncate silently. */
  truncated: boolean;
  /**
   * Lines that could not be parsed, by agent. Reported rather than skipped: a reader that quietly
   * drops corrupt lines under-reports activity and looks healthy doing it.
   */
  unparseableLines: number;
}

export interface ReadActivityOptions {
  /** Restrict to one agent. Omitted = every agent with an events directory. */
  agent?: string;
  /** ISO timestamp; only events strictly newer are returned. */
  since?: string;
  /** Max events returned, most recent first. Truncation is reported, never silent. */
  limit?: number;
}

const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function readActivity(
  analyticsDir: string,
  opts: ReadActivityOptions = {},
): ActivityRead {
  const eventsRoot = join(analyticsDir, 'events');
  const empty: ActivityRead = {
    events: [], agentsRead: [], totalMatched: 0, truncated: false, unparseableLines: 0,
  };
  if (!existsSync(eventsRoot)) return empty;

  let agents: string[];
  try {
    agents = opts.agent
      ? [opts.agent]
      : readdirSync(eventsRoot, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort();
  } catch {
    return empty;
  }

  // `since` is compared against ISO timestamps, which sort lexically. The day-file name lets us
  // skip whole files, but only STRICTLY earlier days — a file for the same day can still hold
  // events after `since`, and dropping it would silently lose them.
  const sinceDay = opts.since ? opts.since.slice(0, 10) : null;

  const collected: ActivityEvent[] = [];
  const agentsRead: string[] = [];
  let unparseableLines = 0;

  for (const agent of agents) {
    const dir = join(eventsRoot, agent);
    let files: string[];
    try {
      files = readdirSync(dir).filter(f => DATE_FILE.test(f)).sort();
    } catch {
      continue; // no directory for this agent — not an error, just nothing to read
    }
    agentsRead.push(agent);

    for (const file of files) {
      const day = (file.match(DATE_FILE) as RegExpMatchArray)[1];
      if (sinceDay && day < sinceDay) continue;

      let raw: string;
      try {
        raw = readFileSync(join(dir, file), 'utf-8');
      } catch {
        continue;
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let parsed: ActivityEvent;
        try {
          parsed = JSON.parse(line) as ActivityEvent;
        } catch {
          unparseableLines += 1;
          continue;
        }
        if (typeof parsed?.timestamp !== 'string') { unparseableLines += 1; continue; }
        if (opts.since && parsed.timestamp <= opts.since) continue;
        collected.push(parsed);
      }
    }
  }

  collected.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));

  const totalMatched = collected.length;
  const limit = opts.limit;
  const events = typeof limit === 'number' && limit >= 0 ? collected.slice(0, limit) : collected;

  return {
    events,
    agentsRead,
    totalMatched,
    truncated: events.length < totalMatched,
    unparseableLines,
  };
}
