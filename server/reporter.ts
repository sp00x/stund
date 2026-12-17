// Posts, updates and deletes the /time comments on tickets, and remembers
// which comments it posted in reported.json. Server only.

import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { readConfig } from "../shared/config.ts";
import { localDate, minutesNow, parse } from "../shared/parse.ts";
import { isKnownWord, resolveAll } from "../shared/refs.ts";
import { planReport, recordId, timeComment, type Action, type Plan, type PlanItem, type ReportRecord } from "../shared/report.ts";
import { refKey, type GithubInfo, type RefKey } from "../shared/tickets.ts";
import type { Github } from "./github.ts";

const RECENT_DAYS = 31; // refs used this recently are looked up afresh before a report
const APPLY_MAX_AGE = 5 * 60 * 1000; // posting reuses the preview's lookups

/** Comments on GitHub issues. */
export interface CommentApi {
  post(ticket: RefKey, body: string): Promise<{ id: number; url: string }>;
  /** False if the comment is gone. */
  update(ticket: RefKey, id: number, body: string): Promise<boolean>;
  /** A comment that's gone already counts as deleted. */
  remove(ticket: RefKey, id: number): Promise<void>;
}

class NotFound extends Error {}

function ghApi(args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", ...args], (err, stdout, stderr) => {
      if (!err) return resolve(stdout.trim() ? JSON.parse(stdout) : null);
      const message = (stderr || err.message).trim();
      reject(/HTTP 404/.test(message) ? new NotFound(message) : new Error(message));
    });
  });
}

export const ghComments: CommentApi = {
  async post(t, body) {
    const c = await ghApi(["-X", "POST", `repos/${t.repo}/issues/${t.number}/comments`, "-f", `body=${body}`]);
    return { id: c.id, url: c.html_url };
  },
  async update(t, id, body) {
    try {
      await ghApi(["-X", "PATCH", `repos/${t.repo}/issues/comments/${id}`, "-f", `body=${body}`]);
      return true;
    } catch (err) {
      if (err instanceof NotFound) return false;
      throw err;
    }
  },
  async remove(t, id) {
    try {
      await ghApi(["-X", "DELETE", `repos/${t.repo}/issues/comments/${id}`]);
    } catch (err) {
      if (!(err instanceof NotFound)) throw err;
    }
  },
};

/** Pretends to comment, and logs what it would have done. */
export function dryRunComments(log: (line: string) => void = console.log): CommentApi {
  let next = 1;
  const where = (t: RefKey) => `${t.repo}#${t.number}`;
  return {
    async post(t, body) {
      const id = next++;
      log(`[dry run] post on ${where(t)}: ${body}`);
      return { id, url: `https://github.com/${t.repo}/issues/${t.number}#dry-run-${id}` };
    },
    async update(t, id, body) {
      log(`[dry run] update comment ${id} on ${where(t)}: ${body}`);
      return true;
    },
    async remove(t, id) {
      log(`[dry run] delete comment ${id} on ${where(t)}`);
    },
  };
}

export interface Confirmed {
  id: string;
  action: Action;
  hours: string;
}

export interface Result {
  id: string;
  ok: boolean;
  url?: string;
  error?: string;
}

export interface Mark {
  line: number;
  text: string; // the line as it was, so the page marks it only if it's unchanged
}

export class Reporter {
  private records = new Map<string, ReportRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private path: string;
  private github: Pick<Github, "lookup">;
  private api: CommentApi;
  private now: () => number;

