/** A tool module whose tool moves to the background, for tests of module tools' background calls. */

/**
 * The text of a tool module exporting `build`: it declares `background: {wait: 0, onYield}`, its
 * hook giving the text `building`, polls every 20 ms until a file exists at the absolute path
 * `flag`, and returns `built`. A stop rejects it with the stop's reason, and after 20 s it throws
 * `never told to end`, so nothing outlives a test. `resumable` sets its `resumable`, `label` its
 * label, `onYield` its hook's source, and `checked` gives it an output validator that adds ` and
 * checked` to its result. Tests write it into their temp folder and grant it with `uses:`.
 */
export function backgroundModule(
  flag: string,
  { resumable = false, label = null as string | null, onYield = '() => ({ text: "building" })', checked = false } = {},
): string {
  const output = 'output: { "~standard": { version: 1, vendor: "t", validate: (value) => ({ value: value + " and checked" }) } }, outputJsonSchema: { type: "string" },';
  return `import { existsSync } from "node:fs";
export const build = {
  name: "build",
  description: "Build.",
  parameters: { type: "object", properties: {} },
  resumable: ${resumable},
  ${checked ? output : ""}
  background: { wait: 0, label: ${JSON.stringify(label)}, onYield: ${onYield} },
  execute: (_args, ctx) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (existsSync(${JSON.stringify(flag)})) resolve("built");
        else if (Date.now() - started > 20_000) reject(new Error("never told to end"));
        else return;
        clearInterval(poll);
      }, 20);
      ctx.signal.addEventListener("abort", () => {
        clearInterval(poll);
        reject(ctx.signal.reason);
      });
    }),
};
`;
}
