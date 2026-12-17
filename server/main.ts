// Local server for the hours page. Serves the page, reads and writes the
// hours file and the config, and tells open pages when either changes on disk.
//
//   npm start                build the page and serve it
//   npm run dev              same, and rebuild the page when its code changes
//
//   PORT=4317                port (localhost only)
//   HOURS_FILE=hours.txt     the hours file
//   CONFIG_FILE=config.toml  the config
//   CACHE_FILE=cache.json    what GitHub said about issues and PRs
//   REPORTED_FILE=reported.json  the /time comments posted
//   ACTIVITY_FILE=activity.json  what you did on GitHub, from your activity feed
//   REPORT_DRY_RUN=1         only pretend to post; keeps track in reported.dry-run.json

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, writeFile, rename, mkdir, copyFile, readdir, rm, realpath } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import * as esbuild from "esbuild";
import { localDate } from "../shared/parse.ts";
import { DEFAULT_CONFIG_TEXT } from "../shared/config.ts";
import { ActivityLog, ghFeed } from "./activity.ts";
import { Github, ghGraphql } from "./github.ts";
import { Reporter, dryRunComments, ghComments } from "./reporter.ts";

const ROOT = path.resolve(import.meta.dirname, ".."); // the repo: data files live here by default
const PORT = Number(process.env.PORT ?? 4317);
const DEV = process.argv.includes("--dev");
const KEEP_BACKUPS = 30;
const GITHUB_MAX_AGE = 60 * 60 * 1000; // refetch issues and PRs after an hour

const github = new Github(path.resolve(process.env.CACHE_FILE ?? path.join(ROOT, "cache.json")));
await github.load();

const DRY_RUN = !!process.env.REPORT_DRY_RUN && process.env.REPORT_DRY_RUN !== "0";
const reportedFile = path
  .resolve(process.env.REPORTED_FILE ?? path.join(ROOT, "reported.json"))
  .replace(/(\.json)?$/, DRY_RUN ? ".dry-run.json" : "$1"); // a dry run never touches the real record
const reporter = new Reporter(reportedFile, github, DRY_RUN ? dryRunComments() : ghComments);
await reporter.load();

const activity = new ActivityLog(path.resolve(process.env.ACTIVITY_FILE ?? path.join(ROOT, "activity.json")), {
  feed: ghFeed(),
  graphql: ghGraphql,
  github,
  infoMaxAge: GITHUB_MAX_AGE,
});
await activity.load();
// Save the feed now and then, so days are kept before they drop out of it.
void activity.keepUp();
setInterval(() => void activity.keepUp(), 6 * 60 * 60_000).unref();

// ---- the files ----

interface Snapshot {
  text: string;
  hash: string;
}

interface FileState {
  path: string;
  lastHash: string; // what we last wrote or broadcast
  backedUpOn: string;
}

type FileName = "hours" | "config";

async function openFile(envPath: string | undefined, fallback: string, initial: () => string): Promise<FileState> {
  let p = path.resolve(envPath ?? path.join(ROOT, fallback));
  if (!existsSync(p)) await writeFile(p, initial(), "utf8");
  p = await realpath(p); // write through symlinks, not over them
  return { path: p, lastHash: hash(await readFile(p, "utf8")), backedUpOn: "" };
}

const hash = (text: string) => createHash("sha1").update(text).digest("hex");

const FILES: Record<FileName, FileState> = {
  hours: await openFile(process.env.HOURS_FILE, "hours.txt", () => `${localDate()}\n\n`),
  config: await openFile(process.env.CONFIG_FILE, "config.toml", () => DEFAULT_CONFIG_TEXT),
};

const isFileName = (name: string): name is FileName => Object.hasOwn(FILES, name);

async function read(file: FileState): Promise<Snapshot> {
  const text = await readFile(file.path, "utf8");
  return { text, hash: hash(text) };
}

// Before the first write each day, keep a copy of the file as it was:
// backups/hours-2026-12-16.txt next to the file.
async function backup(file: FileState) {
  const today = localDate();
  if (file.backedUpOn === today) return;
  const dir = path.join(path.dirname(file.path), "backups");
  const { name, ext } = path.parse(file.path);
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${name}-${today}${ext}`);
  if (!existsSync(dest)) await copyFile(file.path, dest);
  const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{4}-\\d{2}-\\d{2}${ext.replace(".", "\\.")}$`);
  const old = (await readdir(dir)).filter((f) => re.test(f)).sort();
  for (const f of old.slice(0, -KEEP_BACKUPS)) await rm(path.join(dir, f));
  file.backedUpOn = today;
}

