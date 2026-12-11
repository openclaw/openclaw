import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { buildGoogleProvider } from "./provider-registration.js";

const model: Model = {
  id: "gemini-4-carbon",
  name: "Gemini",
  api: "google-interactions",
  provider: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};
const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };

function success() {
  return new Response(
    'data: {"event_type":"step.delta","delta":{"type":"text","text":"ok"}}\n\ndata: {"event_type":"interaction.completed"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  );
}
function select(requestModel: Model) {
  return buildGoogleProvider().createStreamFn?.({
    provider: requestModel.provider,
    modelId: requestModel.id,
    model: requestModel,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Google Interactions adaptive thinking", () => {
  it.each([
    ["gemini-4-carbon", "adaptive", "high", undefined],
    ["gemini-4-hydrogen", "adaptive", "high", undefined],
    ["gemini-4-neon", "adaptive", "high", undefined],
    ["gemini-3-flash-preview", "adaptive", "high", undefined],
    ["gemini-4-carbon", "high", "high", "high"],
    ["gemini-4-carbon", "medium", "medium", "medium"],
    ["gemma-4-26b-a4b-it", "adaptive", "high", "high"],
  ] as const)(
    "serializes %s at /think %s (runtime %s) with thinking_level %s",
    async (id, thinkingLevel, reasoning, expected) => {
      const requestModel = { ...model, id };
      const provider = buildGoogleProvider();
      const selected = select(requestModel);
      assert(selected, "Google must own the Interactions stream");
      const wrapped = provider.wrapStreamFn?.({
        provider: "google",
        modelId: id,
        thinkingLevel,
        streamFn: selected,
      });
      assert(wrapped, "Google must provide the transport wrapper");
      const bodies: Array<{ generation_config?: Record<string, unknown> }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected serialized Interactions input");
          }
          bodies.push(JSON.parse(init.body));
          return success();
        }),
      );
      // The embedded runner lowers adaptive to high before the transport sees it.
      await (await wrapped(requestModel, context, { apiKey: "test-key", reasoning })).result();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.generation_config?.thinking_level).toBe(expected);
      expect(bodies[0]?.generation_config?.thinking_summaries).toBe("auto");
    },
  );
});
