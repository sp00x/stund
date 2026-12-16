// Reads the hours file. Shared by the page and the server.
//
//   2026-12-16
//
//   0800-0945 #1234: implemented upload retry ✓
//   60 be#4043 fe#512: review and fixes
//
// A date line starts a day. An entry starts with a time range (0800-0945,
// also 800-945 or 08:00-09:45) or a number of minutes (60), then projects,
// then a comment. The first word is always a project; each following word is
// one too if it looks like a ref (#123, be#123, a GitHub URL) or is a known
// name. The comment is the rest, after an optional colon. A trailing ✓ marks
// a reported entry.
// A range without an end (1230-) on today's date is running: it counts until
// now. Lines starting with # are notes and are ignored.

export type Severity = "error" | "warning" | "info";

/** Something the page can offer to fix an issue with. */
export type Fix =
  | { kind: "end" } // fill in now as the end time of a running entry
  | { kind: "unknown"; name: string } // add as an alias or a non-work word
  | { kind: "prefix"; prefix: string }; // add a repo prefix

export interface Issue {
  line: number; // 0-based
  from: number; // column
  to: number; // column
  severity: Severity;
  message: string;
  fix?: Fix;
}

export type TokenKind = "date" | "time" | "minutes" | "ref" | "comment" | "mark" | "note";

export interface Token {
  from: number;
  to: number;
  kind: TokenKind;
}

export interface Ref {
  text: string;
  from: number;
  to: number;
}

export interface Entry {
  line: number;
  date: string | null;
  head: { from: number; to: number }; // the time range or minutes
  start: number | null; // minutes after midnight; null for minutes-only entries
  end: number | null; // null for minutes-only and running entries
  minutes: number | null; // null when the times can't be read; so far, for running entries
  open: boolean; // running: no end time yet, counts until now
  refs: Ref[];
  comment: string;
  commentFrom: number | null; // column where the comment text starts
  reported: boolean;
}

export interface Day {
  date: string;
  line: number;
  entries: Entry[];
  minutes: number;
  first: number | null; // earliest start among time ranges
  last: number | null; // latest end among time ranges (now, if an entry is running)
  open: boolean; // an entry is running
}

export type Line =
  | { kind: "blank" }
  | { kind: "note"; tokens: Token[] }
  | { kind: "date"; date: string; day: Day; tokens: Token[] }
  | { kind: "entry"; entry: Entry; tokens: Token[] }
  | { kind: "invalid"; tokens: Token[] };

export interface Parsed {
  lines: Line[];
  days: Day[];
  issues: Issue[];
}

export const MARK = "✓";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})\s*$/;
const RANGE_RE = /^([\d:]+)-([\d:]*)$/;
const MINUTES_RE = /^\d+$/;
const MARK_RE = /\s*✓\s*$/;

export interface ParseOptions {
  today?: string; // YYYY-MM-DD, default the local date
  now?: number; // minutes after midnight, default the local time
  isKnown?: (word: string) => boolean; // a configured name: alias, work or non-work word
}

interface Context {
  date: string | null;
  today: string;
  now: number;
  isKnown: (word: string) => boolean;
}

export function parse(text: string, options: ParseOptions = {}): Parsed {
  const today = options.today ?? localDate();
  const now = options.now ?? minutesNow();
  const isKnown = options.isKnown ?? (() => false);
  const lines: Line[] = [];
  const days: Day[] = [];
  const issues: Issue[] = [];
  const seen = new Map<string, number>();
  let day: Day | null = null;

  text.split("\n").forEach((raw, i) => {
    const s = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (s.trim() === "") {
      lines.push({ kind: "blank" });
      return;
    }

    if (s.trimStart().startsWith("#")) {
      const lead = s.length - s.trimStart().length;
      lines.push({ kind: "note", tokens: [{ from: lead, to: s.length, kind: "note" }] });
      return;
    }

    const dm = DATE_RE.exec(s);
    if (dm) {
      const date = `${dm[1]}-${dm[2]}-${dm[3]}`;
      const span = { line: i, from: 0, to: date.length };
      if (!isRealDate(+dm[1], +dm[2], +dm[3])) {
        issues.push({ ...span, severity: "error", message: "Not a real date" });
      }
      const prev = seen.get(date);
      if (prev !== undefined) {
        issues.push({ ...span, severity: "warning", message: `${date} is also on line ${prev + 1}` });
      } else {
        seen.set(date, i);
      }
      day = { date, line: i, entries: [], minutes: 0, first: null, last: null, open: false };
      days.push(day);
      lines.push({ kind: "date", date, day, tokens: [{ from: 0, to: date.length, kind: "date" }] });
      return;
    }

    const parsed = parseEntry(s, i, issues, { date: day?.date ?? null, today, now, isKnown });
    if (!parsed) {
      lines.push({ kind: "invalid", tokens: [] });
      return;
    }
    const { entry, tokens } = parsed;
    if (day) {
      entry.date = day.date;
      day.entries.push(entry);
    } else {
      issues.push({ line: i, from: 0, to: s.length, severity: "error", message: "No date above this entry" });
    }
    lines.push({ kind: "entry", entry, tokens });
  });

  for (const d of days) finishDay(d, issues);
  return { lines, days, issues };
}

