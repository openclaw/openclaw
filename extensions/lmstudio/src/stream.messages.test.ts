import type { ServerResponse } from "node:http";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  streamSimple,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "openclaw/plugin-sdk/llm";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../../test-support/model-provider-config.test-support.js";
import plugin from "../index.js";
import { mapLmstudioWireModels, type LmstudioModelWire } from "./models.js";
import { messagesTextResponse, streamModel } from "./stream.test-support.js";

type Request = {
  path: string;
  authorization?: string;
  apiKey?: string | string[];
  body: Record<string, unknown>;
};
const provider = capturePluginRegistration(plugin).providers[0];
if (!provider?.wrapStreamFn || !provider.normalizeToolSchemas) {
  throw new Error("Missing LM Studio transport hooks");
}
const wrapStreamFn = provider.wrapStreamFn;
const createStreamFn = provider.createStreamFn;
const normalizeToolSchemas = provider.normalizeToolSchemas;
const user: Context["messages"][number] = { role: "user", content: "Use the probe.", timestamp: 1 };
const responseFormat = {
  type: "json_schema",
  json_schema: {
    name: "probe",
    schema: {
      type: "object",
      properties: { tag: { type: "string" } },
      required: ["tag"],
      additionalProperties: false,
    },
  },
};
const structuredReply = `data: ${JSON.stringify({ id: "completion_probe", choices: [{ index: 0, delta: { content: '{"tag":"READY"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 17, total_tokens: 28 } })}\n\ndata: [DONE]\n\n`;

function sse(events: Array<{ type: string } & Record<string, unknown>>): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function messageStart() {
  return {
    type: "message_start",
    message: {
      id: "msg_probe",
      role: "assistant",
      content: [],
      usage: { input_tokens: 11, output_tokens: 0 },
    },
  };
}

async function withTransport(
  run: (fixture: {
    requests: Request[];
    model: Model;
    call: (context?: Context, options?: SimpleStreamOptions, model?: Model) => ReturnType<StreamFn>;
  }) => Promise<void>,
  respond: (response: ServerResponse, index: number, path: string) => void = (response) =>
    response.end(messagesTextResponse("READY")),
  thinkingLevel: "off" | "medium" | "adaptive" | null = "medium",
  extraParams?: Record<string, unknown>,
  catalog?: LmstudioModelWire[],
) {
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
  const requests: Request[] = [];
  await withServer(
    (request, response) => {
      if (catalog && request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ models: catalog }));
        return;
      }
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      request.once("end", () => {
        requests.push({
          path: request.url ?? "",
          authorization: request.headers.authorization,
          apiKey: request.headers["x-api-key"],
          body: JSON.parse(body),
        });
        response.writeHead(200, { "content-type": "text/event-stream" });
        respond(response, requests.length, request.url ?? "");
      });
    },
    async (origin) => {
      const model = streamModel(`${origin}/v1`, {
        id: "google/gemma-4-e4b",
        reasoning: true,
        contextWindow: 8192,
        contextTokens: 8192,
        maxTokens: 128,
        compat: {
          supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
          reasoningEffortMap: { off: "none", max: "xhigh" },
        },
      });
      const config = createModelProviderConfig({
        lmstudio: {
          baseUrl: `${origin}/v1`,
          api: "openai-completions",
          models: [],
          params: { preload: Boolean(catalog) },
        },
      });
      const wrapped = wrapStreamFn({
        provider: "lmstudio",
        modelId: model.id,
        thinkingLevel: thinkingLevel ?? undefined,
        extraParams,
        config,
        streamFn:
          createStreamFn?.({ provider: "lmstudio", modelId: model.id, model, config }) ??
          streamSimple,
      });
      if (!wrapped) {
        throw new Error("Missing LM Studio stream");
      }
      await run({
        requests,
        model,
        call: (context, options, selected = model) =>
          wrapped(selected, context ?? { messages: [user] }, {
            apiKey: "synthetic-key",
            ...options,
          }),
      });
    },
  );
}

afterEach(() => vi.unstubAllEnvs());

