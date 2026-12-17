// Editor support for the hours format: highlighting, a duration on each
// entry, totals on each date line, squiggles with quick fixes, hover info,
// running entries that tick, and autocomplete.

import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, hoverTooltip, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { linter, type Action, type Diagnostic } from "@codemirror/lint";
import { autocompletion } from "@codemirror/autocomplete";
import type { Config } from "../shared/config.ts";
import { formatClock, formatMinutes, localDate, minutesNow, weekday, type Day, type Fix, type Issue } from "../shared/parse.ts";
import { formatTarget, githubUrl, isNonwork, isWorkWord, type Target } from "../shared/refs.ts";
import { hasReportLabel, refKey, reportLabel, shortRef, ticketsOf, type GithubInfo, type RefKey } from "../shared/tickets.ts";
import { hoursCompletions } from "./complete.ts";
import { githubLookups } from "./github.ts";
import { buildModel, model, tick, type Model } from "./model.ts";

/** What the quick fixes ask the page to do. */
export interface HoursActions {
  addAlias(name: string): void;
  addWork(word: string): void;
  addNonwork(word: string): void;
  addPrefix(prefix: string): void;
}

// ---- decorations ----

const marks = {
  date: Decoration.mark({ class: "h-date" }),
  time: Decoration.mark({ class: "h-time" }),
  minutes: Decoration.mark({ class: "h-time" }),
  ref: Decoration.mark({ class: "h-ref" }),
  work: Decoration.mark({ class: "h-work" }),
  nonwork: Decoration.mark({ class: "h-nonwork" }),
  comment: Decoration.mark({ class: "h-comment" }),
  mark: Decoration.mark({ class: "h-mark" }),
  note: Decoration.mark({ class: "h-note" }),
};

function dayLabel(day: Day, m: Model): string {
  const total = m.resolution.totals.get(day.line) ?? { work: day.minutes, other: 0 };
  const parts = [weekday(day.date), `${formatMinutes(Math.round(total.work))} work`];
  if (total.other > 0) parts.push(`${formatMinutes(Math.round(total.other))} other`);
  if (day.first !== null && day.last !== null) {
    parts.push(`${formatClock(day.first)}–${day.open ? "now" : formatClock(day.last)}`);
  }
  // Each part stays whole when a narrow view wraps the label.
  return parts
    .filter(Boolean)
    .map((p) => p.replace(/ /g, "\u00a0").replace("–", "\u2060–\u2060"))
    .join("  ·  ");
}

// Whether some of an entry's time goes to a ticket with a report label, as far as GitHub has said.
function toReport(line: number, m: Model): boolean {
  const { info } = m.github;
  return (m.resolution.refs.get(line) ?? []).some((r) =>
    r.targets.some(
      (t) =>
        t.kind === "github" &&
        (ticketsOf(t, info) ?? []).some((ticket) => hasReportLabel(ticket, info, m.config.report.labels)),
    ),
  );
}

function decorate(view: EditorView): DecorationSet {
  const m = view.state.field(model);
  const doc = view.state.doc;
  const today = localDate();
  const out: Range<Decoration>[] = [];

  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      const pl = m.parsed.lines[line.number - 1];
      pos = line.to + 1;
      if (!pl || pl.kind === "blank") continue;

      if (pl.kind === "date") {
        out.push(
          Decoration.line({
            class: pl.date === today ? "h-day h-today" : "h-day",
            attributes: { "data-total": dayLabel(pl.day, m) },
          }).range(line.from),
        );
      } else if (pl.kind === "entry" && pl.entry.minutes !== null) {
        const e = pl.entry;
        const cls = [e.open && "h-running", toReport(e.line, m) && (e.reported ? "h-to-report h-sent" : "h-to-report")];
        out.push(
          Decoration.line({
            class: cls.filter(Boolean).join(" "),
            attributes: { "data-dur": formatMinutes(e.minutes!) + (e.open ? " so far" : "") },
          }).range(line.from),
        );
      }

      const resolved = pl.kind === "entry" ? m.resolution.refs.get(pl.entry.line) : undefined;
      let k = 0;
      for (const t of pl.tokens) {
        let mark = marks[t.kind];
        if (t.kind === "ref") {
          const r = resolved?.[k++];
          if (r && isNonwork(r)) mark = marks.nonwork;
          else if (r && isWorkWord(r)) mark = marks.work;
        }
        out.push(mark.range(line.from + t.from, line.from + t.to));
      }
    }
  }
  return Decoration.set(out, true);
}

const decorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.startState.field(model) !== u.state.field(model)) {
        this.decorations = decorate(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// Running entries count until now, so recompute at the start of every minute.
const clock = ViewPlugin.fromClass(
  class {
    view: EditorView;
    timer: ReturnType<typeof setTimeout>;
    constructor(view: EditorView) {
      this.view = view;
      this.timer = this.schedule();
    }
    schedule(): ReturnType<typeof setTimeout> {
      const ms = 60_000 - (Date.now() % 60_000) + 50;
      return setTimeout(() => {
        this.view.dispatch({ effects: tick.of(null) });
        this.timer = this.schedule();
      }, ms);
    }
    destroy() {
      clearTimeout(this.timer);
    }
  },
);

// ---- squiggles ----

function fixActions(fix: Fix | undefined, actions: HoursActions): Action[] {
  switch (fix?.kind) {
    case "end":
      return [
        {
          name: "End now",
          apply: (view, _from, to) => view.dispatch({ changes: { from: to, insert: formatClock(minutesNow()) } }),
        },
      ];
    case "unknown":
      return [
        { name: "Add alias", apply: () => actions.addAlias(fix.name) },
        { name: "Work", apply: () => actions.addWork(fix.name) },
        { name: "Non-work", apply: () => actions.addNonwork(fix.name) },
      ];
    case "prefix":
      return [{ name: "Add prefix", apply: () => actions.addPrefix(fix.prefix) }];
    default:
      return [];
  }
}

function problems(actions: HoursActions) {
  return linter(
    (view) => {
      const doc = view.state.doc;
      const m = view.state.field(model);
      return [...m.parsed.issues, ...m.resolution.issues, ...githubIssues(m)].map((issue): Diagnostic => {
        const line = doc.line(issue.line + 1);
        return {
          from: Math.min(line.from + issue.from, line.to),
          to: Math.min(line.from + issue.to, line.to),
          severity: issue.severity,
          message: issue.message,
          actions: fixActions(issue.fix, actions),
        };
      });
    },
    // Also re-check when the config changes, and each minute for running entries.
    { delay: 300, needsRefresh: (u) => u.startState.field(model) !== u.state.field(model) },
  );
}

// Refs GitHub doesn't know, and PRs that close no ticket.
function githubIssues(m: Model): Issue[] {
  const out: Issue[] = [];
  for (const pl of m.parsed.lines) {
    if (pl.kind !== "entry") continue;
    m.resolution.refs.get(pl.entry.line)?.forEach((r, k) => {
      const { from, to } = pl.entry.refs[k];
      for (const t of r.targets) {
        if (t.kind !== "github") continue;
        const info = m.github.info.get(refKey(t));
        if (info && !info.found) {
          out.push({ line: pl.entry.line, from, to, severity: "warning", message: `${shortRef(t)}: ${info.error}` });
        } else if (info?.type === "pull" && info.closes.length === 0) {
          out.push({
            line: pl.entry.line,
            from,
            to,
            severity: "info",
            message: `${shortRef(t)} closes no ticket, so its time isn't reported`,
          });
        }
      }
    });
  }
  return out;
}

// ---- hover: what a project points at, with links to GitHub ----

function div(parent: HTMLElement, cls: string, text?: string): HTMLElement {
  const d = parent.appendChild(document.createElement("div"));
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
}

function link(ref: RefKey & { type?: "issue" | "pull" | null }, view: EditorView) {
  const a = document.createElement("a");
  a.href = githubUrl({ kind: "github", repo: ref.repo, number: ref.number, type: ref.type ?? null });
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = shortRef(ref);
  a.title = `Open ${ref.repo}#${ref.number} on GitHub`;
  // Back from GitHub, keep typing where you were.
  a.addEventListener("click", () => setTimeout(() => view.focus()));
  return a;
}

const meta = (i: GithubInfo & { found: true }) =>
  [i.type === "issue" ? "Issue" : "PR", i.state.toLowerCase(), i.labels.join(", ") || "no labels"].join(" · ");

function reportLine(box: HTMLElement, info: GithubInfo & { found: true }, m: Model) {
  const labels = m.config.report.labels;
  if (labels.length === 0) {
    div(box, "h-report", "No report labels in config.toml yet");
    return;
  }
  const label = reportLabel(info.labels, labels);
  if (label) div(box, "h-report h-yes", `Time is reported (${label})`);
  else div(box, "h-report", "Time isn't reported: no report label");
}

// One issue or PR: title, state and labels, and for a PR the tickets it closes.
function describe(dom: HTMLElement, t: Target & { kind: "github" }, m: Model, view: EditorView) {
  const box = div(dom, "h-target");
  const info = m.github.info.get(refKey(t));
  const head = div(box, "h-title");
  head.appendChild(link(t, view));
  if (info?.found) head.append(" ", info.title);

  if (!info) {
    div(box, "h-meta", m.github.error ? `Couldn't ask GitHub: ${m.github.error}` : "Asking GitHub…");
    return;
  }
  if (!info.found) {
    div(box, "h-meta h-bad", info.error);
    return;
  }
  div(box, "h-meta", meta(info));
  if (info.type === "issue") {
    reportLine(box, info, m);
    return;
  }
  if (info.closes.length === 0) {
    div(box, "h-report", "Closes no ticket, so its time isn't reported");
    return;
  }
  for (const c of info.closes) {
    const sub = div(box, "h-closes");
    const ci = m.github.info.get(refKey(c));
    const line = div(sub, "h-title");
    line.append("Closes ");
    line.appendChild(link({ ...c, type: "issue" }, view));
    if (ci?.found) {
      line.append(" ", ci.title);
      div(sub, "h-meta", meta(ci));
      reportLine(sub, ci, m);
    } else {
      div(sub, ci ? "h-meta h-bad" : "h-meta", ci ? ci.error : "Asking GitHub…");
    }
  }
}

const refHover = hoverTooltip((view, pos) => {
  const m = view.state.field(model);
  const line = view.state.doc.lineAt(pos);
  const pl = m.parsed.lines[line.number - 1];
  if (pl?.kind !== "entry") return null;
  const col = pos - line.from;
  const k = pl.entry.refs.findIndex((r) => r.from <= col && col <= r.to);
  const r = m.resolution.refs.get(pl.entry.line)?.[k];
  if (!r || r.problem || r.targets.length === 0) return null;

  const ref = pl.entry.refs[k];
  return {
    pos: line.from + ref.from,
    end: line.from + ref.to,
    above: true,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "h-hover";
      if (r.alias) div(dom, "h-alias", `Alias "${r.alias}"`);
      for (const t of r.targets) {
        if (t.kind === "github") describe(dom, t, view.state.field(model), view);
        else div(dom, "h-target", formatTarget(t));
      }
      return { dom };
    },
  };
});

// ---- look ----

const look = EditorView.theme({
  // Durations and day totals sit at the right edge of their line.
  ".cm-line[data-dur]::after, .h-day::after": {
    float: "right",
    paddingLeft: "2ch",
    pointerEvents: "none",
    userSelect: "none",
  },
  // A total that doesn't fit beside the text drops below it, inside its own line.
  ".cm-line[data-dur], .h-day": { display: "flow-root" },
  ".cm-line[data-dur]::after": { content: "attr(data-dur)", color: "var(--faint)" },
  ".h-running.cm-line[data-dur]::after": { color: "var(--accent)" },
  // Time that goes to a ticket with a report label: a thin bar at the left, faint once it's ✓.
  ".h-to-report": { boxShadow: "inset 2px 0 0 color-mix(in srgb, var(--ok) 70%, transparent)" },
  ".h-to-report.h-sent": { boxShadow: "inset 2px 0 0 color-mix(in srgb, var(--ok) 25%, transparent)" },
  ".h-day": { fontWeight: "600" },
  ".h-day::after": { content: "attr(data-total)", color: "var(--muted)", fontWeight: "400" },
  ".h-today .h-date": { color: "var(--accent)" },
  ".h-time": { color: "var(--time)" },
  ".h-ref": { color: "var(--ref)" },
  ".h-work": { color: "var(--work)" },
  ".h-nonwork": { color: "var(--muted)" },
  ".h-note": { color: "var(--faint)" },
  ".h-mark": { color: "var(--ok)" },
  ".h-hover": { padding: "6px 10px", maxWidth: "36rem", fontSize: "13px", lineHeight: "1.45" },
  ".h-alias": { color: "var(--muted)", marginBottom: "2px" },
  ".h-target + .h-target": { marginTop: "6px", paddingTop: "6px", borderTop: "1px solid var(--border)" },
  ".h-title": { color: "var(--fg)" },
  ".h-meta": { color: "var(--muted)", fontSize: "12px" },
  ".h-bad": { color: "var(--accent)" },
  ".h-report": { color: "var(--muted)", fontSize: "12px" },
  ".h-yes": { color: "var(--ok)" },
  ".h-closes": { marginTop: "4px", paddingLeft: "10px", borderLeft: "2px solid var(--border)" },
  ".h-hover a": { color: "var(--ref)", textDecoration: "none", fontFamily: "var(--mono)" },
  ".h-hover a:hover": { textDecoration: "underline" },
  ".h-hover a::after": { content: '" ↗"', color: "var(--faint)" },
  // Narrow, as in a side bar: the day's totals go on a row of their own.
  "@media (max-width: 560px)": {
    ".h-day::after": { float: "none", display: "block", paddingLeft: "0", fontSize: "0.86em", lineHeight: "1.5" },
  },
});

export function hours(config: Config, actions: HoursActions): Extension {
  return [
    model.init((state) => buildModel(state.doc.toString(), config)),
    decorations,
    clock,
    problems(actions),
    refHover,
    githubLookups,
    autocompletion({ override: [hoursCompletions], icons: false }),
    look,
  ];
}
