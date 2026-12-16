// Editor support for the hours format: highlighting, a duration on each
// entry, totals on each date line, squiggles with quick fixes, hover info,
// running entries that tick, and autocomplete.

import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, hoverTooltip, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { linter, type Action, type Diagnostic } from "@codemirror/lint";
import { autocompletion } from "@codemirror/autocomplete";
import type { Config } from "../config.ts";
import { formatClock, formatMinutes, localDate, minutesNow, weekday, type Day, type Fix } from "../parse.ts";
import { formatTarget, githubUrl, isNonwork, isWorkWord } from "../refs.ts";
import { hoursCompletions } from "./complete.ts";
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
  return parts.filter(Boolean).join("  ·  ");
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
        out.push(
          Decoration.line({
            class: e.open ? "h-running" : "",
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
      return [...m.parsed.issues, ...m.resolution.issues].map((issue): Diagnostic => {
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

// ---- hover: what a project points at, with links to GitHub ----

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
      if (r.alias) dom.appendChild(document.createElement("div")).textContent = `Alias "${r.alias}"`;
      for (const t of r.targets) {
        const row = dom.appendChild(document.createElement("div"));
        if (t.kind !== "github") {
          row.textContent = formatTarget(t);
          continue;
        }
        const a = row.appendChild(document.createElement("a"));
        a.href = githubUrl(t);
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = formatTarget(t);
        a.title = "Open on GitHub";
        // Back from GitHub, keep typing where you were.
        a.addEventListener("click", () => setTimeout(() => view.focus()));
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
  ".cm-line[data-dur]::after": { content: "attr(data-dur)", color: "var(--faint)" },
  ".h-running.cm-line[data-dur]::after": { color: "var(--accent)" },
  ".h-day": { fontWeight: "600" },
  ".h-day::after": { content: "attr(data-total)", color: "var(--muted)", fontWeight: "400" },
  ".h-today .h-date": { color: "var(--accent)" },
  ".h-time": { color: "var(--time)" },
  ".h-ref": { color: "var(--ref)" },
  ".h-work": { color: "var(--work)" },
  ".h-nonwork": { color: "var(--muted)" },
  ".h-note": { color: "var(--faint)" },
  ".h-mark": { color: "var(--ok)" },
  ".h-hover": { padding: "4px 8px", fontFamily: "var(--mono)", fontSize: "13px" },
  ".h-hover a": { color: "var(--ref)", textDecoration: "none" },
  ".h-hover a:hover": { textDecoration: "underline" },
  ".h-hover a::after": { content: '" ↗"', color: "var(--faint)" },
});

export function hours(config: Config, actions: HoursActions): Extension {
  return [
    model.init((state) => buildModel(state.doc.toString(), config)),
    decorations,
    clock,
    problems(actions),
    refHover,
    autocompletion({ override: [hoursCompletions], icons: false }),
    look,
  ];
}
