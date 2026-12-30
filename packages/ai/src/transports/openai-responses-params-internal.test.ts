import type { Model } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import {
  SYSTEM_PROMPT_CACHE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
} from "../utils/system-prompt-cache-boundary.js";
import {
  buildOpenAIResponsesParams,
  sanitizeOpenAICodexResponsesParams,
} from "./openai-responses-params-internal.js";

const reasoningModel = makeProviderModel("openai-responses", "openai", "gpt-5.6-luna", {
  name: "GPT-5.6 Luna",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 256_000,
});

describe("sanitizeOpenAICodexResponsesParams", () => {
  it.each([
    "https://chatgpt.com/backend-api/codex",
    "https://chatgpt.com/backend-api/codex/responses",
  ])("restores stateless Codex payload policy after hooks at %s", (baseUrl) => {
    const codexModel = {
      ...reasoningModel,
      api: "openai-chatgpt-responses",
      baseUrl,
    } satisfies Model;
    const params = sanitizeOpenAICodexResponsesParams(codexModel, {
      model: codexModel.id,
      store: true,
      max_output_tokens: 128,
      metadata: { purpose: "dashboard-title" },
      text: { format: { type: "text" }, verbosity: "low" },
    });

    expect(params.store).toBe(false);
    expect(params).not.toHaveProperty("max_output_tokens");
    expect(params).not.toHaveProperty("metadata");
    expect(params.text).toEqual({ verbosity: "low" });
  });

  it("does not rewrite non-Codex Responses endpoints", () => {
    const params = sanitizeOpenAICodexResponsesParams(reasoningModel, {
      store: true,
      max_output_tokens: 128,
    });

    expect(params).toEqual({ store: true, max_output_tokens: 128 });
  });
});

it.each([
  { reasoning: true, role: "developer" },
  { reasoning: false, role: "instructions" },
  { reasoning: true, supportsDeveloperRole: false, role: "instructions" },
])(
  "places the managed ChatGPT prompt in $role with %o",
  ({ reasoning, supportsDeveloperRole, role }) => {
    const params = buildOpenAIResponsesParams(
      {
        ...reasoningModel,
        api: "openclaw-openai-chatgpt-responses-transport",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        reasoning,
        compat: { cachesInstructions: false, supportsDeveloperRole },
      },
      {
        systemPrompt: "Use the project guide.",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      },
      undefined,
    );
    if (role === "developer") {
      expect(params).not.toHaveProperty("instructions");
      expect(params.input).toMatchObject([
        { role, content: [{ text: "Use the project guide." }] },
        { role: "user" },
      ]);
    } else {
      expect(params.instructions).toBe("Use the project guide.");
      expect(params.input).toMatchObject([{ role: "user" }]);
    }
  },
);

describe("buildOpenAIResponsesParams reasoning summary", () => {
  it.each([
    [null, null],
    [undefined, "auto"],
  ] as const)("sends summary %s as %s", (reasoningSummary, expected) => {
    const params = buildOpenAIResponsesParams(
      reasoningModel,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { reasoningEffort: "medium", reasoningSummary },
    );

    expect(params.reasoning).toEqual({ effort: "medium", summary: expected });
    expect(params.include).toEqual(["reasoning.encrypted_content"]);
  });
});

describe("buildOpenAIResponsesParams runtime facts", () => {
  const prompt = (host: string) =>
    [
      "Shared instructions.",
      SYSTEM_PROMPT_CACHE_BOUNDARY,
      "## Runtime",
      SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
      `Runtime: agent=main | host=${host}`,
      SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
    ].join("");
  const build = (model: Model, host: string, question: string) =>
    buildOpenAIResponsesParams(
      model,
      {
        systemPrompt: prompt(host),
        messages: [{ role: "user", content: question, timestamp: 1 }],
      },
      undefined,
    );

  it.each([
    ["instructions", reasoningModel],
    ["developer input", { ...reasoningModel, compat: { cachesInstructions: false } }],
    ["proxy", { ...reasoningModel, baseUrl: "https://proxy.example/v1" }],
  ] as const)(
    "keeps sessions on two hosts byte-identical before the user turn (%s)",
    (_, model) => {
      const first = build(model, "alpha", "first question");
      const second = build(model, "beta", "second question");
      const firstPrefix = JSON.stringify([first.instructions, first.input.slice(0, -1)]);

      expect(firstPrefix).toBe(JSON.stringify([second.instructions, second.input.slice(0, -1)]));
      expect(firstPrefix).not.toContain("host=");
      expect(first.input.at(-1)).toMatchObject({
        role: "user",
        content: [
          { type: "input_text", text: "first question" },
          { type: "input_text", text: "Runtime: agent=main | host=alpha" },
        ],
      });
    },
  );
});
