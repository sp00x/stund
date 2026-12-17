import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readConfig } from "../shared/config.ts";
import { TEST_CONFIG_TEXT } from "./fixture.ts";
import { parse } from "../shared/parse.ts";
import { isKnownWord, resolveAll } from "../shared/refs.ts";
import { formatHours, planReport, type ReportRecord } from "../shared/report.ts";
import { Reporter, type CommentApi } from "../server/reporter.ts";
import { refKey, type GithubInfo, type RefKey } from "../shared/tickets.ts";

const CONFIG_TEXT = TEST_CONFIG_TEXT.replace("labels = []", 'labels = ["wp:*"]').replace(
  "[aliases]\n",
  '[aliases]\nboth = ["#1", "#3"]\n',
);
const config = readConfig(CONFIG_TEXT).config!;

const T = "7Mountains/7m-tickets";
const BE = "7Mountains/7m-backend";
const id = (n: number, date: string) => `${refKey({ repo: T, number: n })}@${date}`;

const issue = (n: number, labels: string[]): GithubInfo => ({
  repo: T,
  number: n,
  found: true,
  type: "issue",
  title: `Ticket ${n}`,
  state: "OPEN",
  labels,
  closes: [],
  fetchedAt: 0,
});

const pull = (repo: string, n: number, closes: number[]): GithubInfo => ({
  repo,
  number: n,
  found: true,
  type: "pull",
  title: `PR ${n}`,
  state: "OPEN",
  labels: [],
  closes: closes.map((number) => ({ repo: T, number })),
  fetchedAt: 0,
});

// #1 and #3 are reported, #2 isn't. be#7 closes #1 and #3, be#9 closes #1 and #2.
const GITHUB = [issue(1, ["wp:story"]), issue(2, ["bug"]), issue(3, ["WP:media"]), pull(BE, 7, [1, 3]), pull(BE, 9, [1, 2])];
const infoMap = (items: GithubInfo[]) => new Map(items.map((i) => [refKey(i), i]));

function plan(text: string, records: ReportRecord[] = [], info = infoMap(GITHUB)) {
  const parsed = parse(text, { today: "2026-12-16", now: 11 * 60, isKnown: isKnownWord(config) });
  return planReport({ text, parsed, resolution: resolveAll(parsed, config), config, info, records });
}

const record = (n: number, date: string, hours: string, commentId = 100 + n): ReportRecord => ({
  repo: T,
  number: n,
  date,
  hours,
  commentId,
  url: `https://github.com/${T}/issues/${n}#issuecomment-${commentId}`,
  postedAt: 1,
  updatedAt: 1,
});

test("rounds to whole steps and writes hours", () => {
  assert.equal(formatHours(105, 5, 2), "1.75");
  assert.equal(formatHours(22, 5, 2), "0.33");
  assert.equal(formatHours(2, 5, 2), "");
  assert.equal(formatHours(45, 15, 1), "0.8");
});

test("plans one comment per ticket per day, splitting lines across refs and the tickets PRs close", () => {
  const text = [
    "2026-12-15",
    "0800-0930 #1: a", // 90 to #1
    "60 be#7 #2: b", // 30 to be#7: 15 to #1, 15 to #3; 30 to #2, which isn't reported
    "30 both", // 15 to #1, 15 to #3
    "15 lunch",
    "2026-12-16",
    "0800-0822 #1", // 22, rounds to 20
    "1000- #1", // running: not yet
  ].join("\n");
  const p = plan(text);
  assert.deepEqual(
    p.items.map((i) => [i.id, i.action, i.hours, i.sources.map((s) => [s.line, s.minutes])]),
    [
      [id(1, "2026-12-15"), "post", "2.00", [[1, 90], [2, 15], [3, 15]]],
      [id(3, "2026-12-15"), "post", "0.50", [[2, 15], [3, 15]]],
      [id(1, "2026-12-16"), "post", "0.33", [[6, 22]]],
    ],
  );
  assert.equal(p.items[0].title, "Ticket 1");
  assert.deepEqual(p.lineIds, [
    [1, [id(1, "2026-12-15")]],
    [2, [id(1, "2026-12-15"), id(3, "2026-12-15")]],
    [3, [id(1, "2026-12-15"), id(3, "2026-12-15")]],
    [6, [id(1, "2026-12-16")]],
  ]);
  assert.deepEqual(p.unsure, []);
});

