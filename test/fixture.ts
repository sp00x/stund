import { DEFAULT_CONFIG_TEXT } from "../shared/config.ts";

/** The default config with the repo prefixes the tests use. */
export const TEST_CONFIG_TEXT = withPrefixes(DEFAULT_CONFIG_TEXT, {
  "#": "7Mountains/7m-tickets",
  be: "7Mountains/7m-backend",
  fe: "7Mountains/7m-frontend",
});

function withPrefixes(text: string, prefixes: Record<string, string>): string {
  const head = "[prefixes]\n";
  if (!text.includes(head)) throw new Error("The default config has no [prefixes] table");
  const lines = Object.entries(prefixes).map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}\n`);
  return text.replace(head, head + lines.join(""));
}
