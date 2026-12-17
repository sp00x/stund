// Works out which /time comments to post, update or delete. Shared by the
// page and the server.
//
// Each ticket gets one comment per day: "/time <hours> <yyyy-mm-dd>", the
// day's time on the ticket. A line's time is split evenly across its refs (an
// alias's share across its refs), and a PR's share evenly across the tickets
// it closes that are reported: those with a report label, and those with a
// comment of ours for the day. Running entries don't count. The day's total
// is rounded to `round_minutes` and written in hours with `decimals` decimals.
//
// To be safe, a day is left out while GitHub hasn't answered for one of its
// refs, and a comment is deleted only while its day is still in the file.

import type { Config } from "./config.ts";
import type { Parsed } from "./parse.ts";
import type { Resolution } from "./refs.ts";
import { NOT_FOUND, refKey, reportLabel, ticketsOf, type GithubInfo, type RefKey } from "./tickets.ts";

/** A /time comment this tool has posted. */
export interface ReportRecord {
  repo: string;
  number: number;
  date: string;
  hours: string; // as posted, e.g. "1.75"
  commentId: number;
  url: string;
  postedAt: number;
  updatedAt: number;
}

export type Action = "post" | "update" | "delete";

/** A line's share of a ticket's day. */
export interface Source {
  line: number;
  text: string;
  minutes: number;
}

export interface PlanItem {
  id: string; // ticket@date
  ticket: RefKey;
  title: string | null;
  date: string;
  action: Action;
  hours: string; // what the comment will say; "" when deleting
  record: ReportRecord | null; // the comment posted before, if any
  sources: Source[];
}

export interface Plan {
  items: PlanItem[];
  upToDate: string[]; // ticket-days that need nothing
  unsure: { date: string; refs: RefKey[] }[]; // days left out: GitHub hasn't answered for these refs
  lineIds: [line: number, ids: string[]][]; // unmarked lines, and the ticket-days they feed
}

export const itemId = (ticket: RefKey, date: string) => `${refKey(ticket)}@${date}`;
export const recordId = (r: ReportRecord) => itemId(r, r.date);
export const timeComment = (hours: string, date: string) => `/time ${hours} ${date}`;

/** "1.75" for 105 minutes; "" when it rounds to nothing. */
export function formatHours(minutes: number, roundTo: number, decimals: number): string {
  const rounded = Math.round(minutes / roundTo) * roundTo;
  return rounded > 0 ? (rounded / 60).toFixed(decimals) : "";
}

export function planReport(input: {
  text: string;
  parsed: Parsed;
  resolution: Resolution;
  config: Config;
  info: Map<string, GithubInfo>;
  records: ReportRecord[];
}): Plan {
  const { parsed, resolution, config, info, records } = input;
  const lines = input.text.split("\n");

  // Each ticket's time per day, from every finished entry.
  interface Acc {
    ticket: RefKey;
    date: string;
    minutes: number;
    sources: Map<number, Source>;
    allMarked: boolean;
  }
  const acc = new Map<string, Acc>();
  const idsOfLine = new Map<number, Set<string>>();
  const marked = new Set<number>();
  const unsure = new Map<string, Map<string, RefKey>>(); // date -> refs GitHub hasn't answered for
  const known = (date: string, r: RefKey) => {
    const i = info.get(refKey(r));
    if (i && (i.found || i.error === NOT_FOUND)) return true;
    if (!unsure.has(date)) unsure.set(date, new Map());
    unsure.get(date)!.set(refKey(r), { repo: r.repo, number: r.number });
    return false;
  };
  const reportable = (t: RefKey) => {
    const i = info.get(refKey(t));
    return !!(i?.found && reportLabel(i.labels, config.report.labels));
  };
  const recordById = new Map(records.map((r) => [recordId(r), r]));

  for (const day of parsed.days) {
    for (const e of day.entries) {
      if (e.reported) marked.add(e.line);
      if (e.minutes === null || e.open) continue;
      const resolved = resolution.refs.get(e.line) ?? [];
      for (const r of resolved) {
        const share = e.minutes / resolved.length / Math.max(r.targets.length, 1);
        for (const t of r.targets) {
          if (t.kind !== "github" || !known(day.date, t)) continue;
          const all = ticketsOf(t, info) ?? [];
          for (const ticket of all) known(day.date, ticket);
          // Only reported tickets share, so none of a PR's time is lost on the others.
          const tickets = all.filter((ticket) => reportable(ticket) || recordById.has(itemId(ticket, day.date)));
          for (const ticket of tickets) {
            const id = itemId(ticket, day.date);
            let a = acc.get(id);
            if (!a) acc.set(id, (a = { ticket, date: day.date, minutes: 0, sources: new Map(), allMarked: true }));
            const per = share / tickets.length;
            a.minutes += per;
            a.allMarked &&= e.reported;
            const src = a.sources.get(e.line) ?? { line: e.line, text: lines[e.line] ?? "", minutes: 0 };
            src.minutes += per;
            a.sources.set(e.line, src);
            if (!idsOfLine.has(e.line)) idsOfLine.set(e.line, new Set());
            idsOfLine.get(e.line)!.add(id);
          }
        }
      }
    }
  }

  // Reportable ticket-days, and any posted before, even if the ticket has lost its label since.
  // Not days GitHub hasn't answered for, nor posted days no longer in the file (moved elsewhere?).
  const inFile = new Set(parsed.days.map((d) => d.date));
  const ids = new Set(
    [
      ...[...acc].filter(([, a]) => reportable(a.ticket)).map(([id]) => id),
      ...records.filter((r) => inFile.has(r.date)).map(recordId),
    ].filter((id) => !unsure.has(id.slice(id.lastIndexOf("@") + 1))),
  );

  const items: PlanItem[] = [];
  const upToDate: string[] = [];
  for (const id of ids) {
    const a = acc.get(id);
    const record = recordById.get(id) ?? null;
    const hours = a ? formatHours(a.minutes, config.report.roundMinutes, config.report.decimals) : "";
    let action: Action | null = null;
    // Lines all marked ✓ with no comment of ours were reported some other way: leave them.
    if (!record) action = hours && !a!.allMarked ? "post" : null;
    else if (!hours) action = "delete";
    else if (hours !== record.hours) action = "update";
    if (!action) {
      upToDate.push(id);
      continue;
    }
    const ticket = a?.ticket ?? { repo: record!.repo, number: record!.number };
    const ti = info.get(refKey(ticket));
    items.push({
      id,
      ticket,
      title: ti?.found ? ti.title : null,
      date: a?.date ?? record!.date,
      action,
      hours,
      record,
      sources: a ? [...a.sources.values()].sort((x, y) => x.line - y.line) : [],
    });
  }
  items.sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));

  const lineIds: [number, string[]][] = [];
  for (const [line, set] of idsOfLine) {
    const considered = [...set].filter((id) => ids.has(id));
    if (considered.length > 0 && !marked.has(line)) lineIds.push([line, considered]);
  }
  return {
    items,
    upToDate,
    unsure: [...unsure].sort(([a], [b]) => a.localeCompare(b)).map(([date, refs]) => ({ date, refs: [...refs.values()] })),
    lineIds,
  };
}
