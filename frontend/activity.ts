// The activity panel: what you did on GitHub on the day the cursor is in, one
// row per issue, PR, or branch with no PR. Clicking a row adds a line for it
// to that day.

import type { EditorView, ViewUpdate } from "@codemirror/view";
import { isExcluded, type ActivityRow, type DayActivity } from "../shared/activity.ts";
import { formatClock, localDate, minutesNow, weekday } from "../shared/parse.ts";
import { entryLine, insertEntry, isLogged, loggedKeys, refText } from "./activityEdit.ts";
import { model } from "./model.ts";

const OPEN_KEY = "hours.activity"; // whether the panel is open, kept across reloads
const DELAY = 250; // wait for the cursor to settle before asking
const RECHECK = 60_000; // a day that isn't final is asked about again after a minute
const POLL = 5 * 60_000; // while open on such a day

interface Answer {
  data: DayActivity | null;
  at: number;
  error: string | null; // the server couldn't be asked
}

type Child = Node | string | null | false | undefined;

function h(tag: string, props: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

// Storage can be off, e.g. in a frame: then the panel starts closed.
function remember(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "");
  } catch {}
}
function wasOpen(): boolean {
  try {
    return !!localStorage.getItem(OPEN_KEY);
  } catch {
    return false;
  }
}

const span = (from: number, to: number) => (to > from ? `${formatClock(from)}–${formatClock(to)}` : formatClock(from));

