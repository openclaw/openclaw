import {
  createApiRegistry,
  createNodeLlmRuntime,
  type CacheRetention,
  type Context,
} from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { expect, it, vi } from "vitest";
import { makeModel } from "./model-contract-cases.test-support.js";
import { applyConfigDefaults } from "./provider-policy-api.js";

async function captureMessagesBody(
  modelId: string,
  route: "raw" | "simple",
  reasoning?: "off" | "xhigh",
  fixture?: { apiKey: string; systemPrompt: string; cacheRetention: CacheRetention | undefined },
) {
  const model = makeModel(modelId);
  const context: Context = {
    ...(fixture ? { systemPrompt: fixture.systemPrompt } : {}),
    messages: [{ role: "user", content: "hello", timestamp: 0 }],
  };
  const options = {
    apiKey: fixture?.apiKey ?? "synthetic-api-key",
    cacheRetention: fixture ? fixture.cacheRetention : ("none" as const),
  };
  const before = structuredClone({ model, context, options });
  let payload: Record<string, unknown> | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    expect([request.method, request.url]).toEqual([
      "POST",
      "https://api.anthropic.com/v1/messages",
    ]);
    payload = (await request.json()) as Record<string, unknown>;
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_profile_fixture",
          type: "message",
          role: "assistant",
          model: modelId,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const registry = createApiRegistry();
  registerBuiltInApiProviders(registry);
  const runtime = createNodeLlmRuntime(registry, { buildModelFetch: () => fetchMock });
  const stream =
    route === "raw"
      ? runtime.stream(model, context, options)
      : runtime.streamSimple(model, context, { ...options, reasoning });
  const result = await stream.result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(payload).toMatchObject({ model: modelId, max_tokens: model.maxTokens, stream: true });
  expect(model).toStrictEqual(before.model);
  expect(context).toStrictEqual(before.context);
  expect(Object.entries(options)).toStrictEqual(Object.entries(before.options));
  return payload;
}

it.each([
  ["API key seed", undefined, false, "short", { type: "ephemeral" }],
  ["OAuth environment", undefined, true, undefined, { type: "ephemeral", ttl: "1h" }],
  ["explicit API key none", "none", false, "none", undefined],
  ["explicit OAuth none", "none", true, "none", undefined],
] as const)(
  "preserves %s cache precedence through Anthropic Messages",
  async (_name, explicit, oauth, seeded, cacheControl) => {
    const modelId = "claude-opus-5";
    const modelRef = `anthropic/${modelId}`;
    const apiKey = oauth ? "sk-ant-oat01-synthetic" : "synthetic-api-key";
    const env = {
      OPENCLAW_CACHE_RETENTION: "long",
      ANTHROPIC_API_KEY: "synthetic-api-key",
      ...(oauth ? { ANTHROPIC_OAUTH_TOKEN: apiKey } : {}),
    };
    const config = applyConfigDefaults({
      env,
      config: {
        agents: {
          defaults: {
            model: { primary: modelRef },
            ...(explicit === undefined
              ? {}
              : { models: { [modelRef]: { params: { cacheRetention: explicit } } } }),
          },
        },
      },
    });
    const cacheRetention = config.agents?.defaults?.models?.[modelRef]?.params?.cacheRetention;
    expect(cacheRetention).toBe(seeded);

    vi.stubEnv("OPENCLAW_CACHE_RETENTION", env.OPENCLAW_CACHE_RETENTION);
    try {
      const systemPrompt = "Stable bootstrap fixture.";
      const payload = await captureMessagesBody(modelId, "simple", undefined, {
        apiKey,
        systemPrompt,
        cacheRetention: cacheRetention as CacheRetention | undefined,
      });
      const system = payload?.system as { text?: string; cache_control?: unknown }[];
      const stable = system.find(({ text }) => text === systemPrompt);
      expect(stable).toBeDefined();
      expect(stable?.cache_control).toEqual(cacheControl);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  ["claude-opus-4-7", undefined],
  ["claude-opus-4-8", undefined],
  ["claude-opus-5", undefined],
  ["claude-sonnet-5", undefined],
  ["opus-5", undefined],
  ["sonnet-5", undefined],
  ["claude-sonnet-5-20261101", undefined],
  ["us.anthropic.claude-opus-5-v1:0", undefined],
  ["claude-opus-5-6", "medium"],
  ["claude-sonnet-5-6", "medium"],
  ["claude-opus-5-5", "medium"],
  ["claude-sonnet-5-5", undefined],
  ["claude-haiku-5-5", undefined],
] as const)("preserves raw omitted thinking for %s", async (modelId, effort) => {
  const payload = await captureMessagesBody(modelId, "raw");
  if (effort === undefined) {
    expect(payload).not.toHaveProperty("thinking");
    expect(payload).not.toHaveProperty("output_config");
  } else {
    expect(payload).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort },
    });
  }
});

it.each([undefined, "off", "xhigh"] as const)(
  "sends the Opus 4.8 simple request with reasoning=%s",
  async (reasoning) => {
    const payload = await captureMessagesBody("claude-opus-4-8", "simple", reasoning);
    if (reasoning === "xhigh") {
      expect(payload).toMatchObject({
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: reasoning },
      });
    } else {
      expect(payload).toMatchObject({ thinking: { type: "disabled" } });
      expect(payload).not.toHaveProperty("output_config");
    }
  },
);
