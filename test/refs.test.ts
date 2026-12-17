import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../shared/config.ts";
import { TEST_CONFIG_TEXT } from "./fixture.ts";
import { parse } from "../shared/parse.ts";
import { githubRefsSince, isKnownWord, resolveAll, resolveRef } from "../shared/refs.ts";

const config = readConfig(
  TEST_CONFIG_TEXT.replace("[aliases]\n", '[aliases]\nupload = "be#512"\n').replace("[work]\nwords = []", '[work]\nwords = ["møte"]'),
).config!;

test("resolves the kinds of ref", () => {
  const t = (text: string) => resolveRef(text, config);
  assert.deepEqual(t("#12").targets, [{ kind: "github", repo: "7Mountains/7m-tickets", number: 12, type: null }]);
  assert.deepEqual(t("BE#4043").targets, [{ kind: "github", repo: "7Mountains/7m-backend", number: 4043, type: null }]);
  assert.deepEqual(t("other/repo#3").targets, [{ kind: "github", repo: "other/repo", number: 3, type: null }]);
  assert.deepEqual(t("https://github.com/7Mountains/7m-frontend/pull/88/files").targets, [
    { kind: "github", repo: "7Mountains/7m-frontend", number: 88, type: "pull" },
  ]);
  assert.deepEqual(t("Upload").targets, [{ kind: "github", repo: "7Mountains/7m-backend", number: 512, type: null }]);
  assert.equal(t("Upload").alias, "upload");
  assert.deepEqual(t("Slack").targets, [{ kind: "nonwork", word: "slack" }]);
  assert.deepEqual(t("Møte").targets, [{ kind: "work", word: "møte" }]);

  assert.deepEqual(t("ad#1").problem?.fix, { kind: "prefix", prefix: "ad" });
  assert.deepEqual(t("foo").problem?.fix, { kind: "unknown", name: "foo" });
});

test("splits each day into work and other, evenly across a line's refs", () => {
  const text = ["2026-12-16", "0800-0900 #1 slack", "60 lunch", "30 foo", "45 møte"].join("\n");
  const parsed = parse(text, { today: "2026-12-17", isKnown: isKnownWord(config) });
  const r = resolveAll(parsed, config);
  assert.deepEqual(r.totals.get(0), { work: 30 + 30 + 45, other: 30 + 60 });
  assert.deepEqual(r.issues.map((i) => [i.line, i.from, i.to, i.fix]), [[3, 3, 6, { kind: "unknown", name: "foo" }]]);
});

test("splits GitHub refs into recent and old by the day they're used on", () => {
  const text = ["2026-10-01", "60 #1 upload slack", "30 #2", "2026-12-01", "60 #2 be#7"].join("\n");
  const parsed = parse(text, { today: "2026-12-16", isKnown: isKnownWord(config) });
  const { recent, old } = githubRefsSince(parsed, resolveAll(parsed, config), "2026-11-15");
  const keys = (refs: { repo: string; number: number }[]) => refs.map((r) => `${r.repo}#${r.number}`);
  assert.deepEqual(keys(recent), ["7Mountains/7m-tickets#2", "7Mountains/7m-backend#7"]);
  assert.deepEqual(keys(old), ["7Mountains/7m-tickets#1", "7Mountains/7m-backend#512"]);
});
