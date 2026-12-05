/** Tests for the model profile table in `src/llm/capabilities.ts`. */

import { describe, expect, test } from "bun:test";

import { modelProfile } from "../../src/llm/capabilities.ts";
import { getKnownModels } from "../../src/llm_clients/model_catalog.ts";

describe("modelProfile", () => {
  const DEFAULT = {
    maxTokens: 4096n,
    inPlaceSystem: false,
    namedToolChoice: true,
    reasoningSplit: false,
    schemaAsTool: false,
    imageInput: false,
  };

  test("a model no row names gets the defaults, on every protocol", () => {
    for (const protocol of ["anthropic_messages", "openai_chat", "openai_responses", "gemini"]) {
      expect(modelProfile(protocol, "some-model")).toEqual(DEFAULT);
    }
  });

  test("an Anthropic model's rows combine, and rows of one protocol leave the others alone", () => {
    expect(modelProfile("anthropic_messages", "claude-opus-5-5")).toEqual({
      ...DEFAULT,
      maxTokens: 128000n,
      inPlaceSystem: true,
      namedToolChoice: false,
      imageInput: true,
    });
    expect(modelProfile("anthropic_messages", "claude-opus-5")).toEqual({
      ...DEFAULT,
      maxTokens: 128000n,
      inPlaceSystem: true,
      imageInput: true,
    });
    expect(modelProfile("openai_chat", "claude-opus-5-5")).toEqual(DEFAULT);
    expect(modelProfile("anthropic_messages", "MiniMax-M2.7")).toEqual(DEFAULT);
  });

  test("max_tokens goes by exact id; the other Anthropic rows by prefix", () => {
    expect(modelProfile("anthropic_messages", "claude-sonnet-4-5-20250929").maxTokens).toBe(64000n);
    expect(modelProfile("anthropic_messages", "claude-sonnet-4-5-20990101").maxTokens).toBe(4096n);
    expect(modelProfile("anthropic_messages", "claude-opus-5-5-20260101").namedToolChoice).toBe(false);
    expect(modelProfile("anthropic_messages", "claude-mythos-5-20260101").inPlaceSystem).toBe(true);
  });

  test("Claude 3 and later take images on anthropic_messages only, and an unknown model doesn't", () => {
    for (const model of ["claude-3-haiku-20240307", "claude-3-5-sonnet-latest", "claude-sonnet-4-5", "claude-opus-5-5"]) {
      expect(modelProfile("anthropic_messages", model).imageInput, model).toBe(true);
    }
    expect(modelProfile("openai_chat", "claude-sonnet-4-5").imageInput).toBe(false);
    for (const model of ["claude-2.1", "claude-instant-1.2", "my-proxy-model"]) {
      expect(modelProfile("anthropic_messages", model).imageInput, model).toBe(false);
    }
  });

  const openaiVision = [
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4o-2024-08-06",
    "gpt-4.1",
    "gpt-4.1-nano",
    "gpt-5",
    "gpt-5.5-pro",
    "gpt-6-sol",
    "o1",
    "o1-2024-12-17",
    "o1-pro",
    "o3",
    "o3-pro",
    "o4-mini",
  ];
  const openaiTextOnly = [
    "gpt-3.5-turbo",
    "gpt-4",
    "gpt-4.5-preview",
    "gpt-4o-transcribe",
    "gpt-4o-search-preview",
    "gpt-5.3-codex-spark",
    "o1-mini",
    "o3-mini",
    "o4-mini-deep-research",
    "gpt-oss-120b",
  ];
  test("OpenAI's vision models take images on both OpenAI APIs; other OpenAI and vendor models don't", () => {
    for (const protocol of ["openai_chat", "openai_responses"]) {
      for (const model of openaiVision) expect(modelProfile(protocol, model).imageInput, `${protocol} ${model}`).toBe(true);
      for (const model of [...openaiTextOnly, "grok-4", "qwen3.6-plus", "my-deploy"]) {
        expect(modelProfile(protocol, model).imageInput, `${protocol} ${model}`).toBe(false);
      }
    }
    expect(modelProfile("anthropic_messages", "gpt-4o").imageInput).toBe(false);
  });

  test("Gemini's chat models take images on the gemini route; TTS, embedding and tuned models don't", () => {
    const vision = [
      "gemini-2.0-flash",
      "gemini-2.5-flash",
      "gemini-2.5-flash-image",
      "gemini-3.1-pro-preview",
      "gemini-4-neon",
      "gemini-flash-latest",
    ];
    for (const model of vision) {
      expect(modelProfile("gemini", model).imageInput, model).toBe(true);
    }
    const textOnly = [
      "gemini-2.5-flash-preview-tts",
      "gemini-3.1-flash-tts-preview",
      "gemini-embedding-001",
      "tunedModels/my-model",
      "gemma-3-27b-it",
    ];
    for (const model of textOnly) {
      expect(modelProfile("gemini", model).imageInput, model).toBe(false);
    }
    expect(modelProfile("openai_chat", "gemini-2.5-flash").imageInput).toBe(false);
  });

  test("Ollama's vision families take images on ollama_chat, at any tag but gemma3's text-only sizes", () => {
    const vision = [
      "llava",
      "llava:13b",
      "bakllava:latest",
      "llama3.2-vision:11b",
      "llama4:scout",
      "gemma3",
      "gemma3:4b",
      "gemma3:27b-it-qat",
      "qwen2.5vl:7b",
      "qwen3-vl:8b",
      "minicpm-v",
      "moondream:1.8b",
      "granite3.2-vision:2b",
      "mistral-small3.1:24b",
      "mistral-small3.2",
    ];
    for (const model of vision) expect(modelProfile("ollama_chat", model).imageInput, model).toBe(true);
    const textOnly = [
      "gemma3:1b",
      "gemma3:1b-it-qat",
      "gemma3:270m",
      "gemma3:270m-it-fp16",
      "llama3.2:3b",
      "qwen3:latest",
      "mistral-small:24b",
      "gpt-oss:latest",
    ];
    for (const model of textOnly) expect(modelProfile("ollama_chat", model).imageInput, model).toBe(false);
    expect(modelProfile("openai_chat", "llava").imageInput).toBe(false);
  });

  test("DeepSeek's thinking models and MiniMax M2.x refuse a named tool choice; MiniMax splits reasoning", () => {
    for (const model of ["deepseek-reasoner", "deepseek-v4-pro", "deepseek-v5-pro"]) {
      expect(modelProfile("openai_chat", model)).toEqual({ ...DEFAULT, namedToolChoice: false });
    }
    for (const model of ["MiniMax-M2", "MiniMax-M2.7", "MiniMax-M3"]) {
      expect(modelProfile("openai_chat", model)).toEqual({ ...DEFAULT, namedToolChoice: false, reasoningSplit: true });
    }
    expect(modelProfile("openai_chat", "deepseek-chat")).toEqual(DEFAULT);
    expect(modelProfile("openai_chat", "MiniMax-Text-01")).toEqual(DEFAULT);
  });

  test.each(["gpt-3.5-turbo", "gpt-35-turbo", "gpt-4", "gpt-4-turbo", "gpt-4-0613"])("%s sends its schema as a tool", (model) => {
    expect(modelProfile("openai_chat", model).schemaAsTool).toBe(true);
  });

  test.each(["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-40", "gpt-5", "gpt-5.5", "o3", "my-deploy", ""])(
    "%p sends its schema as a JSON-schema format",
    (model) => {
      expect(modelProfile("openai_chat", model).schemaAsTool).toBe(false);
    },
  );

  test("a profile is frozen", () => {
    expect(Object.isFrozen(modelProfile("anthropic_messages", "claude-opus-5-5"))).toBe(true);
    expect(Object.isFrozen(modelProfile("openai_chat", "gpt-4o"))).toBe(true);
  });

  // A catalog model missing from the table would fall back to 4096 and cut long outputs.
  const claudes = getKnownModels()["anthropic"] ?? [];
  test("every Anthropic catalog model has its own max_tokens", () => {
    expect(claudes.length).toBeGreaterThan(0);
    for (const model of claudes) expect(modelProfile("anthropic_messages", model).maxTokens, model).not.toBe(4096n);
  });

  test("every Anthropic catalog model takes images", () => {
    for (const model of claudes) expect(modelProfile("anthropic_messages", model).imageInput, model).toBe(true);
  });

  test("every Google catalog model takes images on the gemini route", () => {
    const geminis = getKnownModels()["google"] ?? [];
    expect(geminis.length).toBeGreaterThan(0);
    for (const model of geminis) expect(modelProfile("gemini", model).imageInput, model).toBe(true);
  });

  test("every OpenAI catalog model takes images on Responses", () => {
    const gpts = getKnownModels()["openai"] ?? [];
    expect(gpts.length).toBeGreaterThan(0);
    for (const model of gpts) expect(modelProfile("openai_responses", model).imageInput, model).toBe(true);
  });
});