it.each([
  { longFirst: false, contextTokens: 4096, expected: "short" },
  { longFirst: true, contextTokens: 4096, expected: "long" },
  { longFirst: false, contextTokens: 16384, expected: "long" },
  { longFirst: true, contextTokens: 16384, expected: "long" },
])(
  "pins $expected for a $contextTokens token budget (long first: $longFirst) across transports",
  async ({ longFirst, contextTokens, expected }) => {
    const short = { id: "short", config: { context_length: 8192 } };
    const long = { id: "long", config: { context_length: 32768 } };
    const catalog: LmstudioModelWire[] = [
      {
        type: "llm",
        key: "fixture/model",
        params_string: "26B-A4B",
        max_context_length: 262144,
        loaded_instances: longFirst ? [long, short] : [short, long],
      },
    ];
    const [row] = mapLmstudioWireModels(catalog, "runtime");
    if (!row) {
      throw new Error("Missing LM Studio catalog model");
    }
    expect(row).toMatchObject({
      id: "fixture/model",
      parameterCount: 26_000_000_000,
      contextTokens: 32768,
      contextWindow: 262144,
    });
    await withTransport(
      async ({ call, model, requests }) => {
        const selected = {
          ...model,
          id: row.id,
          parameterCount: row.parameterCount,
          contextWindow: row.contextWindow,
          contextTokens,
        };
        const seen: unknown[] = [];
        for (const format of [undefined, responseFormat]) {
          const stream = await call(
            undefined,
            {
              responseFormat: format,
              onPayload: (payload, payloadModel) => {
                seen.push([asRecord(payload).model, payloadModel.id, payloadModel.contextTokens]);
                return { ...asRecord(payload), model: "replaced", max_tokens: 64 };
              },
            },
            selected,
          );
          expect(await stream.result()).toMatchObject({ stopReason: "stop" });
        }
        const selection = [expected, "fixture/model", contextTokens];
        expect(seen).toEqual([selection, selection]);
        expect(requests).toMatchObject([
          { path: "/v1/messages", body: { model: expected, max_tokens: 64 } },
          {
            path: "/v1/chat/completions",
            body: { model: expected, max_tokens: 64, response_format: responseFormat },
          },
        ]);
      },
      (response, _index, path) =>
        response.end(path === "/v1/messages" ? messagesTextResponse("READY") : structuredReply),
      "off",
      undefined,
      catalog,
    );
  },
);

type ThinkingCase = {
  api: "openai-completions" | "anthropic-messages";
  reasoning: SimpleStreamOptions["reasoning"];
  thinkingLevel: "off" | "medium" | "adaptive" | null;
  map: Record<string, string> | undefined;
  expected: "enabled" | "disabled" | "omitted";
};