function parseEntry(s: string, i: number, issues: Issue[], ctx: Context): { entry: Entry; tokens: Token[] } | null {
  const lead = s.length - s.trimStart().length;
  const head = /^\S+/.exec(s.slice(lead))![0];
  const headFrom = lead;
  const headTo = lead + head.length;
  const issue = (from: number, to: number, severity: Severity, message: string, fix?: Fix) =>
    issues.push({ line: i, from, to, severity, message, ...(fix && { fix }) });

  let start: number | null = null;
  let end: number | null = null;
  let minutes: number | null = null;
  let open = false;
  const tokens: Token[] = [];

  const range = RANGE_RE.exec(head);
  if (range) {
    const [, a, b] = range;
    tokens.push({ from: headFrom, to: headTo, kind: "time" });
    start = parseClock(a);
    if (start === null) issue(headFrom, headFrom + a.length, "error", `${a} is not a time`);
    if (b === "") {
      if (start !== null && ctx.date !== null && ctx.date === ctx.today) {
        open = true;
        if (ctx.now < start) issue(headFrom, headTo, "warning", "Starts later today");
        else {
          minutes = ctx.now - start;
          issue(headFrom, headTo, "info", `Running, ${formatMinutes(minutes)} so far`, { kind: "end" });
        }
      } else if (start !== null) {
        issue(headFrom, headTo, "error", "Missing end time");
      }
    } else {
      end = parseClock(b);
      if (end === null) issue(headTo - b.length, headTo, "error", `${b} is not a time`);
    }
    if (start !== null && end !== null) {
      if (end < start) issue(headFrom, headTo, "error", "End time is before start time");
      else {
        minutes = end - start;
        if (minutes === 0) issue(headFrom, headTo, "warning", "Zero minutes");
      }
    }
  } else if (MINUTES_RE.test(head)) {
    tokens.push({ from: headFrom, to: headTo, kind: "minutes" });
    minutes = Number(head);
    if (/^0\d{3}$/.test(head)) {
      // 0800 is a start time missing its end, not 800 minutes: leave it out of the totals.
      minutes = null;
      issue(headFrom, headTo, "error", `Missing end time. Write a range like ${head}-0945, or minutes like 60`);
    } else if (minutes > 12 * 60) {
      issue(headFrom, headTo, "warning", `${formatMinutes(minutes)} is more than 12 hours`);
    } else if (minutes === 0) {
      issue(headFrom, headTo, "warning", "Zero minutes");
    }
  } else {
    issue(headFrom, headTo, "error", "Start the line with a time range like 0800-0945, or minutes like 60");
    return null;
  }

  let restEnd = s.length;
  let reported = false;
  const mark = MARK_RE.exec(s.slice(headTo));
  if (mark) {
    reported = true;
    restEnd = headTo + mark.index;
    const at = s.lastIndexOf(MARK);
    tokens.push({ from: at, to: at + MARK.length, kind: "mark" });
  }

  // Projects, then the comment from the first word that isn't one, or after a colon.
  const body = s.slice(headTo, restEnd);
  const refs: Ref[] = [];
  let commentAt = body.length;
  let colonAt = -1;
  for (const m of body.matchAll(/[^\s,]+/g)) {
    const c = findCommentColon(m[0]);
    const name = c >= 0 ? m[0].slice(0, c) : m[0];
    const isProject = name !== "" && (refs.length === 0 || looksLikeRef(name) || ctx.isKnown(name));
    if (isProject) {
      const from = headTo + m.index;
      refs.push({ text: name, from, to: from + name.length });
      tokens.push({ from, to: from + name.length, kind: "ref" });
    }
    if (c >= 0 && (isProject || name === "")) {
      colonAt = m.index + c;
      commentAt = colonAt + 1;
      break;
    }
    if (!isProject) {
      commentAt = m.index;
      break;
    }
  }
  if (refs.length === 0) issue(headFrom, headTo, "error", "Missing project after the time");

  const rest = body.slice(commentAt);
  const comment = rest.trim();
  const commentFrom = comment ? headTo + commentAt + (rest.length - rest.trimStart().length) : null;
  if (comment) tokens.push({ from: headTo + (colonAt >= 0 ? colonAt : commentAt), to: restEnd, kind: "comment" });

  tokens.sort((x, y) => x.from - y.from);
  return {
    entry: {
      line: i,
      date: null,
      head: { from: headFrom, to: headTo },
      start,
      end,
      minutes,
      open,
      refs,
      comment,
      commentFrom,
      reported,
    },
    tokens,
  };
}

