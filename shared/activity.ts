// What you did on GitHub on a day, as the server sends it to the page's
// activity panel. Shared by the page and the server.

import { wildcard, type RefKey } from "./tickets.ts";

/** One thing you did on one issue, PR or branch, from GitHub's activity feed. */
export interface Activity {
  id: string; // GitHub's event id
  at: string; // when, ISO
  repo: string; // owner/name
  verb: string; // "commented", "approved", "pushed", …
  number: number | null; // the issue or PR, if any
  type: "issue" | "pull" | null;
  title: string | null; // the feed has titles for issues only
  branch: string | null; // pushes, branches, and a PR's head
  url: string | null; // the comment, review or branch
}

/** Everything you did on one issue or PR in a day, or on one branch with no PR. */
export interface ActivityRow {
  repo: string;
  number: number | null;
  type: "issue" | "pull" | null;
  branch: string | null; // with no number: the branch it was on
  title: string | null;
  state: string | null; // OPEN, CLOSED, MERGED
  closes: RefKey[]; // for a PR: the tickets it closes
  first: number; // minutes after local midnight
  last: number;
  verbs: { verb: string; count: number }[]; // in the order first done
  url: string; // the issue, PR or branch on GitHub
}

export interface DayActivity {
  date: string;
  rows: ActivityRow[]; // by first time
  /** Parts of the day, in minutes, that GitHub's feed doesn't reach and that weren't saved before. */
  missing: { from: number; to: number }[];
  final: boolean; // all of the day is known and won't change
  checkedAt: number | null; // when the feed was last read, ms
  error: string | null; // why the feed couldn't be read just now
}

/** Whether `repo` (owner/name) matches one of the [activity] exclude patterns. */
export function isExcluded(repo: string, exclude: string[]): boolean {
  return exclude.some((p) => wildcard(p).test(repo));
}
