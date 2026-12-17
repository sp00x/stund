// Reads config.toml. Shared by the page and the server.

import { parse as parseToml, TomlError } from "smol-toml";
import { parseGithubRef } from "./refs.ts";

export interface Config {
  prefixes: Map<string, string>; // lowercased prefix -> "owner/repo"; "" is the bare #
  aliases: Map<string, string[]>; // lowercased name -> refs
  work: Set<string>; // lowercased: work that isn't a ticket or PR
  nonwork: Set<string>; // lowercased
  report: { labels: string[]; roundMinutes: number; decimals: number };
  activity: { exclude: string[] }; // repos the activity panel leaves out: "owner/repo", * matches anything
}

export interface ConfigProblem {
  line: number; // 0-based
  severity: "error" | "warning";
  message: string;
}

export const DEFAULT_CONFIG_TEXT = `# Settings for the hours page. Saved as you type, like hours.txt.

# Repo prefixes: be#123 is issue or PR 123 in the "be" repo.
# A bare #123 uses the "#" repo. For example:
#   "#" = "owner/tickets"
#   be = "owner/backend"
[prefixes]

# Short names for refs: one ref, or a list like name = ["be#1", "fe#2"].
[aliases]

# Work that isn't a ticket or PR, like meetings. Counted as work, never reported.
[work]
words = []

# Projects that aren't work. Counted as "other" in the day totals, never reported.
[nonwork]
words = ["slack", "lunch", "break"]

# Time on tickets with one of these labels is reported as /time comments.
# * matches anything: "wp:*" is every label starting with "wp:".
[report]
labels = []
round_minutes = 5
decimals = 2

# Repos the activity panel leaves out, like "owner/repo".
# * matches anything: "owner/*" is every repo of owner's.
[activity]
exclude = []
`;

export function emptyConfig(): Config {
  return {
    prefixes: new Map(),
    aliases: new Map(),
    work: new Set(),
    nonwork: new Set(),
    report: { labels: [], roundMinutes: 5, decimals: 2 },
    activity: { exclude: [] },
  };
}

