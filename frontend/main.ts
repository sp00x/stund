import { EditorState } from "@codemirror/state";
import { EditorView, keymap, type ViewUpdate } from "@codemirror/view";
import { emptyConfig, readConfig, type Config } from "../shared/config.ts";
import { activityPanel } from "./activity.ts";
import { addListItem, addTableLine, tomlKey, type TextEdit } from "./configEdit.ts";
import { configEditor } from "./configEditor.ts";
import { hours, type HoursActions } from "./hours.ts";
import { setConfig } from "./model.ts";
import { reportDialog } from "./report.ts";
import { Sync, fromDisk, type FileName, type Snapshot, type Status, type SyncUi } from "./sync.ts";
import { basics } from "./theme.ts";

const $ = (id: string) => document.getElementById(id)!;
const FILES: FileName[] = ["hours", "config"];

type Loaded = Snapshot & { path: string };
const load = async (file: FileName): Promise<Loaded> => (await fetch(`/api/files/${file}`)).json();
const [hoursFile, configFile] = await Promise.all([load("hours"), load("config")]);
const names: Record<FileName, string> = {
  hours: hoursFile.path.split("/").pop()!,
  config: configFile.path.split("/").pop()!,
};

// ---- status and conflicts ----

const STATUS_TEXT: Record<Status, string> = {
  saved: "Saved",
  editing: "Editing…",
  saving: "Saving…",
  offline: "Can't reach the server, retrying…",
  conflict: "Changed on disk",
};
const RANK: Status[] = ["saved", "editing", "saving", "offline", "conflict"];
const statuses: Record<FileName, Status> = { hours: "saved", config: "saved" };
let disconnected = false;
let conflicted: Sync | null = null;

function showStatus() {
  let status = RANK[Math.max(...FILES.map((f) => RANK.indexOf(statuses[f])))];
  if (disconnected && status === "saved") status = "offline";
  $("status").querySelector(".label")!.textContent = STATUS_TEXT[status];
  $("status").title = STATUS_TEXT[status];
  $("status").className = status;
}

function ui(file: FileName): SyncUi {
  return {
    status(status) {
      statuses[file] = status;
      showStatus();
    },
    conflict(show) {
      if (show) conflicted = syncs[file];
      else if (conflicted === syncs[file]) conflicted = null;
      $("conflict").hidden = !conflicted;
      if (conflicted) $("conflict-text").textContent = `${names[conflicted.file]} changed on disk while you were editing.`;
    },
  };
}

const syncs: Record<FileName, Sync> = {
  hours: new Sync("hours", hoursFile, ui("hours")),
  config: new Sync("config", configFile, ui("config")),
};

// ---- quick fixes that edit config.toml ----

const actions: HoursActions = {
  addAlias(name) {
    const line = `${tomlKey(name)} = ""`;
    editConfig(addTableLine(configText(), "aliases", line, line.length - 1), true);
  },
  addWork(word) {
    editConfig(addListItem(configText(), "work", "words", word.toLowerCase()), false);
  },
  addNonwork(word) {
    editConfig(addListItem(configText(), "nonwork", "words", word.toLowerCase()), false);
  },
  addPrefix(prefix) {
    const owner = (config.prefixes.get("") ?? [...config.prefixes.values()][0] ?? "").split("/")[0];
    const line = `${prefix ? tomlKey(prefix) : '"#"'} = "${owner ? `${owner}/` : ""}"`;
    editConfig(addTableLine(configText(), "prefixes", line, line.length - 1), true);
  },
};

const configText = () => views.config.state.doc.toString();

// Apply an edit to config.toml. With `focus`, switch to it with the cursor in place to type.
function editConfig(edit: TextEdit, focus: boolean) {
  views.config.dispatch({
    changes: { from: edit.from, insert: edit.insert },
    selection: focus ? { anchor: edit.cursor } : undefined,
  });
  if (focus) show("config");
}

// ---- editors ----

let config: Config = readConfig(configFile.text).config ?? emptyConfig();

const switchKey = keymap.of([
  {
    key: "Mod-e",
    run: () => {
      show(active === "hours" ? "config" : "hours");
      return true;
    },
  },
]);

const saveOnEdit = (file: FileName) =>
  EditorView.updateListener.of((u) => {
    if (u.transactions.some((tr) => tr.docChanged && !tr.annotation(fromDisk))) syncs[file].edited();
  });