export function activityPanel(hours: EditorView) {
  const $ = (id: string) => document.getElementById(id)!;
  const panel = $("activity");
  const body = $("activity-body");
  const title = $("activity-day");
  const foot = $("activity-foot");
  const button = $("activity-button");

  const answers = new Map<string, Answer>();
  const asking = new Set<string>();
  let date: string | null = null; // the day at the cursor
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drawn = ""; // what's on screen, so the same isn't drawn again

  function dayAtCursor(): string | null {
    const days = hours.state.field(model).parsed.days;
    const line = hours.state.doc.lineAt(hours.state.selection.main.head).number - 1;
    let found: string | null = null;
    for (const d of days) {
      if (d.line > line) break;
      found = d.date;
    }
    return found;
  }

  function follow() {
    if (panel.hidden) return;
    const d = dayAtCursor();
    if (d !== date) {
      date = d;
      clearTimeout(timer);
      if (d) timer = setTimeout(() => void ask(d), DELAY);
    }
    render();
  }

  async function ask(d: string, refresh = false) {
    const known = answers.get(d);
    if (d > localDate() || asking.has(d)) return;
    if (!refresh && known && (known.data?.final || Date.now() - known.at < RECHECK)) return;
    asking.add(d);
    render();
    try {
      const res = await fetch("/api/activity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date: d, refresh }),
      });
      if (!res.ok) throw new Error((await res.text()) || `The server said ${res.status}`);
      answers.set(d, { data: await res.json(), at: Date.now(), error: null });
    } catch (err) {
      answers.set(d, { data: known?.data ?? null, at: Date.now(), error: (err as Error).message });
    } finally {
      asking.delete(d);
      render();
    }
  }

  function render() {
    if (panel.hidden) return;
    const m = hours.state.field(model);
    const day = date === null ? undefined : m.parsed.days.find((x) => x.date === date);
    const logged = day ? loggedKeys(day, m.resolution, m.github.info) : new Set<string>();
    const answer = date === null ? undefined : answers.get(date);
    const { prefixes, activity } = m.config;
    const key = JSON.stringify([date, answer?.at, date !== null && asking.has(date), [...logged], [...prefixes], activity.exclude]);
    if (key === drawn) return;
    drawn = key;

    title.textContent = date ? `${weekday(date)} ${date}` : "";
    foot.textContent = "";
    if (date === null) return show(note("Put the cursor in a day to see what you did on GitHub that day."));
    if (date > localDate()) return show(note("This day hasn't happened yet."));

    const data = answer?.data;
    if (answer?.error) foot.append(h("span", { class: "a-error" }, `Couldn't ask the server: ${answer.error}`));
    else if (data?.error) foot.append(h("span", { class: "a-error" }, `Couldn't read GitHub's feed: ${data.error}`));
    else if (asking.has(date)) foot.append("Asking GitHub…");
    else if (data?.checkedAt && !data.final) foot.append(`Checked ${formatClock(minutesNow(new Date(data.checkedAt)))}`);
    if (!data) return show(answer?.error ? null : note("Asking GitHub…"));

    const parts: Child[] = [];
    const whole = data.rows.length === 0 && data.missing[0]?.from === 0;
    if (whole) {
      parts.push(note("GitHub's feed doesn't go back this far. It keeps only your last 300 events."));
    } else {
      if (data.missing.length > 0) {
        const when = data.missing.map((x) => span(x.from, x.to)).join(", ");
        parts.push(note(`GitHub's feed no longer has ${when} of this day, so this may not be all.`, "a-warn"));
      }
      const rows = data.rows.filter((r) => !isExcluded(r.repo, activity.exclude));
      const hidden = data.rows.length - rows.length;
      if (rows.length === 0) parts.push(note("Nothing on GitHub this day."));
      for (const row of rows) parts.push(rowView(row, isLogged(row, logged), prefixes));
      if (hidden > 0) {
        const repos = new Set(data.rows.filter((r) => isExcluded(r.repo, activity.exclude)).map((r) => r.repo));
        parts.push(note(`Not shown: ${hidden === 1 ? "1 row" : `${hidden} rows`} in ${[...repos].join(", ")}, excluded in config.toml.`, "a-hidden"));
      }
    }
    show(...parts);
  }

  const note = (text: string, cls = "") => h("p", { class: `a-note ${cls}` }, text);

  function show(...parts: Child[]) {
    body.replaceChildren(...parts.filter((x): x is Node => !!x));
  }

  function rowView(row: ActivityRow, logged: boolean, prefixes: Map<string, string>): HTMLElement {
    const ref = row.number !== null ? refText(row.repo, row.number, prefixes) : (row.repo.split("/")[1] ?? row.repo);
    const name = row.number !== null ? row.title : row.branch;
    const what = row.verbs.map((v) => (v.count > 1 ? `${v.verb} ${v.count}×` : v.verb));
    if (logged) what.push("already in the day");
    const insert = h(
      "button",
      { class: "a-insert", type: "button", title: "Add a line for this to the day" },
      h("span", { class: "a-time" }, span(row.first, row.last)),
      h(
        "span",
        { class: "a-main" },
        h("span", { class: "a-head" }, h("span", { class: "a-ref" }, ref), name && ` ${name}`),
        h("span", { class: "a-what" }, what.join(" · ")),
      ),
    );
    insert.addEventListener("click", () => add(row));
    const open = h("a", { class: "a-open", href: row.url, target: "_blank", rel: "noopener noreferrer", title: "Open on GitHub" }, "↗");
    // Back from GitHub, keep typing where you were.
    open.addEventListener("click", () => setTimeout(() => hours.focus()));
    return h("div", { class: logged ? "a-row a-logged" : "a-row" }, insert, open);
  }

  function add(row: ActivityRow) {
    const m = hours.state.field(model);
    const day = m.parsed.days.find((x) => x.date === date);
    if (!day) return;
    const change = insertEntry(hours.state.doc.toString(), day, entryLine(row, m.config.prefixes), row.first);
    hours.dispatch({
      changes: { from: change.from, insert: change.insert },
      selection: { anchor: change.cursor },
      scrollIntoView: true,
      userEvent: "input.activity",
    });
    hours.focus();
  }

  function toggle(open: boolean = !!panel.hidden) {
    panel.hidden = !open;
    button.setAttribute("aria-pressed", String(open));
    remember(open);
    date = null;
    drawn = "";
    follow();
  }

  $("activity-refresh").addEventListener("click", () => {
    if (date) void ask(date, true);
    hours.focus();
  });
  $("activity-close").addEventListener("click", () => {
    toggle(false);
    hours.focus();
  });
  setInterval(() => {
    if (!panel.hidden && date) void ask(date);
  }, POLL);
  if (wasOpen()) toggle(true);

  return {
    toggle,
    /** Follows the cursor, and the day's lines as they change. */
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged || u.startState.field(model) !== u.state.field(model)) follow();
    },
  };
}
