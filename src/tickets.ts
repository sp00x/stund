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

export const refKey = (r: RefKey) => `${r.repo.toLowerCase()}#${r.number}`;

/** 7m-tickets#5496 */
export const shortRef = (r: RefKey) => `${r.repo.split("/")[1] ?? r.repo}#${r.number}`;

/** The first of `labels` that is a report label, or null. */
export function reportLabel(labels: string[], reportLabels: string[]): string | null {
  const wanted = new Set(reportLabels.map((l) => l.toLowerCase()));
  return labels.find((l) => wanted.has(l.toLowerCase())) ?? null;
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
