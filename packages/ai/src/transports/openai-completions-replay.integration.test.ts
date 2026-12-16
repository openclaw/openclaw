import { describe, expect, it } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { streamOpenAICompletions } from "../providers/openai-completions.js";
import type { Context } from "../types.js";
import { startSse, withServer, writeSse } from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import {
  makeCompletionsChunk,
  makeCompletionsModel,
  makeCompletionsToolDelta,
} from "./openai-completions.test-support.js";

it.each([false, true])(
  "replays a tool result before a dependent call (name: %s)",
  async (named) => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        const request: (typeof requests)[number] = JSON.parse(body);
        requests.push(request);
        const result = request.messages.find((message) => message.role === "tool");
        const delta = result
          ? makeCompletionsToolDelta("call_fetch", "fetch_value", String(result.content))
          : makeCompletionsToolDelta("call_lookup", "lookup_record_id", '{"name":"amber"}');
        startSse(response);
        writeSse(response, makeCompletionsChunk(delta, "tool_calls"));
        response.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          provider: "custom-local",
          baseUrl,
          compat: { requiresToolResultName: named },
        });
        const context: Context = {
          messages: [{ role: "user", content: "Find amber's value.", timestamp: 1 }],
          tools: ["lookup_record_id", "fetch_value"].map((name) => ({
            name,
            description: "",
            parameters: { type: "object" },
          })),
        };
        const stream = createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key" };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        context.messages.push(
          first,
          makeTextToolResult("call_lookup", "lookup_record_id", '{"id":"rec-41"}', false, 2),
        );
        const second = await (await stream(model, context, options)).result();
        expect(requests).toHaveLength(2);
        expect(requests[1]?.messages.at(-1)).toStrictEqual({
          role: "tool",
          tool_call_id: "call_lookup",
          content: '{"id":"rec-41"}',
          ...(named ? { name: "lookup_record_id" } : {}),
        });
        expect(second.stopReason).toBe("toolUse");
        expect(second.content).toContainEqual({
          type: "toolCall",
          id: "call_fetch",
          name: "fetch_value",
          arguments: { id: "rec-41" },
        });
      },
    );
  },
);

const extraContent = { extra_content: { google: { thought_signature: "SIG-OPAQUE-ABC==" } } };
const providerFields = { provider_specific_fields: { thought_signature: "SIG-OPAQUE-ABC==" } };

it.each([
  { name: "extra_content", received: extraContent, replayed: extraContent },
  { name: "provider_specific_fields", received: providerFields, replayed: providerFields },
  { name: "extra_content after a model switch", received: extraContent, switchModel: true },
])(
  "replays a custom provider's thought signature: $name",
  async ({ received, replayed, switchModel }) => {
    const call = (id: string) => ({
      id,
      type: "function",
      function: { name: "weather", arguments: "{}" },
    });
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        requests.push(JSON.parse(body));
        startSse(response);
        writeSse(
          response,
          requests.length === 1
            ? makeCompletionsChunk(
                {
                  tool_calls: [
                    { index: 0, ...call("call_berlin"), ...received },
                    { index: 1, ...call("call_paris") },
                  ],
                },
                "tool_calls",
              )
            : makeCompletionsChunk({ content: "Sunny." }, "stop"),
        );
        response.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          id: "gemini-3-flash-preview",
          provider: "custom-gateway",
          baseUrl,
        });
        const context: Context = {
          messages: [{ role: "user", content: "Compare the weather.", timestamp: 1 }],
          tools: [{ name: "weather", description: "", parameters: { type: "object" } }],
        };
        const stream = createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key" };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        context.messages.push(
          first,
          makeTextToolResult("call_berlin", "weather", "sunny", false, 2),
          makeTextToolResult("call_paris", "weather", "cloudy", false, 3),
        );
        const second = await (
          await stream(switchModel ? { ...model, id: "other-model" } : model, context, options)
        ).result();
        expect(second.stopReason).toBe("stop");
        expect(
          requests[1]?.messages.find((message) => message.role === "assistant")?.tool_calls,
        ).toStrictEqual([{ ...call("call_berlin"), ...replayed }, call("call_paris")]);
      },
    );
  },
);

