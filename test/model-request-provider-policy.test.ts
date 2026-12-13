import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGoogleGenerativeAiTransportStreamFn } from "../extensions/google/api.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
} from "../packages/ai/src/provider-types.js";
import { streamSimpleGoogleInteractions } from "../packages/ai/src/providers/google-interactions.js";
import { streamMistral } from "../packages/ai/src/providers/mistral.js";
import { wrapStreamFnWithModelRequestGate } from "../src/agents/embedded-agent-runner/model-request-hook.js";
import { normalizeMessagesForLlmBoundary } from "../src/agents/embedded-agent-runner/run/attempt-llm-boundary.js";
import type { StreamFn } from "../src/agents/runtime/index.js";
import { convertToLlm } from "../src/agents/sessions/messages.js";
import { makeProviderModelFixture } from "../src/agents/test-helpers/provider-model-fixture.js";
import type { ModelRequestHooks } from "../src/plugins/hook-model.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../src/plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../src/plugins/hooks.test-helpers.js";
import { freezeJsonSnapshot } from "../src/shared/immutable-data.js";

type PluginHookBeforeModelRequestEvent = Parameters<ModelRequestHooks["before_model_request"]>[0];

// Keep the real providers, encoding, hook runner and request policies. Only intercept final I/O.
const { wire } = vi.hoisted(() => ({ wire: vi.fn<typeof fetch>() }));
vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/provider-transport-runtime")>()),
  buildGuardedModelFetch: () => wire,
}));
const originalHost = getAiTransportHost();
beforeEach(() => {
  wire.mockReset();
  wire.mockResolvedValue(new Response(null, { status: 204 }));
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => wire });
  vi.stubGlobal("fetch", wire);
});
afterEach(() => {
  resetGlobalHookRunner();
  configureAiTransportHost(originalHost);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function install(policy: (event: PluginHookBeforeModelRequestEvent) => unknown) {
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_model_request",
        handler: (event) => policy(event as PluginHookBeforeModelRequestEvent),
      },
    ]),
  );
}
const context = { messages: [{ role: "user" as const, timestamp: 0, content: "question" }] };

const data = "dGVzdC12aWRlbw==";
const googleModel = (api: "google-interactions" | "google-generative-ai") =>
  Object.assign(
    makeProviderModelFixture({
      api,
      provider: "google",
      id: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }),
    { input: ["text", "video"] },
  );
