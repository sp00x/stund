// Shows the stund page in a side bar view. The page itself comes from the
// stund server, as in a browser; this only frames it, and starts the server
// on request.

import * as vscode from "vscode";
import { viewHtml } from "./view.ts";

declare const STUND_FOLDER: string; // the repo this was built from, set by build.ts

const TERMINAL = "Stund server";
const RECHECK = 2000;

function settings() {
  const config = vscode.workspace.getConfiguration("stund");
  const url = new URL(config.get<string>("url") || "http://localhost:4317");
  return { url: url.href, origin: url.origin, folder: config.get<string>("folder") || STUND_FOLDER };
}

async function serverIsUp(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

function startServer() {
  const running = vscode.window.terminals.find((t) => t.name === TERMINAL && t.exitStatus === undefined);
  if (running) return running.show(true);
  const terminal = vscode.window.createTerminal({ name: TERMINAL, cwd: settings().folder });
  terminal.sendText("npm start");
  terminal.show(true);
}

class StundView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage((m) => {
      if (m?.type === "ready") void this.check();
      else if (m?.type === "start") startServer();
      else if (m?.type === "open" && typeof m.url === "string" && /^https?:\/\//.test(m.url)) {
        void vscode.env.openExternal(vscode.Uri.parse(m.url));
      }
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.check();
    });
    view.onDidDispose(() => {
      clearTimeout(this.timer);
      this.view = undefined;
    });
    this.render();
  }

  /** Builds the view anew, e.g. after the settings change. */
  render() {
    if (!this.view) return;
    clearTimeout(this.timer);
    this.view.webview.html = viewHtml(settings());
  }

  reload() {
    void this.view?.webview.postMessage({ type: "reload" });
  }

  // Shows the page once the server answers; until then, a note and a button to start it.
  private async check() {
    clearTimeout(this.timer);
    const view = this.view;
    if (!view) return;
    const up = await serverIsUp(settings().url);
    if (view !== this.view) return;
    void view.webview.postMessage({ type: up ? "up" : "down" });
    if (!up && view.visible) this.timer = setTimeout(() => this.check(), RECHECK);
  }
}

export function activate(context: vscode.ExtensionContext) {
  const view = new StundView();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("stund.page", view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("stund.reload", () => view.reload()),
    vscode.commands.registerCommand("stund.openInBrowser", () => vscode.env.openExternal(vscode.Uri.parse(settings().url))),
    vscode.commands.registerCommand("stund.startServer", startServer),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("stund")) view.render();
    }),
  );
}

export function deactivate() {}
