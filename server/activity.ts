// What you did on GitHub on a given day, for the page's activity panel. Reads
// your activity feed through the gh CLI and keeps what it learns in
// activity.json. Server only.
//
// GitHub's feed (/users/<you>/events) holds only your last 300 events, and
// none older than 90 days. What's saved stays known after it drops out of
// the feed. The /time comments that reports post are left out.

import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { Activity, ActivityRow, DayActivity } from "../shared/activity.ts";
import { githubUrl } from "../shared/refs.ts";
import { refKey, type GithubInfo, type RefKey } from "../shared/tickets.ts";
import type { GraphQL } from "./github.ts";

/** One page of the feed, newest first. */
export type Feed = (page: number) => Promise<any[]>;

/** What GitHub says about issues and PRs: titles, states and the tickets PRs close. */
export interface Lookup {
  lookup(refs: RefKey[], maxAge: number): Promise<GithubInfo[]>;
}

const PER_PAGE = 100;
const PAGES = 3; // GitHub keeps 300 events
const FEED_DAYS = 90;
const MIN_GAP = 60_000; // read the feed at most once a minute,
const REFRESH_GAP = 10_000; // or every 10 s when asked to
const SETTLE = 60 * 60_000; // events can show up late: a day is final an hour after it ends
const BRANCH_RETRY = 60 * 60_000; // a branch with no PR may get one: ask again after an hour
const DAY_MS = 24 * 60 * 60_000;

type Interval = [from: number, to: number]; // ms

function ghApi(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", path], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("gh sent something that isn't JSON"));
      }
    });
  });
}

/** The feed of the account gh is logged in as. */
export function ghFeed(): Feed {
  let login: Promise<string> | null = null;
  return async (page) => {
    login ??= ghApi("user").then((u) => {
      if (typeof u?.login !== "string") throw new Error("gh didn't say who you are");
      return u.login as string;
    });
    let me: string;
    try {
      me = await login;
    } catch (err) {
      login = null; // ask again next time
      throw err;
    }
    return ghApi(`users/${me}/events?per_page=${PER_PAGE}&page=${page}`);
  };
}

const human = (s: string) => s.replace(/_/g, " ");

const REVIEW: Record<string, string> = {
  approved: "approved",
  changes_requested: "requested changes",
  commented: "reviewed",
  dismissed: "dismissed a review",
};

const OTHER: Record<string, string> = {
  CommitCommentEvent: "commented on a commit",
  ForkEvent: "forked",
  GollumEvent: "edited the wiki",
  MemberEvent: "changed members",
  PublicEvent: "made public",
  ReleaseEvent: "released",
};