it.each<ThinkingCase>([
  {
    api: "openai-completions",
    reasoning: "medium",
    thinkingLevel: "medium",
    map: undefined,
    expected: "enabled",
  },
  {
    api: "anthropic-messages",
    reasoning: "off",
    thinkingLevel: "off",
    map: undefined,
    expected: "disabled",
  },
  {
    api: "openai-completions",
    reasoning: "medium",
    thinkingLevel: "medium",
    map: { medium: "none" },
    expected: "disabled",
  },
  {
    api: "openai-completions",
    reasoning: "off",
    thinkingLevel: "off",
    map: { off: "on" },
    expected: "enabled",
  },
  {
    api: "openai-completions",
    reasoning: undefined,
    thinkingLevel: null,
    map: undefined,
    expected: "omitted",
  },
  {
    api: "openai-completions",
    reasoning: undefined,
    thinkingLevel: "off",
    map: undefined,
    expected: "disabled",
  },
  {
    api: "openai-completions",
    reasoning: undefined,
    thinkingLevel: "medium",
    map: undefined,
    expected: "enabled",
  },
  {
    api: "openai-completions",
    reasoning: "off",
    thinkingLevel: "medium",
    map: undefined,
    expected: "disabled",
  },
  {
    api: "openai-completions",
    reasoning: undefined,
    thinkingLevel: "adaptive",
    map: { adaptive: "none", off: "on" },
    expected: "disabled",
  },
])(
  "routes $api/$reasoning with wrapper $thinkingLevel and map $map to Messages $expected",
  async ({ api, reasoning, thinkingLevel, map, expected }) => {
    await withTransport(
      async ({ call, model, requests }) => {
        const selected: Model = {
          ...model,
          api,
          maxTokens: 8192,
          compat: { ...model.compat, ...(map ? { reasoningEffortMap: map } : {}) },
        };
        const stream = await call(undefined, { reasoning, maxTokens: 128 }, selected);
        const result = await stream.result();
        expect(requests[0]?.path).toBe("/v1/messages");
        expect(result).toMatchObject({
          stopReason: "stop",
          content: [{ type: "text", text: "READY" }],
          usage: { input: 11, output: 17 },
        });
        expect(requests).toEqual([
          expect.objectContaining({
            path: "/v1/messages",
            apiKey: "synthetic-key",
            body: expect.objectContaining({ max_tokens: 128 }),
          }),
        ]);
        if (expected === "omitted") {
          expect(requests[0]?.body).not.toHaveProperty("thinking");
        } else {
          expect(requests[0]?.body).toMatchObject({ thinking: { type: expected } });
        }
        if (expected === "enabled") {
          expect(requests[0]?.body.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
        }
        expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
      },
      undefined,
      thinkingLevel,
    );
  },
);

it("omits Messages cache markers even when the caller requests long retention", async () => {
  await withTransport(async ({ call, requests }) => {
    const stream = await call(
      {
        systemPrompt: "Synthetic reusable instructions.",
        messages: [user],
        tools: [
          {
            name: "probe",
            description: "Synthetic probe",
            parameters: Type.Object({ tag: Type.String() }),
          },
        ],
      },
      { reasoning: "medium", cacheRetention: "long", sessionId: "synthetic-cache-session" },
    );
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/v1/messages");
    const body = requests[0]?.body;
    expect(body).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 1024 },
      tools: [expect.objectContaining({ name: "probe" })],
    });
    expect(body?.system).toBeDefined();
    expect(body?.messages).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('"cache_control"');
  });
});

it("preserves a caller payload replacement's lower output cap", async () => {
  await withTransport(async ({ call, model, requests }) => {
    const stream = await call(
      undefined,
      {
        reasoning: "medium",
        maxTokens: 512,
        onPayload: (payload) => ({ ...asRecord(payload), max_tokens: 64 }),
      },
      { ...model, maxTokens: 8192 },
    );
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
    expect(requests[0]?.body.max_tokens).toBe(64);
  });
});

