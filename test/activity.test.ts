import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActivityLog, gaps, toActivity, type Feed, type Lookup } from "../server/activity.ts";
import type { GraphQL } from "../server/github.ts";
import type { GithubInfo, RefKey } from "../shared/tickets.ts";

// Local times, so the tests pass in any time zone.
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m);
const iso = (day: number, h: number, m = 0) => at(day, h, m).toISOString();

let nextId = 1;
const ev = (type: string, created: string, repo: string, payload: any) => ({
  id: String(nextId++),
  type,
  created_at: created,
  repo: { name: repo },
  payload,
});
const comment = (created: string, repo: string, number: number, body = "Looks good", pull = false) =>
  ev("IssueCommentEvent", created, repo, {
    action: "created",
    issue: { number, title: `Issue ${number}`, ...(pull && { pull_request: {} }) },
    comment: { body, html_url: `https://github.com/${repo}/issues/${number}#c` },
  });
const review = (created: string, repo: string, number: number, state: string) =>
  ev("PullRequestReviewEvent", created, repo, {
    action: "created",
    pull_request: { number, head: { ref: "feature" } },
    review: { state, html_url: `https://github.com/${repo}/pull/${number}#r` },
  });
const push = (created: string, repo: string, branch: string) =>
  ev("PushEvent", created, repo, { ref: `refs/heads/${branch}`, head: "abc", before: "def" });

test("reads the feed's events, and leaves out /time comments and stars", () => {
  assert.equal(toActivity(comment(iso(16, 9), "o/t", 1, "/time 1.5 2026-12-16")), null);
  assert.equal(toActivity(ev("WatchEvent", iso(16, 9), "o/t", { action: "started" })), null);

  const c = toActivity(comment(iso(16, 9), "o/t", 1))!;
  assert.deepEqual([c.verb, c.number, c.type, c.title], ["commented", 1, "issue", "Issue 1"]);
  assert.equal(toActivity(comment(iso(16, 9), "o/be", 5, "ok", true))!.type, "pull");

  const r = toActivity(review(iso(16, 9), "o/be", 5, "changes_requested"))!;
  assert.deepEqual([r.verb, r.number, r.type, r.branch], ["requested changes", 5, "pull", "feature"]);

  const merged = ev("PullRequestEvent", iso(16, 9), "o/be", { action: "merged", number: 5, pull_request: { number: 5 } });
  assert.equal(toActivity(merged)!.verb, "merged");
  const closed = ev("PullRequestEvent", iso(16, 9), "o/be", { action: "closed", number: 5, pull_request: { number: 5, merged: true } });
  assert.equal(toActivity(closed)!.verb, "merged");
  const asked = ev("PullRequestEvent", iso(16, 9), "o/be", { action: "review_requested", number: 5, pull_request: { number: 5 } });
  assert.equal(toActivity(asked)!.verb, "review requested");

  const p = toActivity(push(iso(16, 9), "o/be", "5496-upload/dims"))!;
  assert.deepEqual([p.verb, p.number, p.branch], ["pushed", null, "5496-upload/dims"]);
  const created = toActivity(ev("CreateEvent", iso(16, 9), "o/be", { ref: "x", ref_type: "branch" }))!;
  assert.deepEqual([created.verb, created.branch], ["created branch", "x"]);
  assert.equal(toActivity(ev("ReleaseEvent", iso(16, 9), "o/be", {}))!.verb, "released");
  assert.equal(toActivity({ type: "PushEvent" }), null);
});

test("finds the parts of a time no interval covers", () => {
  assert.deepEqual(gaps(0, 100, []), [[0, 100]]);
  assert.deepEqual(gaps(0, 100, [[-10, 200]]), []);
  assert.deepEqual(gaps(0, 100, [[10, 20], [50, 200]]), [[0, 10], [20, 50]]);
  assert.deepEqual(gaps(0, 100, [[-10, 30], [200, 300]]), [[30, 100]]);
});

