import { createApiRegistry, createNodeLlmRuntime, type Context } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { expect, it, vi } from "vitest";
import { makeModel } from "./model-contract-cases.test-support.js";

it.each([
  ["claude-opus-5", undefined],
  ["claude-sonnet-5", undefined],
  ["opus-5", undefined],
  ["sonnet-5", undefined],
  ["claude-sonnet-5-20261101", undefined],
  ["us.anthropic.claude-opus-5-v1:0", undefined],
  ["claude-opus-5-5", "medium"],
  ["claude-sonnet-5-5", undefined],
  ["claude-haiku-5-5", undefined],
] as const)("preserves raw omitted thinking for %s", async (modelId, effort) => {
  const model = makeModel(modelId);
  const context: Context = {
    messages: [{ role: "user", content: "hello", timestamp: 0 }],
  };
  const options = { apiKey: "synthetic-api-key", cacheRetention: "none" as const };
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
  const result = await runtime.stream(model, context, options).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(payload).toMatchObject({ model: modelId, max_tokens: model.maxTokens, stream: true });
  if (effort === undefined) {
    expect(payload).not.toHaveProperty("thinking");
    expect(payload).not.toHaveProperty("output_config");
  } else {
    expect(payload).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort },
    });
  }
  expect(model).toStrictEqual(before.model);
  expect(context).toStrictEqual(before.context);
  expect(Object.entries(options)).toStrictEqual(Object.entries(before.options));
});
