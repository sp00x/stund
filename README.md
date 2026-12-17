# Hours

A text file of hours, with a local web page to edit it and its config. The page saves as you type.

```
npm install
npm start          # http://localhost:4317
npm run dev        # same, and rebuilds the page when its code changes (reload the tab)
npm test           # tests
npm run check      # type check
npm run vscode     # build the VS Code extension: vscode/hours.vsix
npm run vscode:install  # build it and install it in VS Code
```

`HOURS_FILE=/path/to/hours.txt`, `CONFIG_FILE=/path/to/config.toml` and `PORT=4317` override the defaults. Missing files are created: the hours file with today's date, the config with defaults. Before the first save each day, the previous version of each file is copied to `backups/` (e.g. `backups/hours-2026-12-16.txt`), keeping the last 30.

⌘E (Ctrl+E) switches between the two files. ⌘S (Ctrl+S) saves at once instead of saving the page as HTML; there's no need to press it.

## Format

```
2026-12-16

0800-0945 #1234: implemented upload retry ✓
0945-1000 slack
60 be#4043 fe#512: review and fixes
1100-1130 lunch
```

- A `YYYY-MM-DD` line starts a day.
- An entry starts with a time range (`0800-0945`, `800-945` or `08:00-09:45`) or a number of minutes (`60`).
- Then projects, then a comment. The first word is always a project. Each following word is a project too if it looks like a ref (`#123`, `be#123`, a GitHub URL) or is a known alias, work word or non-work word. The comment is everything from the first word that isn't, or after a colon: `m3 ticket follow-up` is project `m3` and comment "ticket follow-up".
- A trailing `✓` marks an entry as reported. The reporting step adds it.
- A range without an end, like `1230-`, is running if the date is today: it counts until now and isn't final. On other days it's an error.
- Lines starting with `#` are notes, shown grey and ignored.

The page shows a duration on each entry. Each date line shows the day's work and other (non-work) time and its time span. When a line has several projects, its time is split evenly between them. A thin green bar at the left of an entry means some of its time goes to a ticket with a report label, so a report includes it. Once the line has its `✓`, the bar fades. The page flags lines it can't read, overlapping ranges, gaps between ranges and unknown projects.

Autocomplete offers aliases, refs used before, work and non-work words, and repo prefixes, for the project words only. At the start of a line, or after the dash, it offers the current time. Quick fixes on the squiggles:
- An unknown project can be added as an alias, a work word or a non-work word.
- An unknown prefix can be added to the config.
- A running entry can be ended now.

Hovering over a ref or alias shows what it points at, with links that open the issue or PR on GitHub in a new tab. For an issue it shows the title, state, labels and whether its time is reported. For a PR it shows the same for each ticket the PR closes. Refs GitHub doesn't know get a squiggle, and so do PRs that close no ticket.

GitHub is asked through the `gh` CLI, so `gh auth login` must have been run. Answers are kept in `cache.json` (or `CACHE_FILE`). Refs used in the last month are asked again once their answer is an hour old; older ones are looked up once and then answered from the cache. A PR's tickets are the issues GitHub lists as closed by it, plus any "Closes …", "Fixes …" or "Resolves …" refs in its description. The description matters for PRs into branches other than the default one, where GitHub doesn't list them.

## Reporting

**Report…** at the top right shows which `/time <hours> <yyyy-mm-dd>` comments a report would post, update or delete, with the lines each one comes from. Untick any you don't want, then send. Lines whose time is now all on GitHub get a `✓`.

- Comments go on tickets with a report label, never on PRs. A PR's time goes to the tickets it closes.
- There's one comment per ticket per day: the day's time on that ticket, rounded to `round_minutes` and written with `decimals` decimals. A line's time is split evenly across its refs, and a PR's share evenly across the tickets it closes that are reported: those with a report label, and those with a comment for that day already.
- Running entries aren't reported until they have an end.
- Change a day after reporting it, and the next report updates that day's comment. Remove a ticket's time from a day and it deletes the comment. Either way the preview shows when the comment was posted.
- Comments it posted are kept in `reported.json` (or `REPORTED_FILE`). Keep that file: without it, the tool can't update or delete those comments, and would post them again for lines without a `✓`.
- A ticket keeps getting updates for days it was posted on, even if it loses its label later.
- Lines marked `✓` that it never posted, e.g. ones you marked by hand, are left alone.
- If GitHub doesn't answer for a ref, that ref's day is left out until it does. If a day is no longer in the file, its comments are left alone.

`REPORT_DRY_RUN=1 npm start` pretends: it logs what it would post in the terminal and keeps track in `reported.dry-run.json`, so the real record is untouched.

## In VS Code

The extension in `vscode/` shows the page in a side bar view, with an Hours icon in the activity bar. To install it, or update it after changing it:

```
npm run vscode:install
```

Then reload the VS Code window (⌘⇧P, **Developer: Reload Window**).

The script needs the `code` command. If it's missing, run **Shell Command: Install 'code' command in PATH** from VS Code's command palette. Without it, run `npm run vscode`, then in VS Code run **Extensions: Install from VSIX…** and pick `vscode/hours.vsix`.

- The view shows the page from the server, as a browser does, so the server must be running. When it isn't, the view offers to start it in a terminal. To start it, the view runs `npm start` in this folder, or in the `hours.folder` setting. `hours.url` says where the server is.
- Changes to the page need only a server restart, not a new extension.
- Links open in your browser. VS Code shortcuts the page doesn't use itself, like ⌘P and ⌘B, still reach VS Code.
- For more room, drag the view to the secondary side bar or the bottom panel. Below 560px wide, the page hides line numbers and puts each day's totals on a row of their own.

## Config

`config.toml`, edited in the page or anywhere else:

- **`[prefixes]`**: which repo `be#123` means. `"#"` is the repo for a bare `#123`. Empty in a new config: add your repos, or use the quick fix on a ref's squiggle.
- **`[aliases]`**: short names for one ref or a list of refs.
- **`[work]` `words`**: work that isn't a ticket or PR, like meetings. Counted as work, never reported.
- **`[nonwork]` `words`**: projects that count as other time and are never reported.
- **`[report]`**: the labels that make a ticket reportable, the rounding in minutes, and the decimals in `/time`. In labels, `*` matches anything, so `"wp:*"` is every label starting with `wp:`.

A ref is `#123`, `be#123`, `owner/repo#123` or a GitHub issue or PR URL. Aliases and words are case-insensitive. If the TOML can't be read, the page keeps using the last good config and marks the tab.

## Layout

- `shared/`: the parser, config, refs and report planning. Used by both the server and the page.
- `server/`: the local server (`main.ts`), GitHub lookups and posting comments.
- `frontend/`: the page: editors, sync, the report dialog, HTML and CSS.
- `vscode/`: the VS Code extension. It has its own `package.json` because VS Code requires one.
- `test/`: tests for `shared/` and `server/`.

## Plan

1. **Editor** (done): autosave, reloads when the file changes on disk, durations, day totals, gaps and overlaps.
2. **Config** (done): `config.toml` with repo prefixes, aliases, non-work words and report labels. Autocomplete, squiggles for unknown names and quick fixes. Also notes and running entries.
3. **GitHub lookups** (done) through `gh`, cached in `cache.json`. Hover shows titles, labels and whether the time is reported.
4. **Reporting** (done): `/time` comments with a preview, updates and deletes of earlier comments, `✓` marks, and a dry run.
