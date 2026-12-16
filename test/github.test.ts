import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Github, closingRefs, type GraphQL } from "../server/github.ts";
import { reportLabel, ticketsOf, refKey } from "../shared/tickets.ts";

test("reads closing keywords in a PR description", () => {
  const body = [
    "Closes 7Mountains/7m-tickets#5496",
    "fixes #12 and Resolved: https://github.com/a/b/issues/7",
    "Closed the loop with design. Not a ref: close to done.",
  ].join("\n");
  assert.deepEqual(closingRefs(body, "7Mountains/7m-backend"), [
    { repo: "7Mountains/7m-tickets", number: 5496 },
    { repo: "7Mountains/7m-backend", number: 12 },
    { repo: "a/b", number: 7 },
  ]);
});

// A fake GitHub: answers each repository(owner, name) { n: issueOrPullRequest(number) } from `items`.
function fakeGithub(items: Record<string, any>) {
  const calls: string[][] = [];
  const graphql: GraphQL = async (query) => {
    const asked = [...query.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ n: issueOrPullRequest\(number: (\d+)\)/g)];
    calls.push(asked.map((m) => `${m[2]}/${m[3]}#${m[4]}`));
    const data: Record<string, any> = {};
    const errors: any[] = [];
    for (const [, alias, owner, name, n] of asked) {
      const node = items[`${owner}/${name}#${n}`];
      data[alias] = { n: node ?? null };
      if (!node) errors.push({ type: "NOT_FOUND", path: [alias, "n"], message: `Could not resolve to an issue or pull request with the number of ${n}.` });
    }
    return { data, errors };
  };
  return { graphql, calls };
}

const issue = (title: string, labels: string[]) => ({
  __typename: "Issue",
  title,
  state: "OPEN",
  labels: { nodes: labels.map((name) => ({ name })) },
});

test("looks up PRs and the tickets they close, then answers from the cache", async () => {
  const { graphql, calls } = fakeGithub({
    "o/be#4188": {
      __typename: "PullRequest",
      title: "Record dimensions",
      state: "OPEN",
      body: "Closes o/tickets#2",
      labels: { nodes: [] },
      closingIssuesReferences: { nodes: [{ number: 1, repository: { nameWithOwner: "o/tickets" } }] },
    },
    "o/tickets#1": issue("One", ["wp:story-modeling"]),
    "o/tickets#2": issue("Two", []),
  });
  const file = path.join(await mkdtemp(path.join(tmpdir(), "hours-")), "cache.json");
  const gh = new Github(file, graphql);

  const info = await gh.lookup([{ repo: "o/be", number: 4188 }, { repo: "o/tickets", number: 404 }], 60_000);
  assert.deepEqual(calls, [["o/be#4188", "o/tickets#404"], ["o/tickets#1", "o/tickets#2"]]);

  const byKey = new Map(info.map((i) => [refKey(i), i]));
  const pr = byKey.get("o/be#4188")!;
  assert.ok(pr.found && pr.type === "pull");
  assert.deepEqual(pr.closes, [{ repo: "o/tickets", number: 1 }, { repo: "o/tickets", number: 2 }]);
  const missing = byKey.get("o/tickets#404")!;
  assert.ok(!missing.found);
  assert.equal(missing.error, "Not found on GitHub");

  assert.deepEqual(ticketsOf({ repo: "o/be", number: 4188 }, byKey), pr.closes);
  const one = byKey.get("o/tickets#1")!;
  assert.ok(one.found);
  assert.equal(reportLabel(one.labels, ["WP:Story-Modeling"]), "wp:story-modeling");
  assert.equal(reportLabel(["DIGITAL PUBLISHING", "wp:story-modeling"], ["wp:*"]), "wp:story-modeling");
  assert.equal(reportLabel(["wp"], ["wp:*"]), null);
  assert.equal(reportLabel(["a.b"], ["a.b"]), "a.b");
  assert.equal(reportLabel(["axb"], ["a.b"]), null);

  // Fresh enough: no new calls. Saved to the file, and read back by a new instance.
  await gh.lookup([{ repo: "o/be", number: 4188 }], 60_000);
  assert.equal(calls.length, 2);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.items.length, 4);
  const again = new Github(file, async () => assert.fail("should use the cache"));
  await again.load();
  assert.equal((await again.lookup([{ repo: "O/BE", number: 4188 }], 60_000)).length, 3);
});

test("with no max age, cached answers are used however old", async () => {
  const { graphql, calls } = fakeGithub({ "o/t#1": issue("One", []) });
  const file = path.join(await mkdtemp(path.join(tmpdir(), "hours-")), "cache.json");
  const gh = new Github(file, graphql);
  await gh.lookup([{ repo: "o/t", number: 1 }], Infinity);
  assert.equal(calls.length, 1);
  await gh.lookup([{ repo: "o/t", number: 1 }], Infinity);
  assert.equal(calls.length, 1);
  await gh.lookup([{ repo: "o/t", number: 1 }], 0);
  assert.equal(calls.length, 2);
});

test("fails, rather than calling everything not found, when GitHub sends no data", async () => {
  const graphql: GraphQL = async () => ({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
  const dir = await mkdtemp(path.join(tmpdir(), "hours-github-"));
  const github = new Github(path.join(dir, "cache.json"), graphql);
  await assert.rejects(github.lookup([{ repo: "o/t", number: 1 }], 0), /rate limit/);
});
