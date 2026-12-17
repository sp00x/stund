import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG_TEXT, readConfig } from "../shared/config.ts";
import { TEST_CONFIG_TEXT } from "./fixture.ts";

test("the default config reads cleanly", () => {
  const { config, problems } = readConfig(DEFAULT_CONFIG_TEXT);
  assert.deepEqual(problems, []);
  assert.deepEqual([...config!.prefixes], []); // no repos until you add yours
  assert.deepEqual([...config!.work], []);
  assert.deepEqual([...config!.nonwork], ["slack", "lunch", "break"]);
  assert.deepEqual(config!.report, { labels: [], roundMinutes: 5, decimals: 2 });
  assert.deepEqual(config!.activity, { exclude: [] });
});

test("the test config adds its prefixes to the default config", () => {
  const { config, problems } = readConfig(TEST_CONFIG_TEXT);
  assert.deepEqual(problems, []);
  assert.deepEqual([...config!.prefixes], [
    ["", "7Mountains/7m-tickets"],
    ["be", "7Mountains/7m-backend"],
    ["fe", "7Mountains/7m-frontend"],
  ]);
});

test("aliases take one ref or a list, case-insensitively", () => {
  const text = TEST_CONFIG_TEXT.replace(
    "[aliases]\n",
    '[aliases]\nUpload = "be#512"\nboth = ["#1", "https://github.com/a/b/pull/2"]\n',
  );
  const { config, problems } = readConfig(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(config!.aliases.get("upload"), ["be#512"]);
  assert.deepEqual(config!.aliases.get("both"), ["#1", "https://github.com/a/b/pull/2"]);
});

test("bad settings are reported on their line and left out", () => {
  const text = [
    "[prefixes]",
    'be = "not a repo"',
    "[aliases]",
    'x = "ad#1"',
    'y = "hello"',
    "z = 3",
    "[nonwork]",
    'words = "slack"',
    "[report]",
    "decimals = 9",
    "[extra]",
  ].join("\n");
  const { config, problems } = readConfig(text);
  assert.deepEqual(
    problems.map((p) => [p.line, p.severity, p.message]),
    [
      [10, "warning", "Unknown section [extra]"],
      [1, "error", 'be: expected "owner/repo"'],
      [3, "error", 'x: No repo for "ad#". Add one under [prefixes] in config.toml'],
      [4, "error", 'y: "hello" isn\'t a ref like #123, be#123 or a GitHub URL'],
      [5, "error", 'z: expected a ref like "be#123", or a list of refs'],
      [7, "error", 'words: expected a list like ["slack", "lunch"]'],
      [9, "error", "decimals: expected a whole number from 0 to 4"],
    ],
  );
  assert.equal(config!.prefixes.size, 0);
  assert.equal(config!.aliases.size, 0);
  assert.equal(config!.report.decimals, 2);
});

test("a TOML syntax error gives no config", () => {
  const { config, problems } = readConfig('[aliases]\nx = "unclosed\n');
  assert.equal(config, null);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].line, 1);
});

test("an empty alias points at [work]; a word in two places is a warning", () => {
  const text = ['[prefixes]', '"#" = "a/b"', '[aliases]', 'mediafix = ""', 'x = "#1"', '[work]', 'words = ["Møte", "x"]', '[nonwork]', 'words = ["møte"]'].join("\n");
  const { config, problems } = readConfig(text);
  assert.deepEqual(
    problems.map((p) => [p.line, p.severity, p.message]),
    [
      [3, "error", "mediafix: empty. For work that isn't a ticket or PR, add it to [work] words instead"],
      [8, "warning", '"møte" is in both [work] and [nonwork]: it counts as work'],
      [6, "warning", '"x" is also an alias: the alias wins'],
    ],
  );
  assert.deepEqual([...config!.work], ["møte", "x"]);
});

test("[activity] exclude takes repos and patterns, and leaves out the rest", () => {
  const text = ["[activity]", 'exclude = ["me/notes", "Someone/*", "notes", "a/b/c"]'].join("\n");
  const { config, problems } = readConfig(text);
  assert.deepEqual(
    problems.map((p) => [p.line, p.message]),
    [
      [1, 'exclude: "notes" isn\'t a repo like "owner/repo" or "owner/*"'],
      [1, 'exclude: "a/b/c" isn\'t a repo like "owner/repo" or "owner/*"'],
    ],
  );
  assert.deepEqual(config!.activity.exclude, ["me/notes", "Someone/*"]);
  assert.equal(readConfig('[activity]\nexclude = "me/notes"').problems[0].message, 'exclude: expected a list like ["owner/repo", "owner/*"]');
});