// The activity panel follows the hours editor once both exist.
let onHoursUpdate = (_u: ViewUpdate) => {};

const views: Record<FileName, EditorView> = {
  hours: new EditorView({
    parent: $("hours-editor"),
    state: EditorState.create({
      doc: hoursFile.text,
      extensions: [
        basics(),
        switchKey,
        hours(config, actions),
        saveOnEdit("hours"),
        EditorView.updateListener.of((u) => onHoursUpdate(u)),
      ],
    }),
  }),
  config: new EditorView({
    parent: $("config-editor"),
    state: EditorState.create({
      doc: configFile.text,
      extensions: [
        basics(),
        switchKey,
        configEditor,
        saveOnEdit("config"),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) applyConfig(u.state.doc.toString());
        }),
      ],
    }),
  }),
};
for (const f of FILES) syncs[f].attach(views[f]);

// Changes to the config apply to the hours editor as you type. While the TOML
// can't be read, the last good config stays.
function applyConfig(text: string) {
  const { config: next, problems } = readConfig(text);
  $("tab-config").classList.toggle("problem", problems.some((p) => p.severity === "error"));
  if (!next) return;
  config = next;
  views.hours.dispatch({ effects: setConfig.of(config) });
}
applyConfig(configFile.text);

// ---- tabs ----

let active: FileName = "hours";

function show(file: FileName) {
  active = file;
  for (const f of FILES) {
    $(`${f}-editor`).hidden = f !== file;
    $(`tab-${f}`).setAttribute("aria-pressed", String(f === file));
  }
  const view = views[file];
  view.focus();
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: "center" }) });
}

for (const f of FILES) {
  $(`tab-${f}`).querySelector(".label")!.textContent = names[f];
  $(`tab-${f}`).title = names[f];
  $(`tab-${f}`).addEventListener("click", () => show(f));
}
document.querySelector(".hint")!.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘E switches" : "Ctrl+E switches";

// ---- reporting ----

const report = reportDialog(views.hours, configText);
$("report-button").addEventListener("click", () => report.open());

// ---- GitHub activity ----

const activity = activityPanel(views.hours);
onHoursUpdate = activity.update;
$("activity-button").addEventListener("click", () => {
  activity.toggle();
  views[active].focus();
});

// ⌘S and Ctrl+S save now, instead of saving the page as HTML.
addEventListener(
  "keydown",
  (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "s") return;
    e.preventDefault();
    for (const f of FILES) syncs[f].saveNow();
  },
  { capture: true },
);

// ---- inside VS Code ----

// The VS Code view shows this page in a frame. There, links can't open new
// windows, and VS Code doesn't see keys pressed here: hand both to the view.
if (window.parent !== window) {
  document.addEventListener(
    "click",
    (e) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target !== "_blank") return;
      e.preventDefault();
      parent.postMessage({ type: "hours:open", url: a.href }, "*");
    },
    { capture: true },
  );
  // Shortcuts the page doesn't use, like ⌘P or ⌘B. Not copy, paste, cut, select all or undo.
  addEventListener("keydown", (e) => {
    if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || /^([acvxyz]|Meta|Control|Shift|Alt)$/i.test(e.key)) return;
    const { key, code, shiftKey, altKey, ctrlKey, metaKey, repeat } = e;
    parent.postMessage({ type: "hours:key", init: { key, code, shiftKey, altKey, ctrlKey, metaKey, repeat }, keyCode: e.keyCode }, "*");
  });
  addEventListener("message", (e) => {
    if (e.source === parent && e.data?.type === "hours:focus" && !document.querySelector("dialog[open]")) views[active].focus();
  });
}

$("use-disk").addEventListener("click", () => conflicted?.useDisk());
$("keep-mine").addEventListener("click", () => conflicted?.keepMine());

// Today's entries are at the bottom.
const end = views.hours.state.doc.length;
views.hours.dispatch({ selection: { anchor: end }, effects: EditorView.scrollIntoView(end, { y: "end" }) });
views.hours.focus();

// ---- changes on disk ----

const events = new EventSource("/api/events");
events.onmessage = (e) => {
  const data = JSON.parse(e.data);
  syncs[data.file as FileName]?.onDisk(data);
};
events.onerror = () => {
  disconnected = true;
  showStatus();
};
events.onopen = () => {
  disconnected = false;
  showStatus();
};

addEventListener("beforeunload", (e) => {
  if (FILES.some((f) => syncs[f].dirty)) e.preventDefault();
});
