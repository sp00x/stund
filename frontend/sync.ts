// Keeps an editor and its file in step: saves shortly after you stop typing,
// and takes in changes made to the file elsewhere.

import { Annotation, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export interface Snapshot {
  text: string;
  hash: string;
}

export type FileName = "hours" | "config";

export type Status = "saved" | "editing" | "saving" | "offline" | "conflict";

export interface SyncUi {
  status(status: Status): void;
  conflict(show: boolean): void;
}

/** Marks changes that came from the file, so they aren't saved back. */
export const fromDisk = Annotation.define<boolean>();

const SAVE_DELAY = 400;
const RETRY_DELAY = 3000;

/** Who saved: a page ignores the change events for its own saves. */
export const clientId = crypto.randomUUID();

export class Sync {
  readonly file: FileName;
  private view: EditorView | null = null;
  private base: Snapshot; // the file on disk that the editor's text is based on
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = false;
  private disk: Snapshot | null = null; // a disk version we're in conflict with
  private ui: SyncUi;

  constructor(file: FileName, initial: Snapshot, ui: SyncUi) {
    this.file = file;
    this.base = initial;
    this.ui = ui;
  }

  attach(view: EditorView) {
    this.view = view;
    this.ui.status("saved");
  }

  get dirty(): boolean {
    return this.inFlight || (this.view !== null && this.view.state.doc.toString() !== this.base.text);
  }

  /** The person edited the text. */
  edited() {
    if (this.disk) return;
    this.ui.status("editing");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), SAVE_DELAY);
  }

  /** Saves pending edits without waiting for the pause in typing. */
  saveNow() {
    if (!this.view || this.disk || this.view.state.doc.toString() === this.base.text) return;
    clearTimeout(this.timer);
    void this.save();
  }

  private async save() {
    if (!this.view || this.disk) return;
    if (this.inFlight) {
      this.edited(); // try again once the current save is done
      return;
    }
    const text = this.view.state.doc.toString();
    if (text === this.base.text) {
      this.ui.status("saved");
      return;
    }

    this.inFlight = true;
    this.ui.status("saving");
    let res: Response;
    try {
      res = await fetch(`/api/files/${this.file}`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-client": clientId },
        body: JSON.stringify({ text, base: this.base.hash }),
      });
    } catch {
      this.inFlight = false;
      this.ui.status("offline");
      this.timer = setTimeout(() => this.save(), RETRY_DELAY);
      return;
    }
    this.inFlight = false;

    if (res.status === 409) {
      this.conflict(await res.json());
    } else if (!res.ok) {
      console.error("Save failed", res.status, await res.text());
      this.ui.status("offline");
      this.timer = setTimeout(() => this.save(), RETRY_DELAY);
    } else {
      this.base = { text, hash: (await res.json()).hash };
      if (this.view.state.doc.toString() !== text) this.edited();
      else this.ui.status("saved");
    }
  }

  /** The file on disk changed (or the page just connected). */
  onDisk(snap: Snapshot & { by?: string }) {
    if (snap.by === clientId || snap.hash === this.base.hash) return;
    if (this.dirty) this.conflict(snap);
    else this.apply(snap);
  }

  useDisk() {
    if (this.disk) this.apply(this.disk);
  }

  keepMine() {
    if (!this.disk) return;
    this.base = this.disk; // save over the disk version
    this.disk = null;
    this.ui.conflict(false);
    void this.save();
  }

  private conflict(snap: Snapshot) {
    clearTimeout(this.timer);
    this.disk = snap;
    this.ui.conflict(true);
    this.ui.status("conflict");
  }

  // Replace only the part that differs, so the cursor and scroll stay put.
  private apply(snap: Snapshot) {
    const view = this.view!;
    const old = view.state.doc.toString();
    const next = snap.text;
    let a = 0;
    const max = Math.min(old.length, next.length);
    while (a < max && old.charCodeAt(a) === next.charCodeAt(a)) a++;
    let b = 0;
    while (b < max - a && old.charCodeAt(old.length - 1 - b) === next.charCodeAt(next.length - 1 - b)) b++;

    this.base = snap;
    this.disk = null;
    clearTimeout(this.timer);
    if (old !== next) {
      view.dispatch({
        changes: { from: a, to: old.length - b, insert: next.slice(a, next.length - b) },
        annotations: [fromDisk.of(true), Transaction.addToHistory.of(false)],
      });
    }
    this.ui.conflict(false);
    this.ui.status("saved");
  }
}