test("a PR's time goes only to the tickets it closes that are reported", () => {
  const text = ["2026-12-15", "60 be#9"].join("\n");
  const p = plan(text);
  assert.deepEqual(p.items.map((i) => [i.id, i.action, i.hours]), [[id(1, "2026-12-15"), "post", "1.00"]]);
  assert.deepEqual(p.lineIds, [[1, [id(1, "2026-12-15")]]]);

  // A ticket that has lost its label keeps its share of a day it has a comment for.
  const kept = plan(text, [record(2, "2026-12-15", "0.50")]);
  assert.deepEqual(kept.items.map((i) => [i.id, i.action, i.hours]), [[id(1, "2026-12-15"), "post", "0.50"]]);
  assert.deepEqual(kept.upToDate, [id(2, "2026-12-15")]);
});

test("updates and deletes comments it posted, and leaves the rest", () => {
  const text = [
    "2026-12-14",
    "60 #1 ✓", // posted as 1.00: up to date
    "30 #3 ✓", // posted as 1.00: now 0.50
    "2026-12-15",
    "45 #2 ✓", // #2 lost its label after it was posted: still kept up to date
    "45 #1 ✓", // marked, but never posted by us: left alone
  ].join("\n");
  const records = [
    record(1, "2026-12-14", "1.00"),
    record(3, "2026-12-14", "1.00"),
    record(2, "2026-12-15", "0.50"),
    record(3, "2026-12-15", "0.25"), // its line is gone: delete
    record(1, "2026-11-01", "3.00"), // its day isn't in the file: leave it
  ];
  const p = plan(text, records);
  assert.deepEqual(
    p.items.map((i) => [i.id, i.action, i.hours, i.record?.hours]),
    [
      [id(3, "2026-12-14"), "update", "0.50", "1.00"],
      [id(2, "2026-12-15"), "update", "0.75", "0.50"],
      [id(3, "2026-12-15"), "delete", "", "0.25"],
    ],
  );
  assert.deepEqual(p.upToDate.sort(), [id(1, "2026-12-14"), id(1, "2026-12-15")].sort());
  assert.deepEqual(p.lineIds, []); // all marked already
});

test("leaves out days with refs GitHub hasn't answered for", () => {
  const text = ["2026-12-15", "60 #1", "60 be#8", "2026-12-16", "60 #1"].join("\n");
  const p = plan(text, [record(1, "2026-12-15", "1.00")]);
  assert.deepEqual(p.items.map((i) => i.id), [id(1, "2026-12-16")]);
  assert.deepEqual(p.unsure, [{ date: "2026-12-15", refs: [{ repo: BE, number: 8 }] }]);
  assert.deepEqual(p.lineIds, [[4, [id(1, "2026-12-16")]]]);

  // Not found is an answer: its time goes nowhere.
  const notFound: GithubInfo = { repo: BE, number: 8, found: false, error: "Not found on GitHub", fetchedAt: 0 };
  const p2 = plan(text, [], infoMap([...GITHUB, notFound]));
  assert.deepEqual(p2.items.map((i) => [i.id, i.hours]), [
    [id(1, "2026-12-15"), "1.00"],
    [id(1, "2026-12-16"), "1.00"],
  ]);
});

// ---- the reporter ----

function fakeLookup(items: GithubInfo[]) {
  const map = infoMap(items);
  const calls: [string[], number][] = [];
  return {
    calls,
    async lookup(refs: RefKey[], maxAge: number) {
      calls.push([refs.map(refKey), maxAge]);
      const out = refs.flatMap((r) => map.get(refKey(r)) ?? []);
      const closes = out.flatMap((i) => (i.found ? i.closes : []));
      return [...out, ...closes.flatMap((r) => map.get(refKey(r)) ?? [])];
    },
  };
}

function fakeComments() {
  const log: string[] = [];
  const live = new Map<number, string>();
  let next = 500;
  const api: CommentApi = {
    async post(t, body) {
      const id = next++;
      live.set(id, body);
      log.push(`post ${t.repo}#${t.number} ${body}`);
      return { id, url: `https://github.com/${t.repo}/issues/${t.number}#issuecomment-${id}` };
    },
    async update(t, id, body) {
      log.push(`update ${t.repo}#${t.number} ${id} ${body}`);
      if (!live.has(id)) return false;
      live.set(id, body);
      return true;
    },
    async remove(t, id) {
      log.push(`delete ${t.repo}#${t.number} ${id}`);
      live.delete(id);
    },
  };
  return { api, log, live };
}

async function reporter(comments = fakeComments()) {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "hours-report-")), "reported.json");
  const r = new Reporter(file, fakeLookup(GITHUB), comments.api, () => new Date("2026-12-16T12:00:00").getTime());
  await r.load();
  return { r, file, ...comments };
}

const confirmAll = (items: { id: string; action: any; hours: string }[]) =>
  items.map(({ id, action, hours }) => ({ id, action, hours }));

