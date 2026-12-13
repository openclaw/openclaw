import type { Context, Model } from "openclaw/plugin-sdk/llm";
import * as transport from "openclaw/plugin-sdk/provider-transport-runtime";
import { expect, it, vi } from "vitest";
import type { GoogleTransportOptions } from "./transport-stream-types.js";
import { buildGoogleGenerativeAiParams } from "./transport-stream.js";

vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => ({
  ...(await importOriginal()),
}));

it("extends the owned generation config without copying or sharing it between requests", () => {
  const buildConfig = vi.spyOn(transport, "buildGoogleGenerationConfig");
  try {
    const model: Model<"google-generative-ai"> = {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    };
    const context = { messages: [] };
    const sampling = { temperature: 0.25, topP: 0.4, seed: 7 } satisfies GoogleTransportOptions;
    const first = buildGoogleGenerativeAiParams(model, context, {
      maxTokens: 64,
      ...sampling,
      stop: ["END"],
    });
    const second = buildGoogleGenerativeAiParams(model, context, { maxTokens: 128 });

    expect(first.generationConfig).toBe(buildConfig.mock.results[0]?.value);
    expect(second.generationConfig).toBe(buildConfig.mock.results[1]?.value);
    expect(first.generationConfig).toEqual({
      maxOutputTokens: 64,
      ...sampling,
      stopSequences: ["END"],
    });
    expect(second.generationConfig).toEqual({ maxOutputTokens: 128 });
  } finally {
    buildConfig.mockRestore();
  }
});

it("shares the system prefix without moving Runtime when history is appended, reloaded or pruned", () => {
  const model: Model<"google-generative-ai"> = {
    id: "gemini-4-neon",
    name: "Gemini",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
  const messages: Context["messages"] = [{ role: "user", content: "Question", timestamp: 1 }];
  const context = (session: string, retained = messages) => ({
    systemPrompt: `Policy\n<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->\nRuntime: session=${session}\n<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->`,
    messages: retained,
  });
  const first = buildGoogleGenerativeAiParams(model, context("alpha"));
  const other = buildGoogleGenerativeAiParams(model, context("beta"));
  expect(first.systemInstruction).toEqual({ parts: [{ text: "Policy" }] });
  expect(other.systemInstruction).toEqual(first.systemInstruction);
  expect(first.contents[0]).toEqual({ role: "user", parts: [{ text: "Runtime: session=alpha" }] });
  expect(other.contents[0]).toEqual({ role: "user", parts: [{ text: "Runtime: session=beta" }] });
  messages.push(
    {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
      usage: transport.createEmptyTransportUsage(),
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "lookup",
      content: [{ type: "text", text: "Result" }],
      isError: false,
      timestamp: 3,
    },
  );
  const loop = buildGoogleGenerativeAiParams(model, context("alpha"));
  expect(loop.contents.slice(0, first.contents.length)).toEqual(first.contents);
  messages.push({ role: "user", content: "Follow-up", timestamp: 4 });
  const followup = buildGoogleGenerativeAiParams(
    model,
    context("alpha", structuredClone(messages)),
  );
  expect(followup.contents.slice(0, loop.contents.length)).toEqual(loop.contents);
  const pruned = buildGoogleGenerativeAiParams(
    model,
    context("alpha", structuredClone(messages.slice(3))),
  );
  expect(pruned.contents).toEqual([first.contents[0], followup.contents.at(-1)]);
  const cached = buildGoogleGenerativeAiParams(model, context("alpha"), {
    cachedContent: "cachedContents/existing",
  });
  expect(cached.systemInstruction).toBeUndefined();
  expect(cached.contents[0]).toEqual({ role: "user", parts: [{ text: "Question" }] });
  expect(messages[0]).toEqual({ role: "user", content: "Question", timestamp: 1 });
});
