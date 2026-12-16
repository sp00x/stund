import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG_TEXT } from "../shared/config.ts";
import { addListItem, addTableLine, tomlKey, type TextEdit } from "../frontend/configEdit.ts";

const apply = (text: string, e: TextEdit) => text.slice(0, e.from) + e.insert + text.slice(e.from);

test("adds an alias right under an empty [aliases], not after the next section's comment", () => {
  const e = addTableLine(DEFAULT_CONFIG_TEXT, "aliases", 'upload = ""', 'upload = "'.length);
  const out = apply(DEFAULT_CONFIG_TEXT, e);
  assert.match(out, /\[aliases\]\nupload = ""\n\n# Work that isn't a ticket or PR/);
  assert.equal(out.slice(e.cursor - 'upload = "'.length, e.cursor + 1), 'upload = ""');
});

test("adds after the last setting of a section", () => {
  const text = "[aliases]\na = \"#1\"\n# note\nb = \"#2\"\n\n# next\n[report]\n";
  const out = apply(text, addTableLine(text, "aliases", 'c = "#3"'));
  assert.equal(out, "[aliases]\na = \"#1\"\n# note\nb = \"#2\"\nc = \"#3\"\n\n# next\n[report]\n");
});

test("creates a missing section at the end", () => {
  assert.equal(apply("[report]\nlabels = []", addTableLine("[report]\nlabels = []", "aliases", "x = 1")), "[report]\nlabels = []\n\n[aliases]\nx = 1\n");
  assert.equal(apply("", addTableLine("", "aliases", "x = 1")), "[aliases]\nx = 1\n");
});

test("adds to a list, one-line or multi-line", () => {
  const out = apply(DEFAULT_CONFIG_TEXT, addListItem(DEFAULT_CONFIG_TEXT, "nonwork", "words", "admin"));
  assert.match(out, /words = \["slack", "lunch", "break", "admin"\]/);

  const multi = '[nonwork]\nwords = [\n  "slack", # chat\n  "lunch",\n]\n';
  assert.equal(apply(multi, addListItem(multi, "nonwork", "words", "x")), '[nonwork]\nwords = [\n  "slack", # chat\n  "lunch", "x"\n]\n');

  const empty = "[nonwork]\nwords = []\n";
  assert.equal(apply(empty, addListItem(empty, "nonwork", "words", "x")), '[nonwork]\nwords = ["x"]\n');

  assert.equal(apply("[nonwork]\n", addListItem("[nonwork]\n", "nonwork", "words", "x")), '[nonwork]\nwords = ["x"]\n');
});

test("quotes keys only when needed", () => {
  assert.equal(tomlKey("upload-2"), "upload-2");
  assert.equal(tomlKey("a.b"), '"a.b"');
});
