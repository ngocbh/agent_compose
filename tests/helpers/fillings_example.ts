/** The design's example flow template, shared by the tests of flow templates. */

/** The design's §1 flow template, without its memory input, so a load needs no store. */
export const TRIAGE =
  'id: triage\nname: Triage\nversion: "1"\ninput:\n  issue: !str\nnodes:\n  triage:\n    kind: agent\n' +
  "    llm_config: {{llm}}\n    input:\n      issue: ${input.issue}\n    tools: {{tools}}\n" +
  '    prompt: "Triage ${issue} for {{company}}."\n    output: !str\noutput: ${triage.output}\n';
