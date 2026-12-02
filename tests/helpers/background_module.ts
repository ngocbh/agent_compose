/** A tool module whose tool moves to the background, for tests of module tools' background calls. */

/**
 * The text of a tool module exporting `build`: it declares `background: {wait: 0, onYield}`, its
 * hook giving the text `building`, polls every 20 ms until a file exists at the absolute path
 * `flag`, and returns `built`. A stop rejects it with the stop's reason, and after 20 s it throws
 * `never told to end`, so nothing outlives a test. Tests write it into their temp folder and grant
 * it with `uses:`.
 */
export function backgroundModule(flag: string): string {
  return `import { existsSync } from "node:fs";
export const build = {
  name: "build",
  description: "Build.",
  parameters: { type: "object", properties: {} },
  background: { wait: 0, onYield: () => ({ text: "building" }) },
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
