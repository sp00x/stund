import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, parseClock, formatMinutes, type Line } from "../shared/parse.ts";

const entry = (line: Line) => {
  assert.equal(line.kind, "entry");
  return (line as Extract<Line, { kind: "entry" }>).entry;
};

test("reads a day with ranges, minutes, refs, comments and marks", () => {
  const p = parse(
    [
      "2026-12-16",
      "",
      "0800-0945 #1234: implemented upload retry ✓",
      "60 be#4043 fe#512: review and fixes",
      "1100-1130 lunch",
      "1130-1200 https://github.com/7Mountains/7m-backend/pull/1: url ref",
    ].join("\n"),
  );

  assert.equal(p.days.length, 1);
  const day = p.days[0];
  assert.equal(day.minutes, 105 + 60 + 30 + 30);
  assert.equal(day.first, 8 * 60);
  assert.equal(day.last, 12 * 60);

  const a = entry(p.lines[2]);
  assert.deepEqual([a.start, a.end, a.minutes], [480, 585, 105]);
  assert.deepEqual(a.refs.map((r) => r.text), ["#1234"]);
  assert.equal(a.comment, "implemented upload retry");
  assert.equal(a.reported, true);
  assert.equal(a.date, "2026-12-16");

  const b = entry(p.lines[3]);
  assert.deepEqual([b.start, b.end, b.minutes], [null, null, 60]);
  assert.deepEqual(b.refs.map((r) => r.text), ["be#4043", "fe#512"]);
  assert.equal(b.reported, false);

  const c = entry(p.lines[4]);
  assert.deepEqual(c.refs.map((r) => r.text), ["lunch"]);
  assert.equal(c.comment, "");

  const d = entry(p.lines[5]);
  assert.deepEqual(d.refs.map((r) => r.text), ["https://github.com/7Mountains/7m-backend/pull/1"]);
  assert.equal(d.comment, "url ref");

  // 0945 -> 1100 is a gap (the 60-minute entry has no times).
  assert.deepEqual(
    p.issues.map((i) => [i.line, i.severity, i.message]),
    [[4, "info", "1h 15m gap since 0945"]],
  );
});

test("ref columns point at the text", () => {
  const s = "60 be#4043, fe#512: x";
  const e = entry(parse(`2026-01-01\n${s}`).lines[1]);
  for (const r of e.refs) assert.equal(s.slice(r.from, r.to), r.text);
});

test("flags overlaps against the entry that is still running", () => {
  const p = parse(["2026-12-16", "0800-1200 a", "0900-1000 b", "1100-1300 c"].join("\n"));
  assert.deepEqual(
    p.issues.map((i) => [i.line, i.message]),
    [
      [2, "Overlaps 0800-1200 on line 2"],
      [3, "Overlaps 0800-1200 on line 2"],
    ],
  );
});

test("flags lines it can't read", () => {
  const p = parse(
    [
      "0800-0900 before any date",
      "2026-02-30",
      "2026-12-16",
      "0900-0800 backwards",
      "0900- open",
      "0800 looks like a time",
      "hello",
      "0900-1000",
      "1000-1100 : no project",
      "2500-2600 x",
      "2026-12-16",
    ].join("\n"),
    { today: "2026-12-17" },
  );
  assert.deepEqual(
    p.issues.map((i) => [i.line, i.severity, i.message]),
    [
      [0, "error", "No date above this entry"],
      [1, "error", "Not a real date"],
      [3, "error", "End time is before start time"],
      [4, "error", "Missing end time"],
      [5, "error", "Missing end time. Write a range like 0800-0945, or minutes like 60"],
      [6, "error", "Start the line with a time range like 0800-0945, or minutes like 60"],
      [7, "error", "Missing project after the time"],
      [8, "error", "Missing project after the time"],
      [9, "error", "2500 is not a time"],
      [9, "error", "2600 is not a time"],
      [10, "warning", "2026-12-16 is also on line 3"],
    ],
  );
  assert.equal(p.lines[6].kind, "invalid");
});

