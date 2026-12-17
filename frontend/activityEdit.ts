// What the activity panel writes into the hours file, and which of its rows
// the day already has.

import type { ActivityRow } from "../shared/activity.ts";
import { formatClock, type Day } from "../shared/parse.ts";
import type { Resolution } from "../shared/refs.ts";
import { refKey, type GithubInfo } from "../shared/tickets.ts";

/** be#4043 with a prefix for the repo (the shortest, if several), else owner/repo#4043. */
export function refText(repo: string, number: number, prefixes: Map<string, string>): string {
  const prefix = [...prefixes]
    .filter(([, r]) => r.toLowerCase() === repo.toLowerCase())
    .map(([p]) => p)
    .sort((a, b) => a.length - b.length)[0];
  return prefix === undefined ? `${repo}#${number}` : `${prefix}#${number}`;
}

/**
 * An entry for a row: from its first to its last time, with what was done as
 * the comment. With one time, the range is left open and the cursor goes
 * where its end goes. A branch with no PR gets the repo's name as its project.
 */
export function entryLine(row: ActivityRow, prefixes: Map<string, string>): { text: string; cursor: number } {
  const head = `${formatClock(row.first)}-${row.last > row.first ? formatClock(row.last) : ""}`;
  const project = row.number !== null ? refText(row.repo, row.number, prefixes) : (row.repo.split("/")[1] ?? row.repo);
  const what = row.verbs.map((v) => v.verb).join(", ") + (row.number === null && row.branch ? ` (${row.branch})` : "");
  const text = `${head} ${project}: ${what}`;
  return { text, cursor: row.last > row.first ? text.length : head.length };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}\s*$/;

/**
 * Adds `entry` to `day` in `text`: before the day's first entry that starts
 * after `start`, else after its last entry, else under its date line and the
 * blank line after it. Keeps a blank line before the next day.
 */
export function insertEntry(
  text: string,
  day: Day,
  entry: { text: string; cursor: number },
  start: number,
): { from: number; insert: string; cursor: number } {
  const lines = text.split("\n");
  const offsets: number[] = [];
  let at = 0;
  for (const l of lines) {
    offsets.push(at);
    at += l.length + 1;
  }

  const later = day.entries.find((e) => e.start !== null && e.start > start);
  if (later) {
    const from = offsets[later.line];
    return { from, insert: `${entry.text}\n`, cursor: from + entry.cursor };
  }
  const last = day.entries.at(-1);
  const after = last ? last.line : lines[day.line + 1]?.trim() === "" ? day.line + 1 : day.line;
  const from = offsets[after] + lines[after].length;
  const gap = DATE_RE.test(lines[after + 1] ?? "") ? "\n" : "";
  return { from, insert: `\n${entry.text}${gap}`, cursor: from + 1 + entry.cursor };
}

/** The issues and PRs the day's lines count time on, and the tickets those PRs close. */
export function loggedKeys(day: Day, resolution: Resolution, info: Map<string, GithubInfo>): Set<string> {
  const keys = new Set<string>();
  for (const e of day.entries) {
    for (const r of resolution.refs.get(e.line) ?? []) {
      for (const t of r.targets) {
        if (t.kind !== "github") continue;
        keys.add(refKey(t));
        const i = info.get(refKey(t));
        if (i?.found && i.type === "pull") for (const c of i.closes) keys.add(refKey(c));
      }
    }
  }
  return keys;
}

/** Whether the day's lines already count time on a row: on it, or on a ticket it closes. */
export function isLogged(row: ActivityRow, logged: Set<string>): boolean {
  if (row.number === null) return false;
  return logged.has(refKey({ repo: row.repo, number: row.number })) || row.closes.some((c) => logged.has(refKey(c)));
}
