// The Report dialog: shows which /time comments a report would post, update
// or delete, sends the ones you leave ticked, and marks reported lines ✓.

import type { EditorView } from "@codemirror/view";
import { MARK, formatMinutes, weekday } from "../shared/parse.ts";
import { githubUrl } from "../shared/refs.ts";
import { timeComment, type Plan, type PlanItem } from "../shared/report.ts";
import { shortRef } from "../shared/tickets.ts";

type PlanResponse = Plan & { dryRun: boolean };
interface Result {
  id: string;
  ok: boolean;
  url?: string;
  error?: string;
}
interface Mark {
  line: number;
  text: string;
}

type Child = Node | string | null | false | undefined;

function h(tag: string, props: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

const link = (href: string, text: string) => h("a", { href, target: "_blank", rel: "noopener" }, text);

function ago(ms: number): string {
  const min = (Date.now() - ms) / 60_000;
  if (min < 1.5) return "just now";
  if (min < 60) return `${Math.round(min)} min ago`;
  if (min < 36 * 60) return `${Math.round(min / 60)} h ago`;
  const days = Math.round(min / 60 / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  if (!res.ok) throw new Error(data.error || `The server said ${res.status}`);
  return data;
}

/** Adds ✓ to lines that are still as they were when the report was sent. Returns how many. */
function applyMarks(view: EditorView, marks: Mark[]): number {
  const doc = view.state.doc;
  const changes = [];
  for (const m of marks) {
    if (m.line + 1 > doc.lines) continue;
    const line = doc.line(m.line + 1);
    if (line.text !== m.text) continue;
    changes.push({ from: line.from + line.text.trimEnd().length, insert: ` ${MARK}` });
  }
  if (changes.length > 0) view.dispatch({ changes, userEvent: "input.report" });
  return changes.length;
}

export function reportDialog(hours: EditorView, configText: () => string) {
  const $ = (id: string) => document.getElementById(id)!;
  const dialog = $("report") as HTMLDialogElement;
  const body = $("report-body");
  const mode = $("report-mode");
  const summary = $("report-summary");
  const send = $("report-send") as HTMLButtonElement;
  const close = $("report-close") as HTMLButtonElement;

  let run = 0; // ignores answers for a dialog that was closed meanwhile
  let plan: PlanResponse | null = null;
  let sending = false;

  const checked = () =>
    [...body.querySelectorAll<HTMLInputElement>(".r-item input:checked")].map(
      (c) => plan!.items.find((i) => i.id === c.value)!,
    );

  function showCount() {
    const n = checked().length;
    send.textContent = n === 1 ? "Send 1 change" : `Send ${n} changes`;
    send.disabled = n === 0;
  }

  function message(text: string, cls = "") {
    body.replaceChildren(h("p", { class: `r-message ${cls}` }, text));
  }

  async function open() {
    const mine = ++run;
    plan = null;
    mode.textContent = "";
    summary.textContent = "";
    send.hidden = true;
    close.textContent = "Cancel";
    message("Checking GitHub…", "r-muted");
    dialog.showModal();
    close.focus();
    try {
      const p = await post<PlanResponse>("/api/report/plan", { hours: hours.state.doc.toString(), config: configText() });
      if (mine !== run) return;
      plan = p;
      render(p);
    } catch (err) {
      if (mine === run) message((err as Error).message, "r-error");
    }
  }

  function render(p: PlanResponse) {
    mode.textContent = p.dryRun ? "Dry run: nothing goes to GitHub" : "";
    const parts: Child[] = [];
    if (p.unsure.length > 0) {
      parts.push(
        h(
          "p",
          { class: "r-message r-error" },
          "Left out until GitHub answers for their refs: ",
          p.unsure.map((u) => `${u.date} (${u.refs.map(shortRef).join(", ")})`).join(", "),
          ". Try again in a while.",
        ),
      );
    }
    if (p.items.length === 0) {
      parts.push(
        h(
          "p",
          { class: "r-message r-muted" },
          p.upToDate.length > 0 ? "Nothing new to report: every comment is up to date." : "Nothing to report.",
        ),
      );
      body.replaceChildren(...parts.filter((x): x is Node => !!x));
      close.textContent = "Close";
      return;
    }

    const days = new Map<string, PlanItem[]>();
    for (const item of p.items) days.set(item.date, [...(days.get(item.date) ?? []), item]);
    for (const [date, items] of days) parts.push(day(date, items));
    body.replaceChildren(...parts.filter((x): x is Node => !!x));
    send.hidden = false;
    showCount();
  }

  /** A day's rows under a heading whose checkbox ticks or unticks them all. */
  function day(date: string, items: PlanItem[]): HTMLElement {
    const all = h("input", { type: "checkbox", checked: "" }) as HTMLInputElement;
    const rows = items.map(row);
    const boxes = rows.map((r) => r.querySelector("input")!);
    all.addEventListener("change", () => {
      for (const b of boxes) b.checked = all.checked;
      showCount();
    });
    for (const b of boxes) {
      b.addEventListener("change", () => {
        const n = boxes.filter((x) => x.checked).length;
        all.checked = n === boxes.length;
        all.indeterminate = n > 0 && n < boxes.length;
      });
    }
    return h("section", { class: "r-day" }, h("h3", {}, h("label", {}, all, `${weekday(date)} ${date}`)), ...rows);
  }

  function row(item: PlanItem): HTMLElement {
    const box = h("input", { type: "checkbox", value: item.id, checked: "" }) as HTMLInputElement;
    box.addEventListener("change", showCount);
    const ticket = githubUrl({ kind: "github", repo: item.ticket.repo, number: item.ticket.number, type: "issue" });
    const r = item.record;
    const posted = r && h("span", { class: "r-muted" }, " · ", link(r.url, "posted"), ` ${ago(r.postedAt)}`);
    const action =
      item.action === "post"
        ? h("div", { class: "r-action" }, h("b", {}, "Post "), h("code", {}, timeComment(item.hours, item.date)))
        : item.action === "update"
          ? h(
              "div",
              { class: "r-action" },
              h("b", {}, "Update "),
              h("code", {}, `/time ${r!.hours} → ${item.hours} ${item.date}`),
              posted,
            )
          : h("div", { class: "r-action" }, h("b", {}, "Delete "), h("code", {}, timeComment(r!.hours, item.date)), posted);
    const sources =
      item.sources.length > 0
        ? h(
            "ul",
            { class: "r-sources" },
            ...item.sources.map((s) => h("li", {}, h("code", {}, s.text.trim()), h("span", {}, formatMinutes(Math.round(s.minutes))))),
          )
        : h("p", { class: "r-sources r-muted" }, "No time on this ticket that day any more.");
    return h(
      "label",
      { class: "r-item", "data-action": item.action, "data-id": item.id },
      box,
      h(
        "div",
        {},
        h("div", { class: "r-ticket" }, link(ticket, shortRef(item.ticket)), " ", h("span", {}, item.title ?? "")),
        action,
        sources,
        h("div", { class: "r-result" }),
      ),
    );
  }

  async function apply() {
    if (!plan) return;
    const items = checked();
    sending = true;
    send.disabled = close.disabled = true;
    send.textContent = "Sending…";
    for (const box of body.querySelectorAll<HTMLInputElement>("input[type=checkbox]")) box.disabled = true;
    try {
      const { results, mark } = await post<{ results: Result[]; mark: Mark[] }>("/api/report/apply", {
        hours: hours.state.doc.toString(),
        config: configText(),
        items: items.map(({ id, action, hours }) => ({ id, action, hours })),
      });
      showResults(results, applyMarks(hours, mark));
    } catch (err) {
      summary.textContent = (err as Error).message;
      summary.className = "r-error";
      send.textContent = "Try again";
      send.disabled = false;
    } finally {
      sending = false;
      close.disabled = false;
    }
  }

  function showResults(results: Result[], marked: number) {
    const done = { post: "Posted", update: "Updated", delete: "Deleted" };
    for (const el of body.querySelectorAll<HTMLElement>(".r-item")) {
      const out = el.querySelector(".r-result")!;
      const res = results.find((r) => r.id === el.dataset.id);
      const action = el.dataset.action as keyof typeof done;
      if (!res) {
        el.classList.add("r-skipped");
        out.replaceChildren("Not sent");
      } else if (res.ok) {
        out.className = "r-result r-ok";
        out.replaceChildren(`${done[action]} `, res.url && action !== "delete" ? link(res.url, "see comment") : "");
      } else {
        out.className = "r-result r-error";
        out.replaceChildren(res.error ?? "Failed");
      }
    }
    const ok = results.filter((r) => r.ok).length;
    const failed = results.length - ok;
    summary.className = failed > 0 ? "r-error" : "";
    summary.textContent = [
      `${ok} sent`,
      failed > 0 && `${failed} failed`,
      marked > 0 && `${marked} line${marked === 1 ? "" : "s"} marked ${MARK}`,
    ]
      .filter(Boolean)
      .join(" · ");
    send.hidden = true;
    close.textContent = "Done";
    close.disabled = false;
    close.focus();
  }

  send.addEventListener("click", apply);
  close.addEventListener("click", () => dialog.close());
  // Stay open while sending, so the results and marks aren't missed.
  dialog.addEventListener("cancel", (e) => {
    if (sending) e.preventDefault();
  });
  dialog.addEventListener("close", () => {
    run++;
    hours.focus();
  });

  return { open };
}
