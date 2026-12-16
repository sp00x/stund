// Works out what the projects in the hours file point at: GitHub issues and
// PRs, non-work words, or nothing known. Shared by the page and the server.

import type { Config } from "./config.ts";
import { FULL_REF_RE, SHORT_REF_RE, URL_REF_RE, type Fix, type Issue, type Parsed } from "./parse.ts";
import { refKey, type RefKey } from "./tickets.ts";

export type Target =
  | { kind: "github"; repo: string; number: number; type: "issue" | "pull" | null } // type is known only from URLs
  | { kind: "work"; word: string } // work that isn't a ticket or PR
  | { kind: "nonwork"; word: string };

export interface Resolved {
  text: string;
  alias: string | null; // the alias it went through, if any
  targets: Target[]; // empty when unknown
  problem: { message: string; fix?: Fix } | null;
}

export interface Resolution {
  refs: Map<number, Resolved[]>; // entry line -> one per ref, in order
  totals: Map<number, { work: number; other: number }>; // date line -> minutes
  issues: Issue[];
}


/** Reads #123, be#123, owner/repo#123 or a GitHub issue or PR URL. Null if the text isn't shaped like one. */
export function parseGithubRef(
  text: string,
  prefixes: Map<string, string>,
): { target: Target & { kind: "github" }; message?: never; fix?: never } | { target?: never; message: string; fix?: Fix } | null {
  let m = SHORT_REF_RE.exec(text);
  if (m) {
    const prefix = (m[1] ?? "").toLowerCase();
    const repo = prefixes.get(prefix);
    if (!repo) {
      const name = prefix ? `"${prefix}#"` : `a bare "#"`;
      return { message: `No repo for ${name}. Add one under [prefixes] in config.toml`, fix: { kind: "prefix", prefix } };
    }
    return { target: { kind: "github", repo, number: Number(m[2]), type: null } };
  }
  m = FULL_REF_RE.exec(text);
  if (m) return { target: { kind: "github", repo: m[1], number: Number(m[2]), type: null } };
  m = URL_REF_RE.exec(text);
  if (m) return { target: { kind: "github", repo: m[1], number: Number(m[3]), type: m[2] === "pull" ? "pull" : "issue" } };
  return null;
}

export function resolveRef(text: string, config: Config): Resolved {
  const gh = parseGithubRef(text, config.prefixes);
  if (gh?.target) return { text, alias: null, targets: [gh.target], problem: null };
  if (gh) return { text, alias: null, targets: [], problem: { message: gh.message, fix: gh.fix } };

  const key = text.toLowerCase();
  const alias = config.aliases.get(key);
  if (alias) {
    const targets = alias.flatMap((r) => parseGithubRef(r, config.prefixes)?.target ?? []);
    return { text, alias: key, targets, problem: null };
  }
  if (config.work.has(key)) return { text, alias: null, targets: [{ kind: "work", word: key }], problem: null };
  if (config.nonwork.has(key)) return { text, alias: null, targets: [{ kind: "nonwork", word: key }], problem: null };
  return {
    text,
    alias: null,
    targets: [],
    problem: {
      message: `Unknown project "${text}". Add it as an alias, a work word or a non-work word`,
      fix: { kind: "unknown", name: text },
    },
  };
}

/** A configured name: an alias, a work word or a non-work word. */
export function isKnownWord(config: Config): (word: string) => boolean {
  return (word) => {
    const key = word.toLowerCase();
    return config.aliases.has(key) || config.work.has(key) || config.nonwork.has(key);
  };
}

const all = (r: Resolved, kind: Target["kind"]) => r.targets.length > 0 && r.targets.every((t) => t.kind === kind);
export const isNonwork = (r: Resolved) => all(r, "nonwork");
export const isWorkWord = (r: Resolved) => all(r, "work");

/**
 * Resolves every ref in the file, and splits each day's minutes into work and
 * other (non-work). A line's time is split evenly across its refs.
 */
export function resolveAll(parsed: Parsed, config: Config): Resolution {
  const refs = new Map<number, Resolved[]>();
  const totals = new Map<number, { work: number; other: number }>();
  const issues: Issue[] = [];

  for (const day of parsed.days) {
    const total = { work: 0, other: 0 };
    for (const e of day.entries) {
      const resolved = e.refs.map((r) => resolveRef(r.text, config));
      refs.set(e.line, resolved);
      resolved.forEach((r, k) => {
        if (r.problem) {
          const { from, to } = e.refs[k];
          issues.push({ line: e.line, from, to, severity: "warning", message: r.problem.message, fix: r.problem.fix });
        }
      });
      if (e.minutes === null) continue;
      if (resolved.length === 0) total.work += e.minutes;
      for (const r of resolved) total[isNonwork(r) ? "other" : "work"] += e.minutes / resolved.length;
    }
    totals.set(day.line, total);
  }

  // Entries above the first date still get their refs checked.
  for (const line of parsed.lines) {
    if (line.kind !== "entry" || refs.has(line.entry.line)) continue;
    refs.set(line.entry.line, line.entry.refs.map((r) => resolveRef(r.text, config)));
  }

  return { refs, totals, issues };
}

/**
 * The GitHub refs the file mentions, directly or through aliases: `recent`
 * ones are used on a day from `since` (YYYY-MM-DD) on, `old` ones only before.
 */
export function githubRefsSince(parsed: Parsed, resolution: Resolution, since: string): { recent: RefKey[]; old: RefKey[] } {
  const recent = new Map<string, RefKey>();
  const old = new Map<string, RefKey>();
  for (const pl of parsed.lines) {
    if (pl.kind !== "entry") continue;
    const into = pl.entry.date === null || pl.entry.date >= since ? recent : old;
    for (const r of resolution.refs.get(pl.entry.line) ?? []) {
      for (const t of r.targets) if (t.kind === "github") into.set(refKey(t), { repo: t.repo, number: t.number });
    }
  }
  for (const k of recent.keys()) old.delete(k);
  return { recent: [...recent.values()], old: [...old.values()] };
}

/** The issue or PR on GitHub. GitHub sends /issues/N on to /pull/N when N is a PR. */
export function githubUrl(t: Target & { kind: "github" }): string {
  return `https://github.com/${t.repo}/${t.type === "pull" ? "pull" : "issues"}/${t.number}`;
}

export function formatTarget(t: Target): string {
  if (t.kind === "github") return `${t.repo}#${t.number}`;
  return t.kind === "work" ? `${t.word}: work, not a ticket or PR` : `${t.word}: non-work`;
}