async function write(file: FileState, text: string) {
  await backup(file);
  file.lastHash = hash(text);
  const tmp = `${file.path}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file.path);
}

// One write at a time, so a save can't slip between another save's check and write.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

// ---- open pages ----

const pages = new Set<ServerResponse>();

function broadcast(data: Snapshot & { file: FileName; by?: string }) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of pages) res.write(msg);
}

setInterval(() => {
  for (const res of pages) res.write(": ping\n\n");
}, 25_000).unref();

// Changes made outside the page, e.g. in another editor. Watch the folders,
// not the files: saving by renaming over a file would end a file watch.
const timers = new Map<FileName, NodeJS.Timeout>();
for (const dir of new Set(Object.values(FILES).map((f) => path.dirname(f.path)))) {
  watch(dir, (_event, changed) => {
    for (const [name, file] of Object.entries(FILES) as [FileName, FileState][]) {
      if (path.dirname(file.path) !== dir || changed !== path.basename(file.path)) continue;
      clearTimeout(timers.get(name));
      timers.set(
        name,
        setTimeout(async () => {
          try {
            const disk = await read(file);
            if (disk.hash === file.lastHash) return;
            file.lastHash = disk.hash;
            broadcast({ file: name, ...disk });
          } catch {
            // The file is being replaced; the next event will catch it.
          }
        }, 150),
      );
    }
  });
}

// ---- the page's code ----

const build: esbuild.BuildOptions = {
  entryPoints: [path.join(ROOT, "frontend/main.ts")],
  outfile: path.join(ROOT, "dist/app.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  sourcemap: true,
  logLevel: "warning",
};
if (DEV) await (await esbuild.context(build)).watch();
else await esbuild.build(build);

const STATIC: Record<string, [file: string, type: string]> = {
  "/": ["frontend/index.html", "text/html; charset=utf-8"],
  "/style.css": ["frontend/style.css", "text/css; charset=utf-8"],
  "/app.js": ["dist/app.js", "text/javascript; charset=utf-8"],
  "/app.js.map": ["dist/app.js.map", "application/json"],
};

// ---- http ----

// Only this page may talk to the server: the Host check stops DNS rebinding,
// and writes need a same-origin JSON request, which other sites can't send.
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ORIGINS = new Set([...HOSTS].map((h) => `http://${h}`));

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

const json = (res: ServerResponse, status: number, data: unknown) =>
  send(res, status, JSON.stringify(data), "application/json");

async function readBody(req: IncomingMessage, limit = 10 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// A same-origin JSON request: browsers won't let other sites send one.
function fromPage(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  return (!origin || ORIGINS.has(origin)) && !!req.headers["content-type"]?.startsWith("application/json");
}

async function put(name: FileName, req: IncomingMessage, res: ServerResponse) {
  if (!fromPage(req)) return send(res, 403, "Forbidden");
  const body = JSON.parse(await readBody(req));
  if (typeof body.text !== "string" || typeof body.base !== "string") return send(res, 400, "Expected text and base");

  const file = FILES[name];
  await serial(async () => {
    const disk = await read(file);
    // The page's edits are based on an older file: let the page decide.
    if (disk.hash !== body.base) return json(res, 409, disk);
    await write(file, body.text);
    const by = req.headers["x-client"];
    broadcast({ file: name, text: body.text, hash: file.lastHash, by: typeof by === "string" ? by : undefined });
    json(res, 200, { hash: file.lastHash });
  });
}

// Looks up {refs: [{repo, number}], old?: [...], refresh?} on GitHub. `refs`
// come from the cache while it's under an hour old; `old` ones whenever cached.
async function githubLookup(req: IncomingMessage, res: ServerResponse) {
  if (!fromPage(req)) return send(res, 403, "Forbidden");
  const body = JSON.parse(await readBody(req));
  const refs = Array.isArray(body.refs) ? body.refs : null;
  const old = body.old === undefined ? [] : Array.isArray(body.old) ? body.old : null;
  const valid = (r: any) =>
    typeof r?.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(r.repo) && Number.isInteger(r.number) && r.number > 0;
  if (!refs || !old || refs.length + old.length > 5000 || ![...refs, ...old].every(valid)) {
    return send(res, 400, "Expected refs: [{repo, number}]");
  }
  const clean = (list: any[]) => list.map((r) => ({ repo: r.repo as string, number: r.number as number }));
  try {
    const info = [
      ...(await github.lookup(clean(old), Infinity)),
      ...(await github.lookup(clean(refs), body.refresh ? 0 : GITHUB_MAX_AGE)),
    ];
    json(res, 200, { info });
  } catch (err) {
    json(res, 502, { error: (err as Error).message });
  }
}

// {hours, config}: the texts as the page has them, so unsaved edits count too.
async function reportPlan(req: IncomingMessage, res: ServerResponse) {
  if (!fromPage(req)) return send(res, 403, "Forbidden");
  const body = JSON.parse(await readBody(req));
  if (typeof body.hours !== "string" || typeof body.config !== "string") return send(res, 400, "Expected hours and config");
  try {
    json(res, 200, { ...(await reporter.plan(body.hours, body.config)), dryRun: DRY_RUN });
  } catch (err) {
    json(res, 502, { error: (err as Error).message });
  }
}

// {hours, config, items: [{id, action, hours}]}: the items the person confirmed.
async function reportApply(req: IncomingMessage, res: ServerResponse) {
  if (!fromPage(req)) return send(res, 403, "Forbidden");
  const body = JSON.parse(await readBody(req));
  const valid = (i: any) =>
    typeof i?.id === "string" && ["post", "update", "delete"].includes(i.action) && typeof i.hours === "string";
  if (typeof body.hours !== "string" || typeof body.config !== "string" || !Array.isArray(body.items) || !body.items.every(valid)) {
    return send(res, 400, "Expected hours, config and items");
  }
  const items = body.items.map((i: any) => ({ id: i.id, action: i.action, hours: i.hours }));
  try {
    json(res, 200, await reporter.apply(body.hours, body.config, items));
  } catch (err) {
    json(res, 502, { error: (err as Error).message });
  }
}

// {date: "YYYY-MM-DD", refresh?}: what you did on GitHub that day.
async function activityDay(req: IncomingMessage, res: ServerResponse) {
  if (!fromPage(req)) return send(res, 403, "Forbidden");
  const body = JSON.parse(await readBody(req));
  if (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return send(res, 400, "Expected date: YYYY-MM-DD");
  json(res, 200, await activity.day(body.date, !!body.refresh));
}

async function events(req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  for (const [name, file] of Object.entries(FILES) as [FileName, FileState][]) {
    res.write(`data: ${JSON.stringify({ file: name, ...(await read(file)) })}\n\n`);
  }
  pages.add(res);
  req.on("close", () => pages.delete(res));
}

const server = createServer(async (req, res) => {
  try {
    if (!HOSTS.has(req.headers.host ?? "")) return send(res, 403, "Forbidden");
    const { pathname } = new URL(req.url ?? "/", "http://localhost");

    const fileApi = /^\/api\/files\/(\w+)$/.exec(pathname);
    if (fileApi && isFileName(fileApi[1])) {
      const name = fileApi[1];
      if (req.method === "GET") return json(res, 200, { ...(await read(FILES[name])), path: FILES[name].path });
      if (req.method === "PUT") return await put(name, req, res);
    }
    if (pathname === "/api/events" && req.method === "GET") return await events(req, res);
    if (pathname === "/api/github" && req.method === "POST") return await githubLookup(req, res);
    if (pathname === "/api/report/plan" && req.method === "POST") return await reportPlan(req, res);
    if (pathname === "/api/report/apply" && req.method === "POST") return await reportApply(req, res);
    if (pathname === "/api/activity" && req.method === "POST") return await activityDay(req, res);

    const file = STATIC[pathname];
    if (file && req.method === "GET") return send(res, 200, await readFile(path.join(ROOT, file[0])), file[1]);

    send(res, 404, "Not found");
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, String(err));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Page:   http://localhost:${PORT}`);
  console.log(`Hours:  ${FILES.hours.path}`);
  console.log(`Config: ${FILES.config.path}`);
  if (DRY_RUN) console.log(`Dry run: reports are only pretend, kept in ${reportedFile}`);
});
