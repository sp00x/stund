// Asks the server what GitHub says about the issues and PRs the file
// mentions: soon after they appear, and again once the answer is an hour old.

import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { refKey, type GithubInfo, type RefKey } from "../tickets.ts";
import { model, setConfig, setGithub, type Model } from "./model.ts";

const MAX_AGE = 60 * 60 * 1000;
const DELAY = 800;
const RECHECK = 5 * 60 * 1000;

/** The GitHub refs the file mentions, directly or through aliases. */
export function githubRefs(m: Model): RefKey[] {
  const out = new Map<string, RefKey>();
  for (const list of m.resolution.refs.values()) {
    for (const r of list) {
      for (const t of r.targets) if (t.kind === "github") out.set(refKey(t), { repo: t.repo, number: t.number });
    }
  }
  return [...out.values()];
}

export const githubLookups = ViewPlugin.fromClass(
  class {
    view: EditorView;
    info = new Map<string, GithubInfo>();
    asked = new Map<string, number>(); // refKey -> when we last asked
    error: string | null = null;
    timer: ReturnType<typeof setTimeout> | undefined;
    interval: ReturnType<typeof setInterval>;

    constructor(view: EditorView) {
      this.view = view;
      this.schedule();
      this.interval = setInterval(() => this.schedule(), RECHECK);
    }

    update(u: ViewUpdate) {
      if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(setConfig)))) this.schedule();
    }

    schedule() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.run(), DELAY);
    }

    async run() {
      const now = Date.now();
      const todo = githubRefs(this.view.state.field(model)).filter((r) => {
        const at = this.asked.get(refKey(r));
        return at === undefined || now - at > MAX_AGE;
      });
      if (todo.length === 0) return;
      for (const r of todo) this.asked.set(refKey(r), now);

      try {
        const res = await fetch("/api/github", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refs: todo }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        for (const i of body.info as GithubInfo[]) this.info.set(refKey(i), i);
        this.error = null;
      } catch (err) {
        this.error = (err as Error).message;
        for (const r of todo) this.asked.delete(refKey(r)); // try again later
      }
      this.view.dispatch({ effects: setGithub.of({ info: new Map(this.info), error: this.error }) });
    }

    destroy() {
      clearTimeout(this.timer);
      clearInterval(this.interval);
    }
  },
);
