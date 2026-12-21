import { expect, it } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { streamSimpleOpenAICompletions } from "../providers/openai-completions.js";
import type { Context, SimpleStreamOptions } from "../types.js";
import { createZeroUsage } from "../usage.test-support.js";
import {
  collectStream,
  replyContext,
  withServer,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsModel } from "./openai-completions.test-support.js";

async function send(
  options: SimpleStreamOptions,
  usage: Record<string, unknown>,
  finishReason = "stop",
  compat: Record<string, unknown> = {},
  context: Context = replyContext(),
  modelOverrides: Record<string, unknown> = {},
) {
  let request: Record<string, unknown> = {};
  let result: Awaited<ReturnType<typeof collectStream>>["result"] | undefined;
  await withServer(
    (_req, res, body) => {
      request = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-prewarm",
          choices: [
            { index: 0, message: { role: "assistant", content: "A" }, finish_reason: finishReason },
          ],
          usage,
        }),
      );
    },
    async (baseUrl) => {
      const model = makeCompletionsModel({
        id: "anthropic/claude-sonnet-4.6",
        provider: "openrouter",
        baseUrl,
        compat,
        ...modelOverrides,
      });
      ({ result } = await collectStream(
        createOpenAICompletionsTransportStreamFn()(model, context, {
          apiKey: "test-key",
          ...options,
          streaming: false,
        } as SimpleStreamOptions),
      ));
    },
  );
  if (!result) {
    throw new Error("the stream produced no result");
  }
  return { request, result };
}

const readUsage = {
  prompt_tokens: 1000,
  completion_tokens: 1,
  total_tokens: 1001,
  prompt_tokens_details: { cached_tokens: 990 },
};

it("sends a local prefix warm-up only through the managed Chat Completions fetch and drops its reply", async () => {
  const options = { apiKey: "test-key", localPrefixWarmup: true, streaming: false } as const;
  const tool = {
    name: "count",
    description: "Count",
    parameters: { type: "object", properties: {} },
  };
  const context = { ...replyContext(), tools: [tool] } as Context;
  const unmanaged = makeCompletionsModel({ baseUrl: "http://127.0.0.1:9/v1" });
  const direct = await collectStream(streamSimpleOpenAICompletions(unmanaged, context, options));
  expect(direct.result.errorMessage).toBe("A local prefix warm-up needs the managed transport");
  const host = getAiTransportHost();
  const sent: unknown[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: (_model, _timeout, fetchOptions) => async (input, init) => {
      sent.push(new Request(input, init).url, fetchOptions);
      const call = { id: "call-1", type: "function", function: { name: "count", arguments: "{}" } };
      const message = { role: "assistant", content: "A", tool_calls: [call] };
      return Response.json({ choices: [{ index: 0, message }], usage: readUsage });
    },
  });
  try {
    const native = makeCompletionsModel({ reasoning: true });
    const stream = createOpenAICompletionsTransportStreamFn()(native, context, options);
    const { events, result } = await collectStream(stream);
    expect(result).toMatchObject({ content: [], stopReason: "stop" });
    expect(events.map((event) => event.type)).toEqual(["start", "done"]);
  } finally {
    configureAiTransportHost(host);
  }
  expect(sent).toEqual([
    "https://api.openai.com/v1/chat/completions",
    expect.objectContaining({ localPrefixWarmup: true }),
  ]);
});

it("prewarms with a one-token output cap, also over a cap replayed by onPayload", async () => {
  const { request, result } = await send(
    {
      cachePrewarm: true,
      maxTokens: 4096,
      onPayload: (payload) => ({ ...(payload as object), max_tokens: 8192 }),
    },
    readUsage,
    "length",
  );

  expect(request.max_tokens).toBe(1);
  expect(request.max_completion_tokens ?? 1).toBe(1);
  // The cap is the point of a prewarm, not a truncated answer.
  expect(result.stopReason).toBe("stop");
  expect(result.usage.cacheRead).toBe(990);
});

it("keeps a truncated ordinary reply a length stop", async () => {
  const { request, result } = await send({ maxTokens: 4096 }, readUsage, "length");

  expect(request.max_tokens ?? request.max_completion_tokens).toBe(4096);
  expect(result.stopReason).toBe("length");
});

it.each([
  ["short", undefined, { cacheWrite5m: 600 }],
  ["long", { ttl: "1h" }, { cacheWrite1h: 600 }],
] as const)(
  "labels the cache write with the %s lifetime its Anthropic markers asked for",
  async (cacheRetention, ttl, tier) => {
    const { request, result } = await send(
      { cacheRetention },
      {
        prompt_tokens: 1000,
        completion_tokens: 1,
        total_tokens: 1001,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 600 },
      },
      "stop",
      { cacheControlFormat: "anthropic", supportsLongCacheRetention: true },
    );

    expect(JSON.stringify(request)).toContain(JSON.stringify({ type: "ephemeral", ...ttl }));
    expect(result.usage).toMatchObject({ cacheWrite: 600, ...tier });
  },
);