/** One event from the feed, or null if it isn't worth showing. */
export function toActivity(e: any): Activity | null {
  const repo = e?.repo?.name;
  if ((typeof e?.id !== "string" && typeof e?.id !== "number") || typeof e.created_at !== "string" || typeof repo !== "string") {
    return null;
  }
  const p = e.payload ?? {};
  const base: Activity = {
    id: String(e.id),
    at: e.created_at,
    repo,
    verb: "",
    number: null,
    type: null,
    title: null,
    branch: null,
    url: null,
  };
  const num = (n: unknown) => (Number.isInteger(n) && (n as number) > 0 ? (n as number) : null);
  const pr = p.pull_request;
  const onPull = (verb: string, url?: string): Activity => ({
    ...base,
    verb,
    number: num(p.number ?? pr?.number),
    type: "pull",
    title: pr?.title ?? null,
    branch: pr?.head?.ref ?? null,
    url: url ?? null,
  });

  switch (e.type) {
    case "IssueCommentEvent":
      if (/^\s*\/time\s/.test(p.comment?.body ?? "")) return null; // a report's own comment
      return {
        ...base,
        verb: "commented",
        number: num(p.issue?.number),
        type: p.issue?.pull_request ? "pull" : "issue",
        title: p.issue?.title ?? null,
        url: p.comment?.html_url ?? null,
      };
    case "IssuesEvent":
      return {
        ...base,
        verb: human(p.action ?? "changed"),
        number: num(p.issue?.number),
        type: "issue",
        title: p.issue?.title ?? null,
        url: p.issue?.html_url ?? null,
      };
    case "PullRequestEvent":
      return onPull(p.action === "closed" && pr?.merged ? "merged" : human(p.action ?? "changed"));
    case "PullRequestReviewEvent":
      return onPull(REVIEW[p.review?.state] ?? "reviewed", p.review?.html_url);
    case "PullRequestReviewCommentEvent":
      return onPull("commented on code", p.comment?.html_url);
    case "PullRequestReviewThreadEvent":
      return onPull(`${human(p.action ?? "changed")} a thread`);
    case "PushEvent":
      return { ...base, verb: "pushed", branch: typeof p.ref === "string" ? p.ref.replace(/^refs\/heads\//, "") : null };
    case "CreateEvent":
    case "DeleteEvent":
      return {
        ...base,
        verb: `${e.type === "CreateEvent" ? "created" : "deleted"} ${p.ref_type ?? "ref"}`,
        branch: p.ref_type === "branch" && typeof p.ref === "string" ? p.ref : null,
      };
    case "WatchEvent":
      return null; // starring a repo isn't work
    default: {
      const name = String(e.type ?? "").replace(/Event$/, "");
      return { ...base, verb: OTHER[e.type] ?? (name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() || "did something") };
    }
  }
}

/** Sorted, with overlapping intervals joined. */
function merge(list: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [from, to] of [...list].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The parts of [from, to) that no interval of the merged `covered` reaches. */
export function gaps(from: number, to: number, covered: Interval[]): Interval[] {
  const out: Interval[] = [];
  let at = from;
  for (const [f, t] of covered) {
    if (at >= to || f >= to) break;
    if (t <= at) continue;
    if (f > at) out.push([at, f]);
    at = t;
  }
  if (at < to) out.push([at, to]);
  return out;
}

const minutesOf = (t: number) => {
  const d = new Date(t);
  return d.getHours() * 60 + d.getMinutes();
};

function branchUrl(repo: string, branch: string | null): string {
  if (!branch) return `https://github.com/${repo}`;
  return `https://github.com/${repo}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;
}

/** A day's activity as one row per issue or PR, or per branch with no PR, by when each was first touched. */
export function groupRows(items: Activity[]): ActivityRow[] {
  const rows = new Map<string, ActivityRow>();
  for (const a of [...items].sort((x, y) => Date.parse(x.at) - Date.parse(y.at))) {
    const key = a.number !== null ? refKey({ repo: a.repo, number: a.number }) : `${a.repo.toLowerCase()}@${a.branch ?? ""}`;
    const min = minutesOf(Date.parse(a.at));
    let row = rows.get(key);
    if (!row) {
      row = {
        repo: a.repo,
        number: a.number,
        type: a.type,
        branch: a.number === null ? a.branch : null,
        title: a.title,
        state: null,
        closes: [],
        first: min,
        last: min,
        verbs: [],
        url: "",
      };
      rows.set(key, row);
    }
    row.first = Math.min(row.first, min);
    row.last = Math.max(row.last, min);
    row.title ??= a.title;
    if (a.type === "pull") row.type = "pull";
    const v = row.verbs.find((x) => x.verb === a.verb);
    if (v) v.count++;
    else row.verbs.push({ verb: a.verb, count: 1 });
  }
  for (const r of rows.values()) {
    r.url =
      r.number !== null ? githubUrl({ kind: "github", repo: r.repo, number: r.number, type: r.type }) : branchUrl(r.repo, r.branch);
  }
  return [...rows.values()].sort((a, b) => a.first - b.first);
}

function branchQuery(pairs: { repo: string; branch: string }[]): string {
  const parts = pairs.map((p, i) => {
    const [owner, name] = p.repo.split("/");
    return `b${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequests(headRefName: ${JSON.stringify(p.branch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number headRepository { nameWithOwner } } } }`;
  });
  return `query {\n${parts.join("\n")}\n}`;
}

export interface ActivityOptions {
  feed: Feed;
  graphql: GraphQL;
  github: Lookup;
  infoMaxAge: number; // how old titles and labels may be, ms
  now?: () => number;
}

export class ActivityLog {
  private items = new Map<string, Activity>(); // by event id
  private covered: Interval[] = []; // times the saved items are complete for
  private branches = new Map<string, { number: number | null; at: number }>(); // "owner/repo:branch" -> its PR
  private triedAt = 0; // when the feed was last asked
  private readAt: number | null = null; // when it last answered
  private lastError: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private path: string;
  private opts: ActivityOptions;
  private now: () => number;

  constructor(path: string, opts: ActivityOptions) {
    this.path = path;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, "utf8"));
      for (const a of data.items ?? []) this.items.set(a.id, a);
      this.covered = merge(data.covered ?? []);
      for (const [k, v] of Object.entries(data.branches ?? {})) this.branches.set(k, v as { number: number | null; at: number });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Ignoring ${this.path}:`, err);
    }
  }

  /** What you did on `date` (YYYY-MM-DD, local). Reads the feed first unless the day is final. One at a time. */
  day(date: string, refresh = false): Promise<DayActivity> {
    const run = this.queue.then(() => this.run(date, refresh));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(date: string, refresh: boolean): Promise<DayActivity> {
    const [y, m, d] = date.split("-").map(Number);
    const start = new Date(y, m - 1, d).getTime();
    const end = new Date(y, m - 1, d + 1).getTime();

    if (start <= this.now() && !this.isFinal(start, end)) await this.readIfDue(refresh ? REFRESH_GAP : MIN_GAP);
    const now = this.now();

    const items = [...this.items.values()].filter((a) => {
      const t = Date.parse(a.at);
      return t >= start && t < end;
    });
    const pulls = await this.pullsFor(items);
    const rows = groupRows(
      items.map((a) => {
        const n = a.number === null && a.branch ? pulls.get(`${a.repo.toLowerCase()}:${a.branch}`) : null;
        return n ? { ...a, number: n, type: "pull" as const } : a;
      }),
    );
    await this.describe(rows);

    // The time since the feed was last read isn't missing, only not asked about yet.
    let until = Math.min(end, now);
    const latest = this.covered.at(-1)?.[1];
    if (latest !== undefined && latest >= start && latest < until) until = latest;
    const missing = start > now ? [] : gaps(start, until, this.covered);

    return {
      date,
      rows,
      missing: missing.map(([f, t]) => ({ from: minutesOf(f), to: t >= end ? 24 * 60 : minutesOf(t) })),
      final: this.isFinal(start, end),
      checkedAt: this.readAt,
      error: this.lastError,
    };
  }

  /** Reads the feed unless it was asked within the last minute, so what's in it is saved before it drops out. */
  keepUp(): Promise<void> {
    const run = this.queue.then(() => this.readIfDue(MIN_GAP));
    this.queue = run.catch(() => {});
    return run;
  }

  private async readIfDue(gap: number) {
    if (this.now() - this.triedAt < gap) return;
    this.triedAt = this.now();
    try {
      await this.read();
      this.lastError = null;
    } catch (err) {
      this.lastError = (err as Error).message;
    }
  }

  // Final once the feed was read an hour after the day ended, with nothing missing in between.
  private isFinal(start: number, end: number): boolean {
    return end + SETTLE <= this.now() && gaps(start, end + SETTLE, this.covered).length === 0;
  }

  // Newest first, until it reaches what an earlier read saw, or the feed's end.
  private async read() {
    const now = this.now();
    const latest = this.covered.at(-1)?.[1] ?? -Infinity;
    let oldest = now;
    let exhausted = false;
    for (let page = 1; page <= PAGES; page++) {
      const events = await this.opts.feed(page);
      if (!Array.isArray(events)) throw new Error("GitHub sent no events");
      for (const e of events) {
        const t = Date.parse(e?.created_at);
        if (Number.isFinite(t)) oldest = Math.min(oldest, t);
        const a = toActivity(e);
        if (a) this.items.set(a.id, a);
      }
      if (events.length < PER_PAGE) {
        exhausted = true;
        break;
      }
      if (oldest <= latest) break;
    }
    this.covered = merge([...this.covered, [exhausted ? now - FEED_DAYS * DAY_MS : oldest, now]]);
    this.readAt = now;
    await this.save();
  }

  // The PR for each branch pushed to, created or deleted. Unknown ones are asked about in one query.
  private async pullsFor(items: Activity[]): Promise<Map<string, number | null>> {
    const now = this.now();
    const pairs = new Map<string, { repo: string; branch: string }>();
    for (const a of items) {
      if (a.number === null && a.branch) pairs.set(`${a.repo.toLowerCase()}:${a.branch}`, { repo: a.repo, branch: a.branch });
    }
    const todo = [...pairs].filter(([k]) => {
      const c = this.branches.get(k);
      return !c || (c.number === null && now - c.at >= BRANCH_RETRY);
    });
    if (todo.length > 0) {
      try {
        const { data } = await this.opts.graphql(branchQuery(todo.map(([, p]) => p)));
        if (data) {
          todo.forEach(([k, p], i) => {
            const nodes: any[] = data[`b${i}`]?.pullRequests?.nodes ?? [];
            const pr = nodes.find((n) => n?.headRepository?.nameWithOwner?.toLowerCase() === p.repo.toLowerCase());
            this.branches.set(k, { number: pr?.number ?? null, at: now });
          });
          await this.save();
        }
      } catch {
        // The rows show the branch instead, and it's asked about next time.
      }
    }
    return new Map([...pairs.keys()].map((k) => [k, this.branches.get(k)?.number ?? null]));
  }

  // Titles, states and closed tickets, from the same cache the hover uses.
  private async describe(rows: ActivityRow[]) {
    const refs = rows.flatMap((r) => (r.number !== null ? [{ repo: r.repo, number: r.number }] : []));
    if (refs.length === 0) return;
    let info: Map<string, GithubInfo>;
    try {
      info = new Map((await this.opts.github.lookup(refs, this.opts.infoMaxAge)).map((i) => [refKey(i), i]));
    } catch {
      return; // the rows go without
    }
    for (const r of rows) {
      const i = r.number !== null ? info.get(refKey({ repo: r.repo, number: r.number })) : undefined;
      if (!i?.found) continue;
      Object.assign(r, { title: i.title, state: i.state, type: i.type, closes: i.closes });
      r.url = githubUrl({ kind: "github", repo: r.repo, number: r.number!, type: i.type });
    }
  }

  private async save() {
    const data = {
      version: 1,
      covered: this.covered,
      items: [...this.items.values()].sort((a, b) => a.at.localeCompare(b.at)),
      branches: Object.fromEntries(this.branches),
    };
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 1), "utf8");
    await rename(tmp, this.path);
  }
}
