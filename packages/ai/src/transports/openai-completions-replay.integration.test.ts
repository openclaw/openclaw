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
    { openRouter: true, required: true, expected: "reasoning_content" },
    { openRouter: true },
    { openRouter: true, field: "reasoning", required: true, expected: "reasoning_content" },
    { openRouter: true, field: "reasoning_text", required: true, expected: "reasoning_content" },
  ])("replays reasoning with %j", async (testCase) => {
    const { field, required, expected, provider, switchModel, openRouter } = testCase;
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    await withServer(
      (_request, response, body) => {
        requests.push(JSON.parse(body));
        const chunks =
          requests.length === 1
            ? [
                ...(field ? [makeCompletionsChunk({ [field]: "Check the forecast." })] : []),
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
          provider: provider ?? (openRouter ? "reflection" : "custom-reasoning"),
          ...(openRouter ? { id: "reflection/beam-1.0-501b-a23b" } : {}),
          baseUrl,
          compat: {
            ...(openRouter ? { thinkingFormat: "openrouter" } : {}),
            ...(required ? { requiresReasoningContentOnAssistantMessages: true } : {}),
          },
        });
        const context: Context = {
          systemPrompt: "Answer weather questions.",
          messages: [{ role: "user", content: "What is the weather?", timestamp: 1 }],
          tools: [{ name: "weather", description: "", parameters: { type: "object" } }],
        };
        const stream =
          mode === "direct" ? streamOpenAICompletions : createOpenAICompletionsTransportStreamFn();
        const options = { apiKey: "synthetic-key", reasoningEffort: "medium" as const };
        const first = await (await stream(model, context, options)).result();
        expect(first.stopReason).toBe("toolUse");
        if (field) {
          expect(first.content).toContainEqual({
            type: "thinking",
            thinking: "Check the forecast.",
            thinkingSignature:
              provider === "opencode-go" && mode === "direct" ? "reasoning_content" : field,
          });
        }
        context.messages.push(
          first,
          makeTextToolResult("call_weather", "weather", "sunny", false, 2),
        );
        const second = await (
          await stream(switchModel ? { ...model, id: "other-model" } : model, context, options)
        ).result();
        expect(second.stopReason).toBe("stop");
        expect(requests).toHaveLength(2);
        expect(requests[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
        expect(requests[1]?.messages.map((message) => message.role)).toEqual([
          "system",
          "user",
          "assistant",
          "tool",
        ]);
        const assistant = requests[1]?.messages[2];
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
        ).toStrictEqual(expected ? { [expected]: field ? "Check the forecast." : "" } : {});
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