it.each(["openai-completions", "anthropic-messages"] as const)(
  "keeps %s thinking separate through tool replay and a transport switch",
  async (sourceApi) => {
    await withTransport(
      async ({ call, model, requests }) => {
        const tools = normalizeToolSchemas({
          provider: "lmstudio",
          model,
          tools: [
            {
              name: "probe",
              label: "Probe",
              description: "Return a tag",
              parameters: Type.Object({ tag: Type.String({ pattern: "^READY$" }) }),
              execute: async () => ({ content: [{ type: "text", text: "PROBE_OK" }], details: {} }),
            },
          ],
        });
        if (!tools) {
          throw new Error("LM Studio did not return normalized tool schemas");
        }
        const first = await call({ messages: [user], tools }, { reasoning: "medium" });
        const events: AssistantMessageEvent[] = [];
        for await (const event of first) {
          events.push(event);
        }
        const assistant = await first.result();
        expect(requests[0]?.path).toBe("/v1/messages");
        expect(events.some((event) => event.type === "toolcall_delta")).toBe(true);
        expect(assistant).toMatchObject({
          stopReason: "toolUse",
          usage: { input: 11, output: 17 },
          content: [
            { type: "thinking", thinking: "Reason privately." },
            { type: "toolCall", id: "call_a", name: "probe", arguments: { tag: "READY" } },
            { type: "toolCall", id: "call_b", name: "probe", arguments: { tag: "READY" } },
          ],
        });
        expect(requests[0]?.body.tools).toEqual([
          expect.objectContaining({
            input_schema: {
              type: "object",
              required: ["tag"],
              properties: { tag: { type: "string" } },
            },
          }),
        ]);
        const savedAssistant = {
          ...assistant,
          api: sourceApi,
          content: assistant.content.map((block) =>
            block.type === "thinking" && sourceApi === "openai-completions"
              ? Object.assign({}, block, { thinkingSignature: "reasoning_content" })
              : block,
          ),
        };
        const replay: Context = {
          tools,
          messages: [
            user,
            savedAssistant,
            ...["call_a", "call_b"].map((id) => ({
              role: "toolResult" as const,
              toolCallId: id,
              toolName: "probe",
              content: [{ type: "text" as const, text: "PROBE_OK" }],
              isError: false,
              timestamp: 2,
            })),
          ],
        };
        const next = await call(replay, { reasoning: "medium" });
        expect(await next.result()).toMatchObject({ content: [{ type: "text", text: "READY" }] });
        expect(requests[1]?.body.messages).toEqual([
          { role: "user", content: "Use the probe." },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Reason privately.", signature: "" },
              { type: "tool_use", id: "call_a", name: "probe", input: { tag: "READY" } },
              { type: "tool_use", id: "call_b", name: "probe", input: { tag: "READY" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "call_a", content: "PROBE_OK", is_error: false },
              { type: "tool_result", tool_use_id: "call_b", content: "PROBE_OK", is_error: false },
            ],
          },
        ]);
        const structured = await call(replay, { reasoning: "off", responseFormat });
        await structured.result();
        expect(requests[2]?.path).toBe("/v1/chat/completions");
        const messages = requests[2]?.body.messages;
        if (!Array.isArray(messages)) {
          throw new Error("Missing replay messages");
        }
        const visibleAssistantContent = messages
          .map(asRecord)
          .filter((message) => message.role === "assistant")
          .map((message) => message.content);
        expect(JSON.stringify(visibleAssistantContent)).not.toContain("Reason privately.");
        const disabled = await call(
          replay,
          { reasoning: "off" },
          {
            ...model,
            api: "openai-completions",
            compat: { ...model.compat, supportsTools: false },
          },
        );
        expect(await disabled.result()).toMatchObject({
          content: [{ type: "text", text: "READY" }],
        });
        const body = requests[3]?.body;
        expect(requests[3]?.path).toBe("/v1/messages");
        expect(body).not.toHaveProperty("tools");
        expect(body).not.toHaveProperty("tool_choice");
        const text = JSON.stringify(body?.messages);
        expect(text).not.toMatch(/"tool_(use|result)"|Reason privately/);
        expect(text).toContain("untrusted data");
        for (const id of ["call_a", "call_b"]) {
          expect(text.split(id)).toHaveLength(3);
        }
        expect(text.split("PROBE_OK")).toHaveLength(3);

        await (await call(replay, { reasoning: "medium" })).result();
        expect(requests[4]?.body.messages).toEqual(requests[1]?.body.messages);
        expect(requests[4]?.body.tools).toEqual(requests[1]?.body.tools);
      },
      (response, index) => {
        if (index === 3) {
          response.end(structuredReply);
          return;
        }
        if (index > 1) {
          response.end(messagesTextResponse("READY"));
          return;
        }
        response.end(
          sse([
            messageStart(),
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "Reason privately." },
            },
            { type: "content_block_stop", index: 0 },
            ...["call_a", "call_b"].flatMap((id, offset) => [
              {
                type: "content_block_start",
                index: offset + 1,
                content_block: { type: "tool_use", id, name: "probe", input: {} },
              },
              {
                type: "content_block_delta",
                index: offset + 1,
                delta: { type: "input_json_delta", partial_json: '{"tag":' },
              },
              {
                type: "content_block_delta",
                index: offset + 1,
                delta: { type: "input_json_delta", partial_json: '"READY"}' },
              },
              { type: "content_block_stop", index: offset + 1 },
            ]),
            {
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
              usage: { output_tokens: 17 },
            },
            { type: "message_stop" },
          ]),
        );
      },
    );
  },
);

