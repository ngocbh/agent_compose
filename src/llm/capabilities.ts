/**
 * Per-model API quirks, in one table of model profiles keyed by wire protocol and model.
 *
 * Each row names a protocol, a model (an exact id, or a pattern for a family or a prefix) and the
 * profile fields it sets. A model's profile is `DEFAULT_PROFILE` with every row of its protocol
 * that matches it applied, in table order. Protocol adapters and the structured-output plan read
 * `modelProfile` rather than keeping model lists of their own, so a new model or quirk is a row
 * here.
 *
 * The per-model `compat:` flags DeepSeek publishes in its integration guides (e.g. the Oh My Pi
 * config schema's `supportsToolChoice`) are the pattern for the Chat Completions rows.
 */

/** What one model's API accepts and needs beyond its protocol's defaults. */
export interface ModelProfile {
  /** Anthropic Messages: the `max_tokens` sent when the request's block sets none. */
  readonly maxTokens: bigint;
  /** Anthropic Messages: whether a system message after the first may stay where it is. */
  readonly inPlaceSystem: boolean;
  /** Whether the API accepts a tool choice that names one tool (a forced tool). */
  readonly namedToolChoice: boolean;
  /** Chat Completions: whether requests must set `reasoning_split: true`. */
  readonly reasoningSplit: boolean;
  /**
   * Azure: whether a structured schema goes as a forced tool rather than a JSON-schema output
   * format (a legacy deployment).
   */
  readonly schemaAsTool: boolean;
  /** Whether the route sends an image part to this model. */
  readonly imageInput: boolean;
}

/** A model's profile when no row matches it. */
const DEFAULT_PROFILE: ModelProfile = Object.freeze({
  maxTokens: 4096n,
  inPlaceSystem: false,
  namedToolChoice: true,
  reasoningSplit: false,
  schemaAsTool: false,
  imageInput: false,
});

const ANTHROPIC = "anthropic_messages";
const CHAT = "openai_chat";
const RESPONSES = "openai_responses";
const GEMINI = "gemini";
const OLLAMA = "ollama_chat";

/** One table row: the protocol, the model (an exact id, or a pattern) and the fields it sets. */
type Row = readonly [protocol: string, model: string | RegExp, fields: Partial<ModelProfile>];

