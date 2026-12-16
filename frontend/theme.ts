// What both editors share: the basic setup and the look.

import type { Extension } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { lintGutter, lintKeymap } from "@codemirror/lint";
import { completionKeymap } from "@codemirror/autocomplete";

export function basics(): Extension {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    lintGutter(),
    EditorView.lineWrapping,
    keymap.of([...completionKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, ...lintKeymap]),
    theme,
  ];
}

const tooltip = {
  backgroundColor: "var(--bg)",
  color: "var(--fg)",
  border: "1px solid var(--border)",
  borderRadius: "6px",
  fontFamily: "var(--sans)",
  fontSize: "13px",
  boxShadow: "0 4px 14px rgb(0 0 0 / 0.08)",
};

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "15px", color: "var(--fg)", backgroundColor: "var(--bg)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65" },
  ".cm-content": { padding: "1rem 0 40vh", caretColor: "var(--fg)" },
  // A line that wraps goes on 2 characters in, so its rows read as one line.
  ".cm-line": { paddingRight: "1.25rem", paddingLeft: "calc(6px + 2ch)", textIndent: "-2ch" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--faint)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 0.75rem 0 1rem", fontSize: "12px" },
  ".cm-activeLine": { backgroundColor: "var(--active)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--muted)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "var(--selection)",
  },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--selection) 60%, transparent)" },

  ".cm-lintRange-info": { backgroundImage: "none", borderBottom: "1px dotted var(--faint)" },
  ".cm-tooltip": tooltip,
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "14px", maxHeight: "16em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 10px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--selection)", color: "var(--fg)" },
  ".cm-completionDetail": { marginLeft: "2ch", fontStyle: "normal", color: "var(--muted)", fontFamily: "var(--sans)", fontSize: "12px" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "600" },
  ".cm-diagnostic": { padding: "4px 8px" },
  // Narrow, as in a side bar. (CodeMirror shows gutters with !important.)
  "@media (max-width: 560px)": {
    ".cm-scroller": { fontSize: "14px" },
    ".cm-lineNumbers": { display: "none !important" },
    ".cm-line": { paddingRight: "0.6rem" },
    ".cm-content": { paddingTop: "0.6rem" },
  },
  ".cm-diagnosticAction": {
    backgroundColor: "var(--time)",
    color: "var(--bg)",
    borderRadius: "4px",
    padding: "1px 8px",
    marginLeft: "8px",
    font: "inherit",
  },
});
