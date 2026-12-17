import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../shared/config.ts";
import { isExcluded, type ActivityRow } from "../shared/activity.ts";
import { parse } from "../shared/parse.ts";
import { isKnownWord, resolveAll } from "../shared/refs.ts";
import type { GithubInfo } from "../shared/tickets.ts";
import { entryLine, insertEntry, isLogged, loggedKeys, refText } from "../frontend/activityEdit.ts";
import { TEST_CONFIG_TEXT } from "./fixture.ts";

const config = readConfig(TEST_CONFIG_TEXT).config!;
const prefixes = config.prefixes;

const row = (over: Partial<ActivityRow>): ActivityRow => ({
  repo: "7Mountains/7m-backend",
  number: 4043,
  type: "pull",
  branch: null,
  title: "Upload retry",
  state: "OPEN",
  closes: [],
  first: 9 * 60 + 12,
  last: 9 * 60 + 12,
  verbs: [{ verb: "approved", count: 1 }],
  url: "https://github.com/7Mountains/7m-backend/pull/4043",
  ...over,
});

test("writes refs with the repo's prefix, or in full", () => {
  assert.equal(refText("7Mountains/7m-backend", 12, prefixes), "be#12");
  assert.equal(refText("7mountains/7M-TICKETS", 5, prefixes), "#5");
  assert.equal(refText("someone/else", 3, prefixes), "someone/else#3");
});

test("writes an entry for a row, open-ended when it has one time", () => {
  assert.deepEqual(entryLine(row({}), prefixes), { text: "0912- be#4043: approved", cursor: 5 });

  const range = entryLine(row({ last: 11 * 60 + 40, verbs: [{ verb: "approved", count: 1 }, { verb: "pushed", count: 3 }] }), prefixes);
  assert.equal(range.text, "0912-1140 be#4043: approved, pushed");
  assert.equal(range.cursor, range.text.length);

  const branch = entryLine(row({ repo: "me/notes", number: null, type: null, branch: "main", verbs: [{ verb: "pushed", count: 1 }] }), prefixes);
  assert.equal(branch.text, "0912- notes: pushed (main)");
});

const apply = (text: string, e: { from: number; insert: string }) => text.slice(0, e.from) + e.insert + text.slice(e.from);

function add(text: string, date: string, start: number, line = "NEW") {
  const day = parse(text, { today: "2030-01-01" }).days.find((d) => d.date === date)!;
  const e = insertEntry(text, day, { text: line, cursor: 1 }, start);
  const out = apply(text, e);
  assert.equal(out.slice(e.cursor - 1, e.cursor + line.length - 1), line, "the cursor is in the new line");
  return out;
}

test("adds the entry to its day in time order", () => {
  const text = "2026-12-16\n\n0800-0900 #1\n1000-1100 #2\n\n2026-12-17\n\n0800-0900 #3\n";
  assert.equal(add(text, "2026-12-16", 9 * 60 + 12), "2026-12-16\n\n0800-0900 #1\nNEW\n1000-1100 #2\n\n2026-12-17\n\n0800-0900 #3\n");
  assert.equal(add(text, "2026-12-16", 7 * 60), "2026-12-16\n\nNEW\n0800-0900 #1\n1000-1100 #2\n\n2026-12-17\n\n0800-0900 #3\n");
  assert.equal(add(text, "2026-12-16", 12 * 60), "2026-12-16\n\n0800-0900 #1\n1000-1100 #2\nNEW\n\n2026-12-17\n\n0800-0900 #3\n");
  assert.equal(add(text, "2026-12-17", 12 * 60), "2026-12-16\n\n0800-0900 #1\n1000-1100 #2\n\n2026-12-17\n\n0800-0900 #3\nNEW\n");
});

test("adds the first entry of a day under its date, with a blank line before the next day", () => {
  assert.equal(add("2026-12-17\n\n", "2026-12-17", 600), "2026-12-17\n\nNEW\n");
  assert.equal(add("2026-12-17", "2026-12-17", 600), "2026-12-17\nNEW");
  assert.equal(add("2026-12-16\n\n2026-12-17\n", "2026-12-16", 600), "2026-12-16\n\nNEW\n\n2026-12-17\n");
  assert.equal(add("2026-12-16\n0800-0900 #1\n2026-12-17\n", "2026-12-16", 600), "2026-12-16\n0800-0900 #1\nNEW\n\n2026-12-17\n");
});

test("knows which rows the day counts time on already, through aliases and the tickets PRs close", () => {
  const text = "2026-12-16\n\n0800-0900 be#4043\n0900-1000 fe#7: review\n";
  const parsed = parse(text, { today: "2030-01-01", isKnown: isKnownWord(config) });
  const info = new Map<string, GithubInfo>([
    [
      "7mountains/7m-frontend#7",
      { repo: "7Mountains/7m-frontend", number: 7, found: true, type: "pull", title: "", state: "OPEN", labels: [], closes: [{ repo: "7Mountains/7m-tickets", number: 55 }], fetchedAt: 0 },
    ],
  ]);
  const logged = loggedKeys(parsed.days[0], resolveAll(parsed, config), info);

  assert.equal(isLogged(row({}), logged), true);
  assert.equal(isLogged(row({ repo: "7Mountains/7m-tickets", number: 55, type: "issue" }), logged), true);
  assert.equal(isLogged(row({ number: 9, closes: [{ repo: "7Mountains/7m-tickets", number: 55 }] }), logged), true);
  assert.equal(isLogged(row({ number: 9 }), logged), false);
  assert.equal(isLogged(row({ number: null, branch: "main" }), logged), false);
});

test("excludes repos by name or pattern, case-insensitively", () => {
  const exclude = ["me/notes", "someone/*"];
  assert.equal(isExcluded("Me/Notes", exclude), true);
  assert.equal(isExcluded("someone/anything", exclude), true);
  assert.equal(isExcluded("me/notes-2", exclude), false);
  assert.equal(isExcluded("7Mountains/7m-backend", exclude), false);
  assert.equal(isExcluded("7Mountains/7m-backend", []), false);
});