test("posts the plan, marks the lines, and remembers what it posted", async () => {
  const { r, file, log } = await reporter();
  const text = ["2026-12-15", "60 #1: a", "30 #2: not reported", "30 be#7"].join("\n");
  const p = await r.plan(text, CONFIG_TEXT);
  assert.deepEqual(p.items.map((i) => [i.id, i.action, i.hours]), [
    [id(1, "2026-12-15"), "post", "1.25"],
    [id(3, "2026-12-15"), "post", "0.25"],
  ]);

  const { results, mark } = await r.apply(text, CONFIG_TEXT, confirmAll(p.items));
  assert.deepEqual(results.map((x) => x.ok), [true, true]);
  assert.deepEqual(log, [`post ${T}#1 /time 1.25 2026-12-15`, `post ${T}#3 /time 0.25 2026-12-15`]);
  assert.deepEqual(mark, [
    { line: 1, text: "60 #1: a" },
    { line: 3, text: "30 be#7" },
  ]);
  const saved = JSON.parse(await readFile(file, "utf8")).items;
  assert.deepEqual(saved.map((x: ReportRecord) => [x.number, x.date, x.hours, x.commentId]), [
    [1, "2026-12-15", "1.25", 500],
    [3, "2026-12-15", "0.25", 501],
  ]);

  // Marked, the lines need nothing more. Reloaded, it still knows what it posted.
  const marked = ["2026-12-15", "60 #1: a ✓", "30 #2: not reported", "30 be#7 ✓"].join("\n");
  assert.deepEqual((await r.plan(marked, CONFIG_TEXT)).items, []);
  const again = new Reporter(file, fakeLookup(GITHUB), fakeComments().api);
  await again.load();
  const edited = marked.replace("60 #1", "90 #1");
  assert.deepEqual((await again.plan(edited, CONFIG_TEXT)).items.map((i) => [i.action, i.hours]), [["update", "1.75"]]);
});

test("looks up recent unreported refs afresh, the rest from the cache", async () => {
  const lookup = fakeLookup(GITHUB);
  const r = new Reporter("/nonexistent/reported.json", lookup, fakeComments().api, () => new Date("2026-12-16T12:00:00").getTime());
  const text = ["2026-10-01", "60 #2", "2026-12-15", "60 #1", "30 #3 ✓", "2026-12-16", "1000- be#7"].join("\n");
  await r.plan(text, CONFIG_TEXT);
  assert.deepEqual(lookup.calls, [
    [[refKey({ repo: T, number: 2 }), refKey({ repo: T, number: 3 }), refKey({ repo: BE, number: 7 })], Infinity],
    [[refKey({ repo: T, number: 1 })], 0],
  ]);
});

test("reposts when its comment is gone, deletes, and skips what changed since the preview", async () => {
  const c = fakeComments();
  const { r, log, live } = await reporter(c);
  const day = (lines: string[]) => ["2026-12-15", ...lines].join("\n");
  const first = day(["60 #1", "60 #3"]);
  await r.apply(first, CONFIG_TEXT, confirmAll((await r.plan(first, CONFIG_TEXT)).items));
  log.length = 0;

  live.delete(500); // someone deleted the comment on #1
  const second = day(["90 #1 ✓", "15 #2 ✓"]);
  const p = await r.plan(second, CONFIG_TEXT);
  assert.deepEqual(p.items.map((i) => [i.id, i.action, i.hours]), [
    [id(1, "2026-12-15"), "update", "1.50"],
    [id(3, "2026-12-15"), "delete", ""],
  ]);
  // The preview said 1.25 for #1, which is no longer what the file says.
  const confirmed = [{ ...p.items[0], hours: "1.25" }, p.items[1]];
  const { results } = await r.apply(second, CONFIG_TEXT, confirmAll(confirmed));
  assert.deepEqual(results.map((x) => [x.ok, x.error ?? ""]), [
    [false, "Changed since the preview. Open the report again."],
    [true, ""],
  ]);
  assert.deepEqual(log, [`delete ${T}#3 501`]);

  log.length = 0;
  const { results: again } = await r.apply(second, CONFIG_TEXT, confirmAll([p.items[0]]));
  assert.deepEqual(again.map((x) => x.ok), [true]);
  assert.deepEqual(log, [`update ${T}#1 500 /time 1.50 2026-12-15`, `post ${T}#1 /time 1.50 2026-12-15`]);
  assert.deepEqual((await r.plan(second, CONFIG_TEXT)).items, []);
});

test("refuses to plan with a config it can't read", async () => {
  const { r } = await reporter();
  await assert.rejects(r.plan("2026-12-15\n60 #1", "[report\n"), /config.toml can't be read/);
});
