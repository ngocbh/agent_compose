/** The design's example flow template, its fillings, and a writer of such trees, shared by the tests of flow templates. */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The design's §1 flow template, without its memory input, so a load needs no store. */
export const TRIAGE =
  'id: triage\nname: Triage\nversion: "1"\ninput:\n  issue: !str\nnodes:\n  triage:\n    kind: agent\n' +
  "    llm_config: {{llm}}\n    input:\n      issue: ${input.issue}\n    tools: {{tools}}\n" +
  '    prompt: "Triage ${issue} for {{company}}."\n    output: !str\noutput: ${triage.output}\n';

/** The company's filling (§3): it fills llm and company and leaves tools open, so it is a flow template too. */
export const ACME =
  'id: acme_triage\nname: Acme triage\nversion: "1"\ntemplate: ../../shared/sops/triage@1\nfill:\n' +
  "  llm: {provider: openai, model: gpt-5}\n  company: Acme\n";

/** The person's filling (§3): it fills the last hole, so it runs. */
export const KAI = "id: kai_triage\ntemplate: ../../../sops/triage@1\nfill:\n  tools: []\n";

/** The three files of the example, by path from one folder. */
export const EXAMPLE: Readonly<Record<string, string>> = {
  "shared/sops/triage.yaml": TRIAGE,
  "acme/sops/triage.yaml": ACME,
  "acme/people/kai/sops/triage.yaml": KAI,
};

/** A flow template at `t/base.yaml` whose `uses:` ref `./helper` resolves beside it, and a hole feeds the call. */
export const BASE =
  'id: base\nname: base\nuses:\n  h: ./helper\nnodes:\n  a: {kind: call, call: h, input: {x: "{{x}}"}}\noutput: ${a.output}\n';

/** The flow `./helper` names: it returns `word` and its input. */
export const HELPER = (word: string) =>
  `id: helper\nname: helper\ninput:\n  x: !str\nnodes:\n  v: !str "${word} \${input.x}"\noutput: \${v.output}\n`;

/** A filling at `f/run.yaml` of `BASE`, filling `x` with `hi`. */
export const RUN = "id: run\ntemplate: ../t/base\nfill: {x: hi}\n";

/** Write each of `files`, by path from `dir`, making its folders. */
export function writeTree(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