  constructor(path: string, github: Pick<Github, "lookup">, api: CommentApi, now = Date.now) {
    this.path = path;
    this.github = github;
    this.api = api;
    this.now = now;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, "utf8"));
      for (const r of data.items ?? []) this.records.set(recordId(r), r);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // never lose track of posted comments
    }
  }

  /** What a report would post, update and delete. Looks up recent refs afresh. */
  plan(hours: string, configText: string): Promise<Plan> {
    return this.serial(() => this.compute(hours, configText, 0));
  }

  /**
   * Carries out the confirmed items of a plan. An item whose action or hours
   * have changed since the preview is skipped. Returns the lines to mark ✓:
   * those whose every ticket-day is now reported.
   */
  apply(hours: string, configText: string, confirmed: Confirmed[]): Promise<{ results: Result[]; mark: Mark[] }> {
    return this.serial(async () => {
      const plan = await this.compute(hours, configText, APPLY_MAX_AGE);
      const items = new Map(plan.items.map((i) => [i.id, i]));
      const done = new Set(plan.upToDate);
      const results: Result[] = [];
      for (const c of confirmed) {
        const item = items.get(c.id);
        if (!item || item.action !== c.action || item.hours !== c.hours) {
          results.push({ id: c.id, ok: false, error: "Changed since the preview. Open the report again." });
          continue;
        }
        try {
          const url = await this.perform(item);
          results.push({ id: c.id, ok: true, url });
          done.add(c.id);
        } catch (err) {
          results.push({ id: c.id, ok: false, error: (err as Error).message });
        }
      }
      const lines = hours.split("\n");
      const mark = plan.lineIds
        .filter(([, ids]) => ids.every((id) => done.has(id)))
        .map(([line]) => ({ line, text: lines[line] }));
      return { results, mark };
    });
  }

  private async perform(item: PlanItem): Promise<string | undefined> {
    const body = timeComment(item.hours, item.date);
    const now = this.now();
    const { record } = item;
    if (item.action === "delete") {
      await this.api.remove(item.ticket, record!.commentId);
      this.records.delete(item.id);
      await this.save();
      return undefined;
    }
    if (item.action === "update" && (await this.api.update(item.ticket, record!.commentId, body))) {
      this.records.set(item.id, { ...record!, hours: item.hours, updatedAt: now });
      await this.save();
      return record!.url;
    }
    // A new comment, or the old one is gone.
    const { id, url } = await this.api.post(item.ticket, body);
    const { repo, number } = item.ticket;
    this.records.set(item.id, { repo, number, date: item.date, hours: item.hours, commentId: id, url, postedAt: now, updatedAt: now });
    await this.save();
    return url;
  }

  private async compute(hours: string, configText: string, recentMaxAge: number): Promise<Plan> {
    const { config } = readConfig(configText);
    if (!config) throw new Error("config.toml can't be read. Fix it first.");
    // Read the hours by the reporter's clock, so which entry is still open
    // agrees with the window below.
    const now = this.now();
    const parsed = parse(hours, { today: localDate(new Date(now)), now: minutesNow(new Date(now)), isKnown: isKnownWord(config) });
    const resolution = resolveAll(parsed, config);

    // Refs on recent lines not yet reported are looked up afresh: labels and
    // closing refs may have changed. Others come from the cache when there.
    const since = localDate(new Date(now - RECENT_DAYS * 24 * 60 * 60 * 1000));
    const fresh: RefKey[] = [];
    const cached: RefKey[] = [...this.records.values()].map(({ repo, number }) => ({ repo, number }));
    for (const day of parsed.days) {
      for (const e of day.entries) {
        const into = !e.reported && !e.open && day.date >= since ? fresh : cached;
        for (const r of resolution.refs.get(e.line) ?? []) {
          for (const t of r.targets) if (t.kind === "github") into.push({ repo: t.repo, number: t.number });
        }
      }
    }
    const info = new Map<string, GithubInfo>();
    for (const i of await this.github.lookup(cached, Infinity)) info.set(refKey(i), i);
    for (const i of await this.github.lookup(fresh, recentMaxAge)) info.set(refKey(i), i);

    return planReport({ text: hours, parsed, resolution, config, info, records: [...this.records.values()] });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async save() {
    const items = [...this.records.values()].sort((a, b) => a.date.localeCompare(b.date) || recordId(a).localeCompare(recordId(b)));
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, items }, null, 1), "utf8");
    await rename(tmp, this.path);
  }
}