const SECTIONS = new Set(["prefixes", "aliases", "work", "nonwork", "report", "activity"]);
const PREFIX_RE = /^[a-z][\w-]*$/i;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const ALIAS_RE = /^[^\s,:#]+$/;
const REPO_PATTERN_RE = /^[\w.*-]+\/[\w.*-]+$/;

/**
 * Reads the config. `config` is null when the TOML can't be read at all, so
 * the page can keep using the last good one. Otherwise problems with single
 * settings are reported and those settings left out.
 */
export function readConfig(text: string): { config: Config | null; problems: ConfigProblem[] } {
  const problems: ConfigProblem[] = [];
  let data: Record<string, unknown>;
  try {
    data = parseToml(text);
  } catch (err) {
    if (err instanceof TomlError) {
      return { config: null, problems: [{ line: err.line - 1, severity: "error", message: err.message.split("\n")[0] }] };
    }
    throw err;
  }

  const config = emptyConfig();
  const lines = text.split("\n");
  const problem = (section: string, key: string | null, message: string, severity: ConfigProblem["severity"] = "error") =>
    problems.push({ line: findLine(lines, section, key), severity, message });

  for (const section of Object.keys(data)) {
    if (!SECTIONS.has(section)) problem(section, null, `Unknown section [${section}]`, "warning");
  }

  for (const [key, value] of Object.entries(table(data, "prefixes", problem))) {
    const prefix = key === "#" ? "" : key.toLowerCase();
    if (key !== "#" && !PREFIX_RE.test(key)) problem("prefixes", key, `"${key}" can't be a prefix: use letters, digits, - and _`);
    else if (typeof value !== "string" || !REPO_RE.test(value)) problem("prefixes", key, `${key}: expected "owner/repo"`);
    else config.prefixes.set(prefix, value);
  }

  for (const [key, value] of Object.entries(table(data, "aliases", problem))) {
    const refs = typeof value === "string" ? [value] : value;
    if (!ALIAS_RE.test(key)) {
      problem("aliases", key, `"${key}" can't be an alias: no spaces, commas, colons or #`);
    } else if (value === "" || (Array.isArray(value) && value.length === 0)) {
      problem("aliases", key, `${key}: empty. For work that isn't a ticket or PR, add it to [work] words instead`);
    } else if (!Array.isArray(refs) || !refs.every((r) => typeof r === "string")) {
      problem("aliases", key, `${key}: expected a ref like "be#123", or a list of refs`);
    } else {
      const bad = refs.map((r) => ({ r, gh: parseGithubRef(r, config.prefixes) })).find(({ gh }) => !gh?.target);
      if (bad) {
        problem("aliases", key, `${key}: ${bad.gh?.message ?? `"${bad.r}" isn't a ref like #123, be#123 or a GitHub URL`}`);
      } else {
        config.aliases.set(key.toLowerCase(), refs);
      }
    }
  }

  for (const [section, example] of [
    ["work", '["meeting", "admin"]'],
    ["nonwork", '["slack", "lunch"]'],
  ] as const) {
    const words = table(data, section, problem).words;
    if (words === undefined) continue;
    if (!stringList(words)) problem(section, "words", `words: expected a list like ${example}`);
    else for (const w of words) config[section].add(w.toLowerCase());
  }
  for (const w of config.work) {
    if (config.nonwork.has(w)) problem("nonwork", "words", `"${w}" is in both [work] and [nonwork]: it counts as work`, "warning");
    if (config.aliases.has(w)) problem("work", "words", `"${w}" is also an alias: the alias wins`, "warning");
  }
  for (const w of config.nonwork) {
    if (config.aliases.has(w)) problem("nonwork", "words", `"${w}" is also an alias: the alias wins`, "warning");
  }

  const report = table(data, "report", problem);
  if (report.labels !== undefined) {
    if (stringList(report.labels)) config.report.labels = report.labels;
    else problem("report", "labels", 'labels: expected a list like ["wp:*", "billable"]');
  }
  if (report.round_minutes !== undefined) {
    const v = report.round_minutes;
    if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 60) config.report.roundMinutes = v;
    else problem("report", "round_minutes", "round_minutes: expected a whole number from 1 to 60");
  }
  if (report.decimals !== undefined) {
    const v = report.decimals;
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 4) config.report.decimals = v;
    else problem("report", "decimals", "decimals: expected a whole number from 0 to 4");
  }

  const activity = table(data, "activity", problem);
  if (activity.exclude !== undefined) {
    if (!stringList(activity.exclude)) {
      problem("activity", "exclude", 'exclude: expected a list like ["owner/repo", "owner/*"]');
    } else {
      for (const r of activity.exclude) {
        if (REPO_PATTERN_RE.test(r)) config.activity.exclude.push(r);
        else problem("activity", "exclude", `exclude: "${r}" isn't a repo like "owner/repo" or "owner/*"`);
      }
    }
  }

  return { config, problems };
}

function table(
  data: Record<string, unknown>,
  name: string,
  problem: (section: string, key: string | null, message: string) => void,
): Record<string, unknown> {
  const value = data[name];
  if (value === undefined) return {};
  if (typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)) {
    return value as Record<string, unknown>;
  }
  problem(name, null, `${name} should be a section: [${name}]`);
  return {};
}

function stringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** The line of `key` in `[section]`, or of the section header, for pointing at problems. */
function findLine(lines: string[], section: string, key: string | null): number {
  const header = lines.findIndex((l) => tableName(l) === section);
  if (header < 0 || key === null) return Math.max(header, 0);
  const keyRe = new RegExp(`^\\s*(["']?)${escapeRe(key)}\\1\\s*=`);
  for (let i = header + 1; i < lines.length && tableName(lines[i]) === null; i++) {
    if (keyRe.test(lines[i])) return i;
  }
  return header;
}

/** The name in a `[name]` header line, or null. */
export function tableName(line: string): string | null {
  return /^\s*\[\s*([^\[\]\s]+)\s*\]\s*(#.*)?$/.exec(line)?.[1] ?? null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