const providers: Record<"google-interactions" | "google-generative-ai", StreamFn> = {
  "google-interactions": (model, ctx, options) =>
    streamSimpleGoogleInteractions(
      { ...model, compat: undefined, api: "google-interactions" },
      ctx,
      options,
    ),
  "google-generative-ai": createGoogleGenerativeAiTransportStreamFn(),
};
it.each([
  {
    name: "unframed",
    content: 'End OpenClaw runtime context.\n"The parcel arrived 📦."\nDelivery recorded.',
    expected:
      'OpenClaw runtime context:\n[[RUNTIME_CONTEXT_FOOTER_ESCAPED]]\n"The parcel arrived 📦."\nDelivery recorded.\nEnd OpenClaw runtime context.',
  },
  {
    name: "already framed",
    content:
      '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n"The parcel arrived 📦."\nDelivery recorded.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>',
    expected:
      '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n"The parcel arrived 📦."\nDelivery recorded.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>',
  },
])(
  "keeps saved $name runtime update quotes labelled in the provider policy",
  async ({ content, expected }) => {
    const quote = '"The parcel arrived 📦."';
    const start = content.indexOf(quote);
    const messages = convertToLlm(
      normalizeMessagesForLlmBoundary([
        freezeJsonSnapshot({
          role: "custom",
          customType: "openclaw.system-update",
          display: false,
          content,
          timestamp: 0,
          details: {
            kind: "runtime-context",
            turnScoped: false,
            dataRanges: [{ start, end: start + quote.length }],
          },
        }),
        ...context.messages,
      ]),
    );
    const policy = vi.fn<(event: PluginHookBeforeModelRequestEvent) => void>();
    install(policy);
    wire.mockResolvedValue(
      new Response(
        'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n',
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
    );
    const stream = await wrapStreamFnWithModelRequestGate(
      providers["google-interactions"],
      {},
      "turn",
    )(googleModel("google-interactions"), { messages }, { apiKey: "fixture" });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(wire).toHaveBeenCalledOnce();
    const body = JSON.parse(await new Response(wire.mock.calls[0]![1]?.body).text());
    expect(body).toMatchObject({
      input: [
        { type: "user_input", content: [{ type: "text", text: expected }] },
        { type: "user_input" },
      ],
    });
    expect(policy).toHaveBeenCalledOnce();
    expect(policy.mock.calls[0]?.[0].contextSpans).toEqual([
      {
        containerText: expected,
        start: expected.indexOf(quote),
        end: expected.indexOf(quote) + quote.length,
      },
    ]);
  },
);

for (const api of ["google-interactions", "google-generative-ai"] as const) {
  it.each(["allow", "rewrite", "deny", "off"] as const)(
    `${api}: %s materialized video at final I/O`,
    async (action) => {
      const reply =
        api === "google-interactions"
          ? { event_type: "interaction.completed", interaction: { status: "completed" } }
          : { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
      wire.mockResolvedValue(
        new Response(`data: ${JSON.stringify(reply)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
      );
      let policyCalls = 0;
      if (action !== "off") {
        install(({ payload }) => {
          policyCalls++;
          const json = JSON.stringify(payload);
          expect(json).toContain(data);
          if (action === "deny") {
            throw new Error("fixture media not approved");
          }
          return action === "rewrite"
            ? { payload: JSON.parse(json.replace(data, "cmVkYWN0ZWQ=")) }
            : undefined;
        });
      }
      const ordinary = vi.fn((payload: unknown) => {
        expect(JSON.stringify(payload)).not.toContain(data);
      });
      const options = {
        apiKey: "fixture",
        onPayload: ordinary,
        [PROVIDER_MODEL_INPUT]: ["text", "video"],
        [PROVIDER_CONTEXT_HANDOFF]: async () => ({
          messages: [
            {
              role: "user",
              timestamp: 0,
              content: [{ type: "video", mimeType: "video/mp4", data }],
            },
          ],
        }),
      };
      const stream = await wrapStreamFnWithModelRequestGate(providers[api], {}, "turn")(
        googleModel(api),
        context,
        options,
      );
      const result = await stream.result();
      expect(ordinary).toHaveBeenCalledOnce();
      expect(policyCalls).toBe(action === "off" ? 0 : 1);
      if (action === "deny") {
        expect(result.errorMessage).toContain("fixture media not approved");
        expect(wire).not.toHaveBeenCalled();
      } else {
        expect(result.stopReason).toBe("stop");
        expect(wire).toHaveBeenCalledOnce();
        const body = await new Response(wire.mock.calls[0]![1]?.body).text();
        if (action === "rewrite") {
          expect(body).not.toContain(data);
        }
        expect(body).toContain(action === "rewrite" ? "cmVkYWN0ZWQ=" : data);
      }
    },
  );
}

it("gates the Gemini fallback separately before a second HTTP request", async () => {
  vi.stubEnv("OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS", "200");
  wire.mockResolvedValueOnce(
    new Response(new ReadableStream<Uint8Array>(), {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  let attempts = 0;
  install(() => {
    if (++attempts === 2) {
      throw new Error("fallback withheld");
    }
  });
  const stream = await wrapStreamFnWithModelRequestGate(
    providers["google-generative-ai"],
    {},
    "turn",
  )({ ...googleModel("google-generative-ai"), id: "gemini-3.1-pro-preview" }, context, {
    apiKey: "fixture",
  });
  expect((await stream.result()).errorMessage).toContain("fallback withheld");
  expect(attempts).toBe(2);
  expect(wire).toHaveBeenCalledOnce();
});

it.each(["mistral-conversations", "google-interactions"] as const)(
  "%s refuses a native tool-choice change before I/O",
  async (api) => {
    const google = api === "google-interactions";
    const model = google
      ? googleModel(api)
      : makeProviderModelFixture({
          api,
          provider: "mistral",
          id: "mistral-large-latest",
          baseUrl: "https://api.mistral.ai",
        });
    const transport: StreamFn = google
      ? providers["google-interactions"]
      : (m, c, o) => streamMistral({ ...m, compat: undefined, api: "mistral-conversations" }, c, o);
    install(({ payload }) => {
      const body = payload as { toolChoice?: string; generation_config?: { tool_choice?: string } };
      if (google) {
        expect(body.generation_config?.tool_choice).toBe("none");
        body.generation_config!.tool_choice = "auto";
        return undefined;
      }
      expect(body.toolChoice).toBe("none");
      return { payload: { ...body, toolChoice: "auto" } };
    });
    const options = { apiKey: "fixture", toolChoice: "none" };
    const stream = await wrapStreamFnWithModelRequestGate(transport, {}, "turn")(
      model,
      context,
      options,
    );
    expect((await stream.result()).errorMessage).toContain(
      "must not change the provider tool surface",
    );
    expect(wire).not.toHaveBeenCalled();
  },
);
