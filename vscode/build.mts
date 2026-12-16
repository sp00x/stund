// Builds the extension and packages it as hours.vsix:
//
//   npm run vscode
//   code --install-extension vscode/hours.vsix

import { execFileSync } from "node:child_process";
import path from "node:path";
import * as esbuild from "esbuild";

const here = import.meta.dirname;
const repo = path.resolve(here, "..");

await esbuild.build({
  entryPoints: [path.join(here, "src/extension.ts")],
  outfile: path.join(here, "dist/extension.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  define: { HOURS_FOLDER: JSON.stringify(repo) }, // where Start Server runs npm start
  logLevel: "warning",
});

execFileSync(
  path.join(repo, "node_modules/.bin/vsce"),
  ["package", "--no-dependencies", "--skip-license", "--allow-missing-repository", "--out", "hours.vsix"],
  { cwd: here, stdio: "inherit" },
);