export const SHORT_REF_RE = /^([A-Za-z][\w-]*)?#(\d+)$/; // #123, be#123
export const FULL_REF_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/; // owner/repo#123
export const URL_REF_RE = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/;

/** Shaped like a GitHub ref, whether or not its prefix is configured. */
export function looksLikeRef(s: string): boolean {
  return SHORT_REF_RE.test(s) || FULL_REF_RE.test(s) || URL_REF_RE.test(s);
}

// The first colon that isn't part of a URL's "://".
export function findCommentColon(s: string): number {
  for (let i = s.indexOf(":"); i >= 0; i = s.indexOf(":", i + 1)) {
    if (!s.startsWith("://", i)) return i;
  }
  return -1;
}

function finishDay(day: Day, issues: Issue[]) {
  day.minutes = day.entries.reduce((sum, e) => sum + (e.minutes ?? 0), 0);

  day.open = day.entries.some((e) => e.open && e.minutes !== null);

  // Time ranges, with running entries ending now.
  const ranges = day.entries
    .filter((e) => e.start !== null && e.minutes !== null && e.minutes > 0)
    .map((e) => ({ e, start: e.start!, end: e.start! + e.minutes! }))
    .sort((a, b) => a.start - b.start || a.e.line - b.e.line);
  if (ranges.length === 0) return;
  day.first = ranges[0].start;
  day.last = Math.max(...ranges.map((r) => r.end));

  const label = (r: (typeof ranges)[number]) =>
    `${formatClock(r.start)}-${r.e.open ? "now" : formatClock(r.end)}`;

  // Walk the ranges in time order. `reach` is the one that ends latest so far.
  let reach = ranges[0];
  for (const r of ranges.slice(1)) {
    const span = { line: r.e.line, from: r.e.head.from, to: r.e.head.to };
    if (r.start < reach.end) {
      issues.push({ ...span, severity: "warning", message: `Overlaps ${label(reach)} on line ${reach.e.line + 1}` });
    } else if (r.start > reach.end) {
      issues.push({
        ...span,
        severity: "info",
        message: `${formatMinutes(r.start - reach.end)} gap since ${formatClock(reach.end)}`,
      });
    }
    if (r.end > reach.end) reach = r;
  }
}

export function parseClock(s: string): number | null {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59 || h > 24 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

function isRealDate(y: number, m: number, d: number): boolean {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** 0945 */
export function formatClock(minutes: number): string {
  return String(Math.floor(minutes / 60)).padStart(2, "0") + String(minutes % 60).padStart(2, "0");
}

/** 1h 45m, 45m, 2h */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** Minutes after midnight, local time. */
export function minutesNow(d: Date = new Date()): number {
  return d.getHours() * 60 + d.getMinutes();
}

/** The local date as YYYY-MM-DD. */
export function localDate(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Wed */
export function weekday(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!isRealDate(y, m, d)) return "";
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
}
