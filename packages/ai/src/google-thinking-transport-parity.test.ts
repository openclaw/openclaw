import type { ProviderStreamOptions } from "@openclaw/llm-core";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { ProviderPlugin } from "../../../src/plugin-sdk/provider-model-shared.js";
import { loadBundledPluginFacade } from "../../../src/test-utils/bundled-plugin-public-surface.js";
import { createApiRegistry } from "./api-registry.js";
import { configureAiTransportHost } from "./host.js";
import {
  registerParityHostLifecycle,
  userMessage,
} from "./provider-transport-parity.test-support.js";
import { makeProviderModel } from "./providers/provider-model.test-support.js";
import { registerBuiltInApiProviders } from "./providers/register-builtins.js";

vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => ({
  ...(await importOriginal()),
  buildGuardedModelFetch: () => globalThis.fetch,
}));

const { buildGoogleProvider } = await loadBundledPluginFacade<{
  buildGoogleProvider: () => ProviderPlugin;
}>({ pluginId: "google", artifactBasename: "api.js" });
const registry = createApiRegistry();
registerBuiltInApiProviders(registry);
const context = { messages: [userMessage("hello")] };

const cases = [
  {
    id: "gemini-2.5-flash",
    reasoning: "medium",
    maxOutputTokens: 397,
    thinkingConfig: { includeThoughts: true, thinkingBudget: 333 },
    interactions: { thinking_level: "medium", thinking_summaries: "auto" },
  },
  {
    id: "gemini-3.8-flash",
    reasoning: "off",
    maxOutputTokens: 64,
    thinkingConfig: { thinkingLevel: "LOW" },
    interactions: { thinking_level: "low", thinking_summaries: "none" },
  },
  {
    id: "gemini-3.6-flash",
    reasoning: "off",
    maxOutputTokens: 64,
    thinkingConfig: { thinkingLevel: "MINIMAL" },
    interactions: { thinking_level: "minimal", thinking_summaries: "none" },
  },
  {
    id: "gemini-3.8-flash",
    reasoning: "adaptive",
    maxOutputTokens: 64,
    thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
    interactions: { thinking_level: "medium", thinking_summaries: "auto" },
  },
  {
    id: "gemini-2.5-flash",
    reasoning: "adaptive",
    maxOutputTokens: 64,
    thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
    interactions: { thinking_summaries: "auto" },
  },
] as const;

function googleResponse(interactions: boolean) {
  const content = { role: "model", parts: [{ text: "ok" }] };
  const events = interactions
    ? [
        { event_type: "step.delta", delta: { type: "text", text: "ok" } },
        { event_type: "interaction.completed", interaction: { status: "completed" } },
      ]
    : [{ candidates: [{ content, finishReason: "STOP" }] }];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

registerParityHostLifecycle();
afterEach(() => vi.unstubAllGlobals());

describe.each(["simple", "managed"])("Google %s thinking requests", (route) => {
  describe.each(["google-generative-ai", "google-vertex", "google-interactions"] as const)(
    "%s",
    (api) => {
      it.each(cases)("sends $id reasoning=$reasoning", async (row) => {
        const vertex = api === "google-vertex";
        const interactions = api === "google-interactions";
        const model = makeProviderModel(api, vertex ? "google-vertex" : "google", row.id, {
          baseUrl: vertex
            ? "https://us-central1-aiplatform.googleapis.com/v1"
            : "https://generativelanguage.googleapis.com/v1beta",
        });
        const upstream = vi.fn<typeof fetch>(async () => googleResponse(interactions));
        vi.stubGlobal("fetch", upstream);
        configureAiTransportHost({ buildModelFetch: () => upstream });
        const stream =
          route === "simple"
            ? registry.getApiProvider(api)?.streamSimple
            : buildGoogleProvider().createStreamFn?.({
                provider: model.provider,
                modelId: model.id,
                model,
              });
        assert(stream);
        const options: ProviderStreamOptions = {
          apiKey: "synthetic-key",
          ...(vertex && { project: "test-project", location: "us-central1" }),
          maxTokens: 64,
          reasoning: row.reasoning,
          thinkingBudgets: { medium: 333 },
        };
        const result = await (await stream(model, context, options)).result();
        expect(result.stopReason, result.errorMessage).toBe("stop");
        expect(upstream).toHaveBeenCalledTimes(1);
        const call = upstream.mock.calls[0];
        assert(call);
        const [input, init] = call;
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const body = init?.body;
        assert(typeof body === "string");
        const payload: unknown = JSON.parse(body);
        if (interactions) {
          expect(url).toContain("/interactions?alt=sse");
          expect(payload).toHaveProperty("model", row.id);
          expect(payload).toHaveProperty("generation_config", {
            max_output_tokens: 64,
            ...row.interactions,
          });
        } else {
          expect(url).toContain(`/${row.id}:streamGenerateContent`);
          expect(payload).toHaveProperty("generationConfig", {
            maxOutputTokens: row.maxOutputTokens,
            thinkingConfig: row.thinkingConfig,
          });
        }
      });
    },
  );
});