// A feed of `events`, newest first, 100 to a page, with GitHub's 300 at most.
function fakeFeed(events: any[]) {
  const pages: number[] = [];
  const feed: Feed = async (page) => {
    pages.push(page);
    const newest = [...events].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 300);
    return newest.slice((page - 1) * 100, page * 100);
  };
  return { feed, pages };
}

// Branches with PRs, as "owner/repo:branch" -> number.
function fakePulls(pulls: Record<string, number>) {
  const calls: string[][] = [];
  const graphql: GraphQL = async (query) => {
    const asked = [...query.matchAll(/(b\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ pullRequests\(headRefName: ("[^"]*")/g)];
    calls.push(asked.map((m) => `${m[2]}/${m[3]}:${JSON.parse(m[4])}`));
    const data: Record<string, any> = {};
    for (const [, alias, owner, name, branch] of asked) {
      const n = pulls[`${owner}/${name}:${JSON.parse(branch)}`];
      data[alias] = { pullRequests: { nodes: n ? [{ number: n, headRepository: { nameWithOwner: `${owner}/${name}` } }] : [] } };
    }
    return { data };
  };
  return { graphql, calls };
}

const fakeLookup = (titles: Record<string, string>, closes: Record<string, RefKey[]> = {}): Lookup => ({
  async lookup(refs) {
    return refs.map((r): GithubInfo => {
      const key = `${r.repo}#${r.number}`;
      const pull = key in closes;
      return { ...r, found: true, type: pull ? "pull" : "issue", title: titles[key] ?? "?", state: "OPEN", labels: [], closes: closes[key] ?? [], fetchedAt: 0 };
    });
  },
});

const tempFile = async () => path.join(await mkdtemp(path.join(tmpdir(), "hours-activity-")), "activity.json");

test("groups a day by issue, PR or branch, with pushes under their PR, and keeps it", async () => {
  const events = [
    comment(iso(16, 9, 12), "o/t", 1),
    comment(iso(16, 9, 20), "o/t", 1, "/time 0.5 2026-12-16"),
    review(iso(16, 10), "o/be", 5, "approved"),
    ev("PullRequestReviewCommentEvent", iso(16, 10, 5), "o/be", { action: "created", pull_request: { number: 5 }, comment: {} }),
    ev("PullRequestReviewCommentEvent", iso(16, 10, 6), "o/be", { action: "created", pull_request: { number: 5 }, comment: {} }),
    push(iso(16, 11), "o/be", "feature"),
    push(iso(16, 11, 30), "me/notes", "main"),
    comment(iso(16, 8, 30), "o/t", 2),
    comment(iso(17, 9), "o/t", 3), // the next day
  ];
  const { feed, pages } = fakeFeed(events);
  const { graphql, calls } = fakePulls({ "o/be:feature": 5 });
  const file = await tempFile();
  let now = at(17, 12).getTime();
  const opts = {
    feed,
    graphql,
    github: fakeLookup({ "o/be#5": "Record dimensions", "o/t#1": "Upload" }, { "o/be#5": [{ repo: "o/t", number: 1 }] }),
    infoMaxAge: 60_000,
    now: () => now,
  };
  const log = new ActivityLog(file, opts);

  const day = await log.day("2026-12-16");
  assert.deepEqual(pages, [1]);
  assert.deepEqual(calls.map((c) => c.sort()), [["me/notes:main", "o/be:feature"]]);
  assert.equal(day.final, true);
  assert.deepEqual(day.missing, []);
  assert.equal(day.error, null);
  assert.deepEqual(
    day.rows.map((r) => [r.repo, r.number, r.branch, r.title, r.first, r.last, r.verbs.map((v) => `${v.verb}×${v.count}`).join(", ")]),
    [
      ["o/t", 2, null, "?", 8 * 60 + 30, 8 * 60 + 30, "commented×1"],
      ["o/t", 1, null, "Upload", 9 * 60 + 12, 9 * 60 + 12, "commented×1"],
      ["o/be", 5, null, "Record dimensions", 10 * 60, 11 * 60, "approved×1, commented on code×2, pushed×1"],
      ["me/notes", null, "main", null, 11 * 60 + 30, 11 * 60 + 30, "pushed×1"],
    ],
  );
  const pr = day.rows[2];
  assert.equal(pr.url, "https://github.com/o/be/pull/5");
  assert.deepEqual(pr.closes, [{ repo: "o/t", number: 1 }]);
  assert.equal(day.rows[3].url, "https://github.com/me/notes/tree/main");

  // A final day isn't asked about again, even by a new instance reading the file.
  now += 10 * 60_000;
  await log.day("2026-12-16", true);
  const again = new ActivityLog(file, { ...opts, feed: async () => assert.fail("should use the file"), graphql: async () => assert.fail("should know the branches") });
  await again.load();
  const saved = await again.day("2026-12-16");
  assert.deepEqual(pages, [1]);
  assert.deepEqual(saved.rows.map((r) => r.number), [2, 1, 5, null]);

  // Today isn't final: it's asked about again after a minute, or after 10 s when asked to refresh.
  const today = await log.day("2026-12-17");
  assert.equal(today.final, false);
  assert.deepEqual(pages, [1, 1]);
  now += 20_000;
  await log.day("2026-12-17");
  assert.deepEqual(pages, [1, 1]);
  await log.day("2026-12-17", true);
  assert.deepEqual(pages, [1, 1, 1]);

  // Nothing is asked about a day to come.
  assert.deepEqual((await log.day("2026-12-24", true)).rows, []);
  assert.deepEqual(pages, [1, 1, 1]);
});

test("reads only as far back as it needs, and says what the feed no longer reaches", async () => {
  // 300 comments, one every 10 minutes back from 17 Dec 12:00: the feed reaches back to 15 Dec 10:10.
  const newest = at(17, 12).getTime();
  const events = Array.from({ length: 300 }, (_, i) => comment(new Date(newest - i * 10 * 60_000).toISOString(), "o/t", 1));
  const { feed, pages } = fakeFeed(events);
  let now = newest;
  const log = new ActivityLog(await tempFile(), { feed, graphql: fakePulls({}).graphql, github: fakeLookup({}), infoMaxAge: 0, now: () => now });

  const partial = await log.day("2026-12-15");
  assert.deepEqual(pages, [1, 2, 3]);
  assert.deepEqual(partial.missing, [{ from: 0, to: 10 * 60 + 10 }]);
  assert.equal(partial.final, false);

  const gone = await log.day("2026-12-14");
  assert.deepEqual(gone.rows, []);
  assert.deepEqual(gone.missing, [{ from: 0, to: 24 * 60 }]);

  // Two minutes on, the first page reaches what the last read saw: no need for more.
  now += 2 * 60_000;
  events.push(comment(new Date(now - 30_000).toISOString(), "o/t", 2));
  await log.day("2026-12-17");
  assert.deepEqual(pages, [1, 2, 3, 1]);
  // What was saved stays known after it drops out of the feed.
  assert.deepEqual((await log.day("2026-12-15")).missing, [{ from: 0, to: 10 * 60 + 10 }]);
});

test("a feed that fails leaves the saved activity, says why, and isn't asked again for a minute", async () => {
  let calls = 0;
  let now = at(17, 12).getTime();
  const feed: Feed = async () => {
    calls++;
    throw new Error("gh: not logged in");
  };
  const log = new ActivityLog(await tempFile(), { feed, graphql: fakePulls({}).graphql, github: fakeLookup({}), infoMaxAge: 0, now: () => now });
  const day = await log.day("2026-12-17");
  assert.equal(day.error, "gh: not logged in");
  assert.deepEqual(day.missing, [{ from: 0, to: 12 * 60 }]);
  await log.day("2026-12-17");
  await log.keepUp();
  assert.equal(calls, 1);
  now += 61_000;
  await log.day("2026-12-17");
  assert.equal(calls, 2);
  now += 61_000;
  await log.keepUp();
  assert.equal(calls, 3);
});