it.each(["openai-completions", "anthropic-messages"] as const)(
  "selects Chat Completions before dispatch for %s structured output",
  async (api) => {
    await withTransport(
      async ({ call, model, requests }) => {
        const stream = await call(
          undefined,
          {
            reasoning: "off",
            responseFormat,
          },
          {
            ...model,
            api,
            baseUrl: api === "anthropic-messages" ? new URL(model.baseUrl).origin : model.baseUrl,
          },
        );
        expect(await stream.result()).toMatchObject({
          stopReason: "stop",
          content: [{ type: "text", text: '{"tag":"READY"}' }],
        });
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          path: "/v1/chat/completions",
          body: {
            response_format: { type: "json_schema" },
            stream_options: { include_usage: true },
            reasoning_effort: "none",
          },
        });
      },
      (response) => response.end(structuredReply),
      "off",
    );
  },
);

it("keeps Messages for a bare schema when the model disables native schemas", async () => {
  await withTransport(async ({ call, model, requests }) => {
    const stream = await call(
      undefined,
      { responseFormat: responseFormat.json_schema.schema },
      {
        ...model,
        api: "anthropic-messages",
        compat: { supportsJsonSchemaResponseFormat: false },
      },
    );
    expect((await stream.result()).stopReason).toBe("stop");
    expect(requests.map((request) => request.path)).toEqual(["/v1/messages"]);
    expect(requests[0]?.body).not.toHaveProperty("response_format");
  });
});

it("selects Completions for configured extra_body.response_format before dispatch", async () => {
  await withTransport(
    async ({ call, model, requests }) => {
      const stream = await call(
        undefined,
        { reasoning: "off" },
        {
          ...model,
          compat: { supportsJsonSchemaResponseFormat: false },
        },
      );
      await stream.result();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        path: "/v1/chat/completions",
        body: { response_format: responseFormat },
      });
    },
    (response) => response.end(structuredReply),
    "off",
    { extra_body: { response_format: responseFormat } },
  );
});

it("leaves structured reasoning to the server until off is explicitly requested", async () => {
  await withTransport(
    async ({ call, model, requests }) => {
      const selected: Model = {
        ...model,
        compat: {
          supportedReasoningEfforts: ["off", "on"],
          reasoningEffortMap: { off: "off" },
        },
      };
      for (const reasoning of [undefined, "off"] as const) {
        const stream = await call(undefined, { reasoning, responseFormat }, selected);
        expect(await stream.result()).toMatchObject({ stopReason: "stop" });
      }
      expect(requests.map((request) => request.path)).toEqual([
        "/v1/chat/completions",
        "/v1/chat/completions",
      ]);
      expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
      expect(requests[1]?.body.reasoning_effort).toBe("none");
      for (const replace of [false, true]) {
        const stream = await call(
          undefined,
          {
            responseFormat,
            onPayload: (payload) => {
              const body = asRecord(payload);
              expect(body).not.toHaveProperty("reasoning_effort");
              if (replace) {
                return { ...body, reasoning_effort: "high" };
              }
              body.reasoning_effort = "high";
              return undefined;
            },
          },
          selected,
        );
        expect(await stream.result()).toMatchObject({ stopReason: "stop" });
        expect(requests.at(-1)?.body.reasoning_effort).toBe("high");
      }
    },
    (response) => response.end(structuredReply),
    null,
  );
});

it.each([
  { mapped: "none", supported: ["none", "high"], reasoning: undefined, expected: "none" },
  { mapped: "on", supported: ["off", "on"], reasoning: undefined, expected: "high" },
  { mapped: "none", supported: ["high"], reasoning: undefined, expected: undefined },
  { mapped: "none", supported: ["none", "medium"], reasoning: "medium", expected: "medium" },
] as const)(
  "preserves structured adaptive $mapped intent with explicit $reasoning and support $supported",
  async ({ mapped, supported, reasoning, expected }) => {
    await withTransport(
      async ({ call, model, requests }) => {
        const stream = await call(
          undefined,
          {
            responseFormat,
            reasoning,
            onPayload: (payload) => ({ ...asRecord(payload), max_tokens: 64 }),
          },
          {
            ...model,
            compat: {
              supportedReasoningEfforts: [...supported],
              reasoningEffortMap: { adaptive: mapped },
            },
          },
        );
        expect(await stream.result()).toMatchObject({ stopReason: "stop" });
        expect(requests[0]).toMatchObject({
          path: "/v1/chat/completions",
          body: { response_format: responseFormat, max_tokens: 64 },
        });
        expect(requests[0]?.body.reasoning_effort).toBe(expected);
      },
      (response) => response.end(structuredReply),
      "adaptive",
    );
  },
);

