// Asks the server what GitHub says about the issues and PRs the file
// mentions, soon after they appear. Refs used in the last month are asked
// again once the answer is an hour old; older ones are asked once, and the
// server answers them from its cache.

import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { localDate } from "../shared/parse.ts";
import { githubRefsSince } from "../shared/refs.ts";
import { refKey, type GithubInfo, type RefKey } from "../shared/tickets.ts";
import { model, setConfig, setGithub } from "./model.ts";

const MAX_AGE = 60 * 60 * 1000;
const RECENT_DAYS = 31;
const DELAY = 800;
const RECHECK = 5 * 60 * 1000;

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
      const m = this.view.state.field(model);
      const since = localDate(new Date(now - RECENT_DAYS * 24 * 60 * 60 * 1000));
      const { recent, old } = githubRefsSince(m.parsed, m.resolution, since);
      const due = (maxAge: number) => (r: RefKey) => {
        const at = this.asked.get(refKey(r));
        return at === undefined || now - at > maxAge;
      };
      const refs = recent.filter(due(MAX_AGE));
      const older = old.filter(due(Infinity));
      const todo = [...refs, ...older];
      if (todo.length === 0) return;
      for (const r of todo) this.asked.set(refKey(r), now);

      try {
        const res = await fetch("/api/github", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refs, old: older }),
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