test("clock and duration formats", () => {
  assert.equal(parseClock("0800"), 480);
  assert.equal(parseClock("800"), 480);
  assert.equal(parseClock("08:00"), 480);
  assert.equal(parseClock("2400"), 1440);
  assert.equal(parseClock("2401"), null);
  assert.equal(parseClock("0860"), null);
  assert.equal(formatMinutes(45), "45m");
  assert.equal(formatMinutes(120), "2h");
  assert.equal(formatMinutes(105), "1h 45m");
});

test("# lines are notes, anywhere", () => {
  const p = parse(["# before any date", "2026-12-16", "  # indented note", "0800-0900 a", "#1234 is a note too"].join("\n"));
  assert.deepEqual(p.lines.map((l) => l.kind), ["note", "date", "note", "entry", "note"]);
  assert.deepEqual(p.issues, []);
  assert.equal(p.days[0].entries.length, 1);
});

test("a range without an end runs until now, but only today", () => {
  const text = ["2026-12-15", "1500- forgot", "2026-12-16", "0800-0900 a", "0930- b: still going", "1600- c"].join("\n");
  const p = parse(text, { today: "2026-12-16", now: 10 * 60 + 15 });

  const old = entry(p.lines[1]);
  assert.equal(old.open, false);
  assert.equal(old.minutes, null);

  const running = entry(p.lines[4]);
  assert.deepEqual([running.open, running.start, running.end, running.minutes], [true, 570, null, 45]);
  assert.equal(running.comment, "still going");

  const later = entry(p.lines[5]);
  assert.deepEqual([later.open, later.minutes], [true, null]);

  const day = p.days[1];
  assert.deepEqual([day.minutes, day.first, day.last, day.open], [60 + 45, 480, 615, true]);
  assert.deepEqual(
    p.issues.map((i) => [i.line, i.severity, i.message, i.fix?.kind]),
    [
      [1, "error", "Missing end time", undefined],
      [4, "info", "Running, 45m so far", "end"],
      [5, "warning", "Starts later today", undefined],
      [4, "info", "30m gap since 0900", undefined],
    ],
  );
});

test("a running entry overlaps what starts after it", () => {
  const p = parse(["2026-12-16", "0800- a", "0900-0930 b"].join("\n"), { today: "2026-12-16", now: 600 });
  assert.deepEqual(p.issues.filter((i) => i.severity === "warning").map((i) => [i.line, i.message]), [
    [2, "Overlaps 0800-now on line 2"],
  ]);
});

test("the first word is a project; later words only if they're refs or known", () => {
  const known = new Set(["upload", "møte"]);
  const isKnown = (w: string) => known.has(w.toLowerCase());
  const e = (line: string) => entry(parse(`2026-12-15\n${line}`, { today: "2026-12-16", isKnown }).lines[1]);
  const view = (line: string) => {
    const x = e(line);
    return [x.refs.map((r) => r.text), x.comment, x.commentFrom === null ? null : line.slice(x.commentFrom)];
  };

  assert.deepEqual(view("0945-1000 m3 ticket follow-p arni"), [["m3"], "ticket follow-p arni", "ticket follow-p arni"]);
  assert.deepEqual(view("0900-1000 fe#8284 be#4188: testing"), [["fe#8284", "be#4188"], "testing", "testing"]);
  assert.deepEqual(view("0900-1000 m3 Upload, Møte rest of it"), [["m3", "Upload", "Møte"], "rest of it", "rest of it"]);
  assert.deepEqual(view("0900-1000 m3: comment"), [["m3"], "comment", "comment"]);
  assert.deepEqual(view("0900-1000 m3 ticket: with colon"), [["m3"], "ticket: with colon", "ticket: with colon"]);
  assert.deepEqual(view("0900-1000 m3 : spaced colon"), [["m3"], "spaced colon", "spaced colon"]);
  assert.deepEqual(view("0900-1000 m3 ab#1 https://github.com/a/b/pull/2 then text"), [
    ["m3", "ab#1", "https://github.com/a/b/pull/2"],
    "then text",
    "then text",
  ]);
  assert.deepEqual(view("0900-1000 ?"), [["?"], "", null]);
  assert.deepEqual(view("0900-1000 m3 words ✓"), [["m3"], "words", "words ✓"]);
});
