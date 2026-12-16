// The hours editor's view of the file: parsed, with refs resolved against
// the config. Recomputed when the text or the config changes, and each minute.

import { StateEffect, StateField } from "@codemirror/state";
import type { Config } from "../config.ts";
import { parse, type Parsed } from "../parse.ts";
import { isKnownWord, resolveAll, type Resolution } from "../refs.ts";

export interface Model {
  parsed: Parsed;
  config: Config;
  resolution: Resolution;
}

export const setConfig = StateEffect.define<Config>();
export const tick = StateEffect.define<null>();

export function buildModel(text: string, config: Config): Model {
  const parsed = parse(text, { isKnown: isKnownWord(config) });
  return { parsed, config, resolution: resolveAll(parsed, config) };
}

/** Set it up with model.init((state) => buildModel(state.doc.toString(), config)). */
export const model = StateField.define<Model>({
  create: () => {
    throw new Error("model needs an initial config: use model.init()");
  },
  update(m, tr) {
    let config = m.config;
    let changed = tr.docChanged;
    for (const e of tr.effects) {
      if (e.is(setConfig)) config = e.value;
      if (e.is(setConfig) || e.is(tick)) changed = true;
    }
    return changed ? buildModel(tr.state.doc.toString(), config) : m;
  },
});
