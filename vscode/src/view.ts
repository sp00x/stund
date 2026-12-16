// The view's own page, which frames the hours page. No VS Code imports, so it
// can be tried in a browser.

const randomNonce = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The view's page: the hours page in a frame, or a note while the server is down. */
export function viewHtml({ url, origin }: { url: string; origin: string }, nonce = randomNonce()): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${esc(origin)}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
  #down { padding: 0.75rem 1.25rem; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  #down code { font-family: var(--vscode-editor-font-family); }
  button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; border-radius: 2px; padding: 4px 12px; cursor: pointer; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div id="down" hidden>
  <p>The hours server isn't running at <code>${esc(url)}</code>.</p>
  <p><button id="start">Start server</button></p>
</div>
<iframe id="page" hidden title="Hours" allow="focus-without-user-activation; clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const PAGE = ${JSON.stringify(url)};
  const ORIGIN = ${JSON.stringify(origin)};
  const page = document.getElementById("page");
  const down = document.getElementById("down");

  function show(src) {
    if (!page.src || src) page.src = src || PAGE;
    page.hidden = false;
    down.hidden = true;
  }

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source === page.contentWindow) {
      // The page can't open windows from this frame, and VS Code doesn't see
      // keys pressed in it: it hands both over.
      if (m && m.type === "hours:open") vscode.postMessage({ type: "open", url: m.url });
      if (m && m.type === "hours:key") {
        const ev = new KeyboardEvent("keydown", { ...m.init, bubbles: true, cancelable: true });
        Object.defineProperty(ev, "keyCode", { get: () => m.keyCode });
        document.dispatchEvent(ev);
      }
      return;
    }
    if (!m) return;
    if (m.type === "up") show();
    else if (m.type === "down" && !page.src) down.hidden = false;
    else if (m.type === "reload") show(PAGE + (PAGE.includes("?") ? "&" : "?") + "r=" + Date.now());
  });

  // Clicking the view focuses this frame: pass focus on to the page.
  window.addEventListener("focus", () => {
    if (page.hidden) return;
    page.focus();
    page.contentWindow?.postMessage({ type: "hours:focus" }, ORIGIN);
  });

  document.getElementById("start").addEventListener("click", () => vscode.postMessage({ type: "start" }));
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}