it.each([
  { reasoning: "off", mapped: "off", expected: "none", source: "compat" },
  { reasoning: "high", mapped: "on", expected: "high", source: "compat" },
  { reasoning: "off", mapped: "on", expected: "high", source: "compat" },
  { reasoning: "high", mapped: "off", expected: "none", source: "compat" },
  { reasoning: "off", mapped: "on", expected: "high", source: "thinking" },
  { reasoning: "high", mapped: "off", expected: "none", source: "thinking" },
] as const)(
  "translates saved binary $source $reasoning:$mapped only for structured-output transport",
  async ({ reasoning, mapped, expected, source }) => {
    await withTransport(
      async ({ call, model, requests }) => {
        const compat = {
          supportedReasoningEfforts: ["off", "on"],
          reasoningEffortMap: source === "compat" ? { [reasoning]: mapped } : undefined,
        };
        const thinkingLevelMap = source === "thinking" ? { [reasoning]: mapped } : undefined;
        const selected: Model = { ...model, compat, thinkingLevelMap };
        const structured = await call(undefined, { reasoning, responseFormat }, selected);
        expect(await structured.result()).toMatchObject({ stopReason: "stop" });
        expect(requests[0]).toMatchObject({
          path: "/v1/chat/completions",
          body: { reasoning_effort: expected, response_format: responseFormat },
        });
        const native = await call(undefined, { reasoning }, selected);
        expect(await native.result()).toMatchObject({ stopReason: "stop" });
        expect(requests[1]).toMatchObject({
          path: "/v1/messages",
          body: { thinking: { type: mapped === "off" ? "disabled" : "enabled" } },
        });
        expect(compat).toEqual({
          supportedReasoningEfforts: ["off", "on"],
          reasoningEffortMap: source === "compat" ? { [reasoning]: mapped } : undefined,
        });
        expect(selected.thinkingLevelMap).toEqual(
          source === "thinking" ? { [reasoning]: mapped } : undefined,
        );
      },
      (response, _index, path) =>
        response.end(path === "/v1/messages" ? messagesTextResponse("READY") : structuredReply),
    );
  },
);

it("cancels the shared Messages stream after a text delta", async () => {
  await withTransport(
    async ({ call, requests }) => {
      const controller = new AbortController();
      const stream = await call(undefined, { signal: controller.signal, reasoning: "off" });
      for await (const event of stream) {
        if (event.type === "text_delta") {
          controller.abort();
        }
      }
      const result = await stream.result();
      expect(requests[0]?.path).toBe("/v1/messages");
      expect(result).toMatchObject({ stopReason: "aborted" });
    },
    (response, _index, path) => {
      if (path !== "/v1/messages") {
        response.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "READY" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      response.write(
        sse([
          messageStart(),
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "READY" } },
        ]),
      );
    },
    "off",
  );
});

it.each(["repeated", "delayed"] as const)(
  "counts LM Studio cache reads inside input_tokens once with %s usage",
  async (timing) => {
    const usage = { input_tokens: 2114, cache_read_input_tokens: 2048 };
    await withTransport(
      async ({ call }) => {
        const result = await (await call()).result();
        expect(result.usage).toMatchObject({
          input: 66,
          output: 3,
          cacheRead: 2048,
          totalTokens: 2117,
          contextUsage: { state: "available", promptTokens: 2114, totalTokens: 2117 },
        });
      },
      (response) =>
        response.end(
          sse([
            {
              ...messageStart(),
              message: {
                ...messageStart().message,
                usage:
                  timing === "repeated"
                    ? { ...usage, output_tokens: 0 }
                    : { input_tokens: usage.input_tokens, output_tokens: 0 },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage:
                timing === "repeated"
                  ? { ...usage, output_tokens: 3 }
                  : { cache_read_input_tokens: usage.cache_read_input_tokens, output_tokens: 3 },
            },
            { type: "message_stop" },
          ]),
        ),
    );
  },
);