it("keeps the cache checkpoint off the prewarm's placeholder, where the next turn reads", async () => {
  const context: Context = {
    systemPrompt: "system",
    messages: [
      { role: "user", content: "history", timestamp: 0 },
      {
        role: "assistant",
        content: [{ type: "text", text: "noted" }],
        api: "openai-completions",
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4.6",
        usage: createZeroUsage(),
        stopReason: "stop",
        timestamp: 1,
      },
      { role: "user", content: ".", timestamp: 2 },
    ],
    tools: [],
  } as Context;
  const marked = (request: Record<string, unknown>) =>
    (request.messages as Array<{ role: string; content: unknown }>)
      .filter((message) => JSON.stringify(message.content).includes("cache_control"))
      .map((message) => message.role);
  const anthropicCompat = { cacheControlFormat: "anthropic" };
  // Without thinking: an Anthropic-format prewarm of a thinking request is refused.
  const noThinking = { reasoning: false };

  const ordinary = await send({}, readUsage, "stop", anthropicCompat, context, noThinking);
  const prewarm = await send(
    { cachePrewarm: true },
    readUsage,
    "stop",
    anthropicCompat,
    context,
    noThinking,
  );

  expect(marked(ordinary.request).at(-1)).toBe("user");
  expect(JSON.stringify((ordinary.request.messages as unknown[]).at(-1))).toContain(
    "cache_control",
  );
  expect(JSON.stringify((prewarm.request.messages as unknown[]).at(-1))).not.toContain(
    "cache_control",
  );
  expect(JSON.stringify((prewarm.request.messages as unknown[]).at(1))).toContain("cache_control");

  // The ping's runtime-context carrier follows the placeholder; the placeholder still opts out.
  const withCarrier = await send(
    { cachePrewarm: true },
    readUsage,
    "stop",
    anthropicCompat,
    {
      ...context,
      messages: [
        ...context.messages,
        {
          role: "user",
          content: "OpenClaw runtime context",
          runtimeContextCarrier: true,
          cacheCheckpoint: false,
          timestamp: 3,
        },
      ],
    } as Context,
    noThinking,
  );
  const sent = withCarrier.request.messages as unknown[];
  expect(JSON.stringify(sent.at(-1))).not.toContain("cache_control");
  expect(JSON.stringify(sent.at(-2))).not.toContain("cache_control");
  expect(JSON.stringify(sent.at(1))).toContain("cache_control");
});

it.each([[{ effort: "medium" }], [{ max_tokens: 1024 }], [{ enabled: true }]])(
  "refuses an Anthropic-format prewarm of a thinking request (%j) before sending",
  async (reasoning) => {
    let sent = false;
    await withServer(
      (_req, res) => {
        sent = true;
        res.writeHead(500).end();
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          id: "anthropic/claude-sonnet-4.6",
          provider: "openrouter",
          baseUrl,
          compat: { cacheControlFormat: "anthropic" },
        });
        const { result } = await collectStream(
          createOpenAICompletionsTransportStreamFn()(model, replyContext(), {
            apiKey: "test-key",
            cachePrewarm: true,
            streaming: false,
            onPayload: (payload) => ({ ...(payload as object), reasoning }),
          } as SimpleStreamOptions),
        );
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toContain("not available with budget thinking");
      },
    );
    expect(sent).toBe(false);
  },
);

// A one-token read cannot hold a forced tool call or a structured answer, on any route.
it.each([
  ["a required tool call", { tool_choice: "required" }, "a forced tool choice"],
  [
    "a named tool call",
    { tool_choice: { type: "function", function: { name: "read" } } },
    "a forced tool choice",
  ],
  ["a JSON schema answer", { response_format: { type: "json_schema" } }, "structured output"],
  ["a JSON object answer", { response_format: { type: "json_object" } }, "structured output"],
])("refuses a prewarm of %s before sending", async (_label, extra, reason) => {
  let sent = false;
  await withServer(
    (_req, res) => {
      sent = true;
      res.writeHead(500).end();
    },
    async (baseUrl) => {
      const model = makeCompletionsModel({
        id: "kimi-k2.6",
        provider: "moonshot",
        baseUrl,
      });
      const { result } = await collectStream(
        createOpenAICompletionsTransportStreamFn()(model, replyContext(), {
          apiKey: "test-key",
          cachePrewarm: true,
          streaming: false,
          onPayload: (payload) => ({ ...(payload as object), ...extra }),
        } as SimpleStreamOptions),
      );
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain(`not available with ${reason}`);
    },
  );
  expect(sent).toBe(false);
});
