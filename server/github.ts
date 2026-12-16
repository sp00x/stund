// Looks up issues and PRs on GitHub through the gh CLI, and keeps what it
// learns in a cache file. Server only.

import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { NOT_FOUND, refKey, type GithubInfo, type RefKey } from "../shared/tickets.ts";

export type GraphQL = (
  query: string,
) => Promise<{ data?: any; errors?: { type?: string; message: string; path?: (string | number)[] }[] }>;

const BATCH = 40;

/** Runs a GraphQL query with gh. GraphQL errors come back in the result; only a failed gh throws. */
export const ghGraphql: GraphQL = (query) =>
  new Promise((resolve, reject) => {
    execFile("gh", ["api", "graphql", "-f", `query=${query}`], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      try {
        const json = JSON.parse(stdout);
        if (json && (json.data || json.errors)) return resolve(json);
      } catch {
        // not JSON: gh itself failed
      }
      reject(new Error((stderr || err?.message || "gh failed").trim()));
    });
  });

// "Closes #12", "fixes: owner/repo#12", "resolved https://github.com/owner/repo/issues/12"
const CLOSING_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)?#(\d+))/gi;

/** The issues a PR description closes. A bare #12 is in the PR's own repo. */
export function closingRefs(body: string, prRepo: string): RefKey[] {
  return [...body.matchAll(CLOSING_RE)].map((m) => ({ repo: m[1] ?? m[3] ?? prRepo, number: Number(m[2] ?? m[4]) }));
}

function uniq(refs: RefKey[]): RefKey[] {
  const seen = new Map<string, RefKey>();
  for (const r of refs) if (!seen.has(refKey(r))) seen.set(refKey(r), r);
  return [...seen.values()];
}

function query(refs: RefKey[]): string {
  const parts = refs.map((r, i) => {
    const [owner, name] = r.repo.split("/");
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { n: issueOrPullRequest(number: ${r.number}) { ...F } }`;
  });
  return `query {\n${parts.join("\n")}\n}
fragment F on IssueOrPullRequest {
  __typename
  ... on Issue { title state labels(first: 50) { nodes { name } } }
  ... on PullRequest {
    title state body
    labels(first: 50) { nodes { name } }
    closingIssuesReferences(first: 25) { nodes { number repository { nameWithOwner } } }
  }
}`;
}

export class Github {
  private cache = new Map<string, GithubInfo>();
  private queue: Promise<unknown> = Promise.resolve();
  private path: string;
  private graphql: GraphQL;

  constructor(path: string, graphql: GraphQL = ghGraphql) {
    this.path = path;
    this.graphql = graphql;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, "utf8"));
      for (const info of data.items ?? []) this.cache.set(refKey(info), info);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Ignoring ${this.path}:`, err);
    }
  }

  /**
   * Info for each ref, and for the tickets any PRs among them close. Fetches
   * what isn't cached or is older than `maxAge` ms. One lookup at a time.
   */
  lookup(refs: RefKey[], maxAge: number): Promise<GithubInfo[]> {
    const run = this.queue.then(() => this.run(refs, maxAge));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(refs: RefKey[], maxAge: number): Promise<GithubInfo[]> {
    const now = Date.now();
    const stale = (r: RefKey) => {
      const c = this.cache.get(refKey(r));
      return !c || now - c.fetchedAt >= maxAge;
    };
    const wanted = uniq(refs);
    let fetched = await this.fetch(wanted.filter(stale));

    const closes = uniq(
      wanted.flatMap((r) => {
        const c = this.cache.get(refKey(r));
        return c?.found && c.type === "pull" ? c.closes : [];
      }),
    );
    fetched += await this.fetch(closes.filter(stale));

    if (fetched > 0) await this.save();
    return uniq([...wanted, ...closes]).flatMap((r) => this.cache.get(refKey(r)) ?? []);
  }

  private async fetch(refs: RefKey[]): Promise<number> {
    for (let i = 0; i < refs.length; i += BATCH) {
      const batch = refs.slice(i, i + BATCH);
      const { data, errors = [] } = await this.graphql(query(batch));
      // No answers at all, e.g. rate limited: don't take that as "not found".
      if (!data) throw new Error(errors.map((e) => e.message).join("; ") || "GitHub sent no data");
      const fetchedAt = Date.now();
      batch.forEach((r, k) => {
        const node = data?.[`r${k}`]?.n;
        const base = { repo: r.repo, number: r.number, fetchedAt };
        if (!node) {
          const err = errors.find((e) => e.path?.[0] === `r${k}`);
          const error = !err || err.type === "NOT_FOUND" ? NOT_FOUND : err.message;
          this.cache.set(refKey(r), { ...base, found: false, error });
          return;
        }
        const pull = node.__typename === "PullRequest";
        const closes = pull
          ? uniq([
              ...node.closingIssuesReferences.nodes.map((n: any) => ({ repo: n.repository.nameWithOwner, number: n.number })),
              ...closingRefs(node.body ?? "", r.repo),
            ])
          : [];
        this.cache.set(refKey(r), {
          ...base,
          found: true,
          type: pull ? "pull" : "issue",
          title: node.title,
          state: node.state,
          labels: node.labels.nodes.map((l: any) => l.name),
          closes,
        });
      });
    }
    return refs.length;
  }

  private async save() {
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, items: [...this.cache.values()] }, null, 1), "utf8");
    await rename(tmp, this.path);
  }
}