describe.each(["managed", "direct"] as const)("%s", (mode) => {
  it("continues after an undeclared tool returns an error without assistant prefill", async () => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        const request = JSON.parse(body) as (typeof requests)[number];
        requests.push(request);
        if (request.messages.at(-1)?.role === "assistant") {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Assistant prefill is unsupported" } }));
          return;
        }
        startSse(response);
        writeSse(
          response,
          requests.length === 1
            ? makeCompletionsChunk(
                makeCompletionsToolDelta("call_missing", "missing_forecast", "{}"),
                "tool_calls",
              )
            : makeCompletionsChunk({ content: "Forecast unavailable." }, "stop"),
        );
        response.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({ baseUrl, reasoning: false });
        const context: Context = {
          messages: [{ role: "user", content: "What is the forecast?", timestamp: 1 }],
          tools: [{ name: "weather", description: "", parameters: { type: "object" } }],
        };
        const stream =
          mode === "direct" ? streamOpenAICompletions : createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key" };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        context.messages.push(
          first,
          makeTextToolResult(
            "call_missing",
            "missing_forecast",
            "Tool missing_forecast not found",
            true,
            2,
          ),
        );
        const original = structuredClone(context);
        const second = await (await stream(model, context, options)).result();
        expect(second.stopReason, second.errorMessage).toBe("stop");
        expect(requests).toHaveLength(2);
        expect(requests[1]?.messages.slice(-2)).toEqual([
          {
            role: "assistant",
            content: "[tool call id=call_missing name=missing_forecast] {}",
          },
          {
            role: "user",
            content: expect.stringContaining("Tool missing_forecast not found"),
          },
        ]);
        expect(context).toEqual(original);
      },
    );
  });

  it.each([
    { field: "reasoning", required: true, expected: "reasoning_content" },
    { field: "reasoning_text", required: true, expected: "reasoning_content" },
    { field: "reasoning", expected: "reasoning" },
    { field: "reasoning_text", expected: "reasoning_text" },
    { field: "reasoning_content", expected: "reasoning_content" },
    { field: "reasoning", provider: "openai", expected: "reasoning" },
    { field: "reasoning", switchModel: true },
    { field: "reasoning", provider: "opencode-go", expected: "reasoning_content" },
  ])("replays reasoning with %j", async ({ field, required, expected, provider, switchModel }) => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        requests.push(JSON.parse(body));
        const chunks =
          requests.length === 1
            ? [
                makeCompletionsChunk({ [field]: "Check the forecast." }),
                makeCompletionsChunk(
                  makeCompletionsToolDelta("call_weather", "weather", "{}"),
                  "tool_calls",
                ),
              ]
            : [makeCompletionsChunk({ content: "Sunny." }, "stop")];
        startSse(response);
        for (const chunk of chunks) {
          writeSse(response, chunk);
        }
        response.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          provider: provider ?? "custom-reasoning",
          baseUrl,
          ...(required ? { compat: { requiresReasoningContentOnAssistantMessages: true } } : {}),
        });
        const context: Context = {
          messages: [{ role: "user", content: "What is the weather?", timestamp: 1 }],
          tools: [{ name: "weather", description: "", parameters: { type: "object" } }],
        };
        const stream =
          mode === "direct" ? streamOpenAICompletions : createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key", reasoningEffort: "medium" as const };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        expect(first.content).toContainEqual({
          type: "thinking",
          thinking: "Check the forecast.",
          thinkingSignature:
            provider === "opencode-go" && mode === "direct" ? "reasoning_content" : field,
        });
        context.messages.push(
          first,
          makeTextToolResult("call_weather", "weather", "sunny", false, 2),
        );
        const second = await (
          await stream(switchModel ? { ...model, id: "other-model" } : model, context, options)
        ).result();
        expect(second.stopReason).toBe("stop");
        expect(requests).toHaveLength(2);
        const assistant = requests[1]?.messages.find((message) => message.role === "assistant");
        expect(assistant).toBeDefined();
        const replayFields = new Set([
          "reasoning",
          "reasoning_text",
          "reasoning_content",
          "reasoning_details",
        ]);
        expect(
          Object.fromEntries(
            Object.entries(assistant ?? {}).filter(([key]) => replayFields.has(key)),
          ),
        ).toStrictEqual(expected ? { [expected]: "Check the forecast." } : {});
      },
    );
  });

  it.each([
    { reasoningText: "Check the forecast.", switchModel: false },
    { reasoningText: undefined, switchModel: false },
    { reasoningText: "Check the forecast.", switchModel: true },
  ])("replays the latest reasoning_opaque with %j", async ({ reasoningText, switchModel }) => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        requests.push(JSON.parse(body));
        const chunks =
          requests.length === 1
            ? [
                ...(reasoningText ? [makeCompletionsChunk({ reasoning_text: reasoningText })] : []),
                makeCompletionsChunk({ reasoning_opaque: "opaque-1" }),
                makeCompletionsChunk({ reasoning_opaque: "" }),
                makeCompletionsChunk({
                  ...makeCompletionsToolDelta("call_weather", "weather", "{}"),
                  reasoning_opaque: "opaque-2",
                }),
                makeCompletionsChunk({}, "tool_calls"),
              ]
            : [makeCompletionsChunk({ content: "Sunny." }, "stop")];
        startSse(response);
        for (const chunk of chunks) {
          writeSse(response, chunk);
        }
        response.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({ provider: "github-copilot", baseUrl });
        const context: Context = {
          messages: [{ role: "user", content: "What is the weather?", timestamp: 1 }],
          tools: [{ name: "weather", description: "", parameters: { type: "object" } }],
        };
        const stream =
          mode === "direct" ? streamOpenAICompletions : createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key", reasoningEffort: "medium" as const };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        expect(first.content.filter((block) => block.type === "text")).toEqual([]);
        expect(first.content.find((block) => block.type === "thinking")).toEqual({
          type: "thinking",
          thinking: reasoningText ?? "",
          thinkingSignature: JSON.stringify({
            reasoning_opaque: "opaque-2",
            ...(reasoningText ? { field: "reasoning_text" } : {}),
          }),
        });
        context.messages.push(
          first,
          makeTextToolResult("call_weather", "weather", "sunny", false, 2),
        );
        await (
          await stream(switchModel ? { ...model, id: "other-model" } : model, context, options)
        ).result();
        const assistant = requests[1]?.messages.find((message) => message.role === "assistant");
        const replayFields = new Set(["reasoning_opaque", "reasoning_text", "content"]);
        expect(
          Object.fromEntries(
            Object.entries(assistant ?? {}).filter(([key]) => replayFields.has(key)),
          ),
        ).toStrictEqual(
          switchModel
            ? { content: "Check the forecast." }
            : {
                content: null,
                reasoning_opaque: "opaque-2",
                ...(reasoningText ? { reasoning_text: reasoningText } : {}),
              },
        );
      },
    );
  });
});
