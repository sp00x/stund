// Small text edits to config.toml that keep its comments and layout.

import { tableName } from "../shared/config.ts";

export interface TextEdit {
  from: number;
  insert: string;
  cursor: number; // where to put the cursor after the edit
}

/** A TOML key, quoted only when it has to be. */
export function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Adds `line` as the last setting in [table], creating the table at the end
 * if it's missing. `cursorAt` is a column in `line`.
 */
export function addTableLine(text: string, table: string, line: string, cursorAt = line.length): TextEdit {
  const lines = text.split("\n");
  const header = lines.findIndex((l) => tableName(l) === table);

  if (header < 0) {
    const gap = text === "" || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    const head = `${gap}[${table}]\n`;
    return { from: text.length, insert: `${head}${line}\n`, cursor: text.length + head.length + cursorAt };
  }

  // The section ends at the next header. Comments and blank lines just above
  // that header belong to the next section, so insert above them.
  let next = lines.findIndex((l, i) => i > header && tableName(l) !== null);
  if (next < 0) next = lines.length;
  let last = next - 1;
  while (last > header && /^\s*(#.*)?$/.test(lines[last])) last--;

  const at = lineEnd(lines, last);
  return { from: at, insert: `\n${line}`, cursor: at + 1 + cursorAt };
}

/** Adds a string to the list `key = [...]` in [table], creating the key or table if missing. */
export function addListItem(text: string, table: string, key: string, item: string): TextEdit {
  const value = JSON.stringify(item);
  const lines = text.split("\n");
  const header = lines.findIndex((l) => tableName(l) === table);
  const keyRe = new RegExp(`^\\s*(["']?)${key}\\1\\s*=\\s*\\[`);

  let keyLine = -1;
  for (let i = header + 1; header >= 0 && i < lines.length && tableName(lines[i]) === null; i++) {
    if (keyRe.test(lines[i])) {
      keyLine = i;
      break;
    }
  }
  if (keyLine < 0) {
    const line = `${tomlKey(key)} = [${value}]`;
    return addTableLine(text, table, line);
  }

  const open = lineStart(lines, keyLine) + lines[keyLine].indexOf("[", lines[keyLine].indexOf("="));
  const close = closingBracket(text, open);
  if (close < 0) return addTableLine(text, table, `${tomlKey(key)} = [${value}]`); // broken list; the linter will say so

  let j = close - 1;
  while (j > open && /\s/.test(text[j])) j--;
  const insert = text[j] === "[" ? value : text[j] === "," ? ` ${value}` : `, ${value}`;
  return { from: j + 1, insert, cursor: j + 1 + insert.length };
}

// The ] that closes the [ at `open`, skipping strings and comments.
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) if (c === '"' && text[i] === "\\") i++;
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "[") {
      depth++;
    } else if (c === "]" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function lineStart(lines: string[], n: number): number {
  let pos = 0;
  for (let i = 0; i < n; i++) pos += lines[i].length + 1;
  return pos;
}

function lineEnd(lines: string[], n: number): number {
  return lineStart(lines, n) + lines[n].length;
}