/** Return a pattern matching the model ids that start with `start`. */
function prefix(start: string): RegExp {
  return new RegExp(`^${start.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
}

/** Return one row per entry of `models` on `protocol`, each setting `fields`. */
function rows(protocol: string, models: readonly (string | RegExp)[], fields: Partial<ModelProfile>): Row[] {
  return models.map((model) => [protocol, model, fields] as const);
}

// OpenAI's models that take images (models.dev `modalities.input`), with their dated snapshots:
// GPT-4o and GPT-4.1 with their small variants, GPT-5 and later, o1, o3 and their pro variants,
// and o4-mini. GPT-4.5 has no models.dev entry; o1-mini, o3-mini, the deep-research models,
// GPT-5.3-Codex-Spark and the audio, search and transcription models take text only.
const OPENAI_VISION: readonly RegExp[] = [
  /^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/,
  /^gpt-4\.1(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/,
  /^gpt-(?:[5-9]|[1-9]\d)/,
  /^o[13](?:-pro)?(?:-\d{4}-\d{2}-\d{2})?$/,
  /^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/,
];

// Ollama library families that take images (the Input column of each family's tags
// page on ollama.com/library), matched on the name before any `:tag`.
const OLLAMA_VISION = [
  "llava",
  "bakllava",
  "llama3.2-vision",
  "llama4",
  "gemma3",
  "qwen2.5vl",
  "qwen3-vl",
  "minicpm-v",
  "moondream",
  "granite3.2-vision",
  "mistral-small3.1",
  "mistral-small3.2",
];

const ROWS: readonly Row[] = Object.freeze([
  // The default `max_tokens` by exact id, from langchain-anthropic 1.7.5's model profiles; those
  // carry no limits for the Mythos models (not on models.dev), so theirs are the 128K max output
  // from Anthropic's model docs.
  ...rows(
    ANTHROPIC,
    [
      "claude-haiku-4-5",
      "claude-haiku-4-5-20251001",
      "claude-opus-4-5",
      "claude-opus-4-5-20251101",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
    ],
    { maxTokens: 64000n },
  ),
  ...rows(
    ANTHROPIC,
    [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-mythos-5",
      "claude-mythos-5-1",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
    ],
    { maxTokens: 128000n },
  ),
  // Models that accept a system message in the middle of the conversation (LangChain's list).
  ...rows(
    ANTHROPIC,
    ["claude-fable-5", "claude-mythos-5", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-5-5"].map(prefix),
    { inPlaceSystem: true },
  ),
  // Models the Messages API refuses a forced tool choice for.
  ...rows(
    ANTHROPIC,
    ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-mythos-5-1"].map(prefix),
    { namedToolChoice: false },
  ),
  // Claude 3 and later take images (models.dev `modalities.input`). The flag is set only where the
  // route's adapter sends an image, and an unknown model stays without it, so a host refuses an
  // image up front rather than the call failing mid-turn.
  ...rows(ANTHROPIC, [/^claude-(?:3|haiku|sonnet|opus|fable|mythos)/], { imageInput: true }),
  // On Chat Completions only OpenAI's own ids: the profile has no provider, and an Azure id is a
  // deployment name, so a vendor's model stays without the flag.
  ...[CHAT, RESPONSES].flatMap((protocol) => [
    ...rows(protocol, OPENAI_VISION, { imageInput: true }),
    ...rows(protocol, [prefix("gpt-5.3-codex-spark")], { imageInput: false }),
  ]),
  // Gemini's models take images (models.dev `modalities.input`), but for its speech and embedding
  // models. The route sees the id without `models/`; a tuned model stays false.
  ...rows(GEMINI, [/^gemini-/], { imageInput: true }),
  ...rows(GEMINI, [/-tts/, /^gemini-embedding/], { imageInput: false }),
  // Ollama's vision families at any tag, but gemma3's 1b and 270m tags, which take text only.
  ...rows(OLLAMA, OLLAMA_VISION.map((family) => new RegExp(`${prefix(family).source}(?::|$)`)), { imageInput: true }),
  ...rows(OLLAMA, [/^gemma3:(?:1b|270m)(?:-|$)/], { imageInput: false }),
  // DeepSeek's thinking models (`deepseek-reasoner`, `deepseek-v4-*` and later) accept the `tools`
  // array but 400 on `tool_choice` (Oh My Pi's integration guide); their tool-calling examples
  // (api-docs.deepseek.com/guides/tool_calls) send `tools` alone. MiniMax's M2.x reasoning models
  // take only `"none"` or `"auto"` (platform.minimax.io/docs/api-reference/text-post), and need
  // `reasoning_split` so the `<think>` block lands in `reasoning_details`; their non-reasoning
  // models reject it. A future `deepseek-v5-*` or `MiniMax-M3*` matches without an edit.
  ...rows(CHAT, [/^deepseek-v\d/, /^deepseek-reasoner/], { namedToolChoice: false }),
  ...rows(CHAT, [/^MiniMax-M\d/], { namedToolChoice: false, reasoningSplit: true }),
  // Legacy Azure deployments get the schema as a forced tool (LangChain's check for `gpt-3*`,
  // `gpt-4-*` and `gpt-4`), on either API.
  ...[CHAT, RESPONSES].flatMap((protocol) =>
    rows(protocol, [prefix("gpt-3"), prefix("gpt-4-"), "gpt-4"], { schemaAsTool: true }),
  ),
]);

/**
 * Return `model`'s profile on `protocol` (a wire protocol name, such as `anthropic_messages`):
 * `DEFAULT_PROFILE` with every matching row applied in table order, frozen.
 */
export function modelProfile(protocol: string, model: string): ModelProfile {
  let profile = DEFAULT_PROFILE;
  for (const [rowProtocol, match, fields] of ROWS) {
    if (rowProtocol !== protocol || !(typeof match === "string" ? match === model : match.test(model))) continue;
    profile = { ...profile, ...fields };
  }
  return Object.freeze(profile);
}
