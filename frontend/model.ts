// The hours editor's view of the file: parsed, with refs resolved against
// the config, plus what GitHub has said about them. Reparsed when the text
// or the config changes, and each minute for running entries.

import { StateEffect, StateField } from "@codemirror/state";
import type { Config } from "../shared/config.ts";
import { parse, type Parsed } from "../shared/parse.ts";
import { isKnownWord, resolveAll, type Resolution } from "../shared/refs.ts";
import type { GithubInfo } from "../shared/tickets.ts";

export interface GithubState {
  info: Map<string, GithubInfo>; // by refKey
  error: string | null; // why the last lookup failed
}

export interface Model {
  parsed: Parsed;
  config: Config;
  resolution: Resolution;
  github: GithubState;
}

export const setConfig = StateEffect.define<Config>();
export const setGithub = StateEffect.define<GithubState>();
export const tick = StateEffect.define<null>();

const NO_GITHUB: GithubState = { info: new Map(), error: null };

export function buildModel(text: string, config: Config, github: GithubState = NO_GITHUB): Model {
  const parsed = parse(text, { isKnown: isKnownWord(config) });
  return { parsed, config, resolution: resolveAll(parsed, config), github };
}

/** Set it up with model.init((state) => buildModel(state.doc.toString(), config)). */
export const model = StateField.define<Model>({
  create: () => {
    throw new Error("model needs an initial config: use model.init()");
  },
  update(m, tr) {
    let { config, github } = m;
    let reparse = tr.docChanged;
    let changed = false;
    for (const e of tr.effects) {
      if (e.is(setConfig)) [config, reparse] = [e.value, true];
      if (e.is(tick)) reparse = true;
      if (e.is(setGithub)) [github, changed] = [e.value, true];
    }
    if (reparse) return buildModel(tr.state.doc.toString(), config, github);
    return changed ? { ...m, github } : m;
  },
});
