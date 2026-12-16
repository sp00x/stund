// Autocomplete in the hours editor: now as a start or end time, and projects
// (aliases, refs used before, work and non-work words, repo prefixes).

import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { findCommentColon, formatClock, minutesNow } from "../shared/parse.ts";
import { parseGithubRef } from "../shared/refs.ts";
import { model, type Model } from "./model.ts";

const MAX_RECENT = 60;

export function hoursCompletions(ctx: CompletionContext): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const now = formatClock(minutesNow());

  // Typing a start time at the start of a line: offer now, as a running entry.
  let m = /^(\d{0,4})$/.exec(before);
  if (m && (m[1] || ctx.explicit)) {
    const label = `${now}-`;
    if (!label.startsWith(m[1])) return null;
    return { from: line.from, options: [{ label, detail: "now" }], filter: false };
  }

  // Typing the end time after the dash: offer now.
  m = /^\s*[\d:]+-(\d{0,4})$/.exec(before);
  if (m) {
    if ((!m[1] && !ctx.explicit) || !now.startsWith(m[1])) return null;
    return { from: ctx.pos - m[1].length, options: [{ label: now, detail: "now" }], filter: false };
  }

  // A project: after the time, before the comment. The word being typed may
  // be where the comment starts (it isn't known yet), but not past that.
  m = /^\s*[\d:]+-?[\d:]*\s+(.*)$/.exec(before);
  if (!m || findCommentColon(m[1]) >= 0) return null;
  const word = /[^\s,]*$/.exec(before)![0];
  if (!word && !ctx.explicit) return null;
  const state = ctx.state.field(model);
  const pl = state.parsed.lines[line.number - 1];
  const wordAt = before.length - word.length;
  if (pl?.kind === "entry" && pl.entry.commentFrom !== null && wordAt > pl.entry.commentFrom) return null;
  const options = projectOptions(state, line.number - 1);
  return { from: ctx.pos - word.length, options, validFor: /^[^\s,:]*$/ };
}

// `skipLine` is the line being typed on: what's there is half-typed.
function projectOptions(m: Model, skipLine: number): Completion[] {
  const options: Completion[] = [];

  for (const [name, refs] of m.config.aliases) options.push({ label: name, detail: refs.join(", "), boost: 3 });

  // Refs used in the file, most recent first.
  const recent = new Map<string, { label: string; count: number; last: string }>();
  for (const day of [...m.parsed.days].reverse()) {
    for (const e of [...day.entries].reverse()) {
      if (e.line === skipLine) continue;
      for (const r of e.refs) {
        if (!parseGithubRef(r.text, m.config.prefixes)?.target) continue;
        const key = r.text.toLowerCase();
        const seen = recent.get(key);
        if (seen) seen.count++;
        else recent.set(key, { label: r.text, count: 1, last: day.date });
      }
    }
  }
  [...recent.values()].slice(0, MAX_RECENT).forEach((r, i) => {
    options.push({ label: r.label, detail: `${r.count}× · last ${r.last}`, boost: 2 - i / MAX_RECENT });
  });

  for (const word of m.config.work) options.push({ label: word, detail: "work", boost: 1 });
  for (const word of m.config.nonwork) options.push({ label: word, detail: "non-work", boost: 1 });

  for (const [prefix, repo] of m.config.prefixes) {
    if (prefix) options.push({ label: `${prefix}#`, detail: repo, boost: 0 });
  }
  return options;
}
