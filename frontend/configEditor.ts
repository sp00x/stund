// The config.toml editor: TOML highlighting and squiggles for problems.

import type { Extension } from "@codemirror/state";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { tags } from "@lezer/highlight";
import { linter, type Diagnostic } from "@codemirror/lint";
import { readConfig } from "../shared/config.ts";

const style = HighlightStyle.define([
  { tag: tags.comment, color: "var(--faint)" },
  { tag: tags.atom, color: "var(--accent)", fontWeight: "600" }, // [section] headers and true/false
  { tag: tags.propertyName, color: "var(--time)" },
  { tag: tags.string, color: "var(--ref)" },
  { tag: tags.number, color: "var(--ok)" },
]);

const problems = linter(
  (view) => {
    const doc = view.state.doc;
    return readConfig(doc.toString()).problems.map((p): Diagnostic => {
      const line = doc.line(Math.min(Math.max(p.line + 1, 1), doc.lines));
      return { from: line.from, to: line.to, severity: p.severity, message: p.message };
    });
  },
  { delay: 300 },
);

export const configEditor: Extension = [StreamLanguage.define(toml), syntaxHighlighting(style), problems];
