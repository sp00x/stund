// What GitHub says about issues and PRs, and which tickets an entry's time
// goes to. Shared by the page and the server.

export interface RefKey {
  repo: string; // owner/name
  number: number;
}

export type GithubInfo =
  | {
      repo: string;
      number: number;
      found: true;
      type: "issue" | "pull";
      title: string;
      state: string; // OPEN, CLOSED, MERGED
      labels: string[];
      closes: RefKey[]; // for PRs: the tickets it closes
      fetchedAt: number; // ms since epoch
    }
  | { repo: string; number: number; found: false; error: string; fetchedAt: number };

export const NOT_FOUND = "Not found on GitHub";

export const refKey = (r: RefKey) => `${r.repo.toLowerCase()}#${r.number}`;

/** 7m-tickets#5496 */
export const shortRef = (r: RefKey) => `${r.repo.split("/")[1] ?? r.repo}#${r.number}`;

/**
 * The first of `labels` that matches a report label, or null. Case doesn't
 * matter, and * matches anything: "wp:*" matches every label starting "wp:".
 */
export function reportLabel(labels: string[], reportLabels: string[]): string | null {
  const patterns = reportLabels.map(wildcard);
  return labels.find((l) => patterns.some((re) => re.test(l))) ?? null;
}

/** A pattern where * matches anything, case-insensitively. */
export function wildcard(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
}

/** Whether GitHub says a ticket has a report label. */
export function hasReportLabel(ticket: RefKey, info: Map<string, GithubInfo>, reportLabels: string[]): boolean {
  const i = info.get(refKey(ticket));
  return !!(i?.found && reportLabel(i.labels, reportLabels));
}

/**
 * The tickets a ref's time goes to: an issue is its own ticket, a PR goes to
 * the tickets it closes. Null while GitHub hasn't answered.
 */
export function ticketsOf(ref: RefKey, info: Map<string, GithubInfo>): RefKey[] | null {
  const i = info.get(refKey(ref));
  if (!i) return null;
  if (!i.found) return [];
  return i.type === "issue" ? [ref] : i.closes;
}
