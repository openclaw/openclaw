import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import {
  COLD_RUNNER_HTTP_TEST_TIMEOUT_MS,
  expectOpenAITransportRequestPolicy,
} from "../../../../test/helpers/openai-transport-request-policy.js";
import type { OpenAICompletionsOptions } from "../provider-options.js";
import { streamSimpleOpenAICompletions } from "../providers/openai-completions.js";
import type { SimpleStreamOptions } from "../types.js";
import { modelRequestBodyState, serializeModelRequestBody } from "./model-request-body.js";
import {
  collectStream,
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

const toolCalls = [
  { name: "weather", arguments: { city: "Vienna" } },
  { name: "time", arguments: { zone: "UTC" } },
];

describe("openai completions transport requests", () => {
  describe.each([true, false])("tool arguments (streaming=%s)", (streaming) => {
    const malformedArguments = {
      errorCode: "malformed_tool_call_arguments",
      errorMessage: expect.stringContaining("malformed JSON arguments"),
    };
    it.each([
      { label: "object", args: { path: "MEMORY.md" }, error: undefined },
      { label: "empty object", args: {}, error: undefined },
      { label: "number", args: 42, error: malformedArguments },
      { label: "array", args: ["MEMORY.md"], error: malformedArguments },
      { label: "null", args: null, error: malformedArguments },
      { label: "boolean", args: true, error: malformedArguments },
      // {"path":""} takes 11 bytes; each é takes two UTF-8 bytes.
      {
        label: "object at byte limit",
        args: { path: "é".repeat(127_994) + "a" },
        error: undefined,
      },
      {
        label: "object above byte limit",
        args: { path: "é".repeat(127_994) + "aa" },
        error: {
          errorCode: "oversized_tool_call_arguments",
          errorMessage: "Exceeded tool-call argument buffer limit",
        },
      },
    ])("normalizes $label arguments at the response boundary", async ({ args, error }) => {
      let requests = 0;
      await withServer(
        (_req, res) => {
          requests += 1;
          const toolCall = {
            id: "call_proof1",
            type: "function",
            function: { name: "read", arguments: args },
          };
          if (streaming) {
            startSse(res);
            writeSse(res, makeCompletionsChunk({ tool_calls: [{ index: 0, ...toolCall }] }));
            writeSse(res, makeCompletionsChunk({}, "tool_calls"));
            res.end("data: [DONE]\n\n");
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "chatcmpl-proof",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: null, tool_calls: [toolCall] },
                    finish_reason: "tool_calls",
                  },
                ],
              }),
            );
          }
        },
        async (baseUrl) => {
          for (const createStream of [
            createOpenAICompletionsTransportStreamFn(),
            streamSimpleOpenAICompletions,
          ]) {
            const options: SimpleStreamOptions & Pick<OpenAICompletionsOptions, "streaming"> = {
              apiKey: "test-key",
              streaming,
            };
            const { result, events } = await collectStream(
              createStream(
                makeCompletionsModel({ baseUrl }),
                replyContext("read MEMORY.md"),
                options,
              ),
            );
            if (error) {
              expect(result).toMatchObject({ stopReason: "error", ...error });
              expect(result.content).toEqual([]);
              expect(events.some((event) => event.type === "toolcall_end")).toBe(false);
            } else {
              expect(result.stopReason).toBe("toolUse");
              expect(result.content).toEqual([
                { type: "toolCall", id: "call_proof1", name: "read", arguments: args },
              ]);
              expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(1);
            }
          }
        },
      );
      expect(requests).toBe(2);
    });
  });

  describe("null-arguments continuation over HTTP", () => {
    const malformedArguments = {
      errorCode: "malformed_tool_call_arguments",
      errorMessage: expect.stringContaining("malformed JSON arguments"),
    };
    it.each(["openai-completions-transport", "openai-completions-simple"] as const)(
      "runs a call that opens with null and continues as an object (%s)",
      async (entry) => {
        await withServer(
          (_req, res) => {
            startSse(res);
            writeSse(
              res,
              makeCompletionsChunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_proof1",
                    type: "function",
                    function: { name: "read", arguments: null },
                  },
                ],
              }),
            );
            writeSse(
              res,
              makeCompletionsChunk({
                tool_calls: [{ index: 0, function: { arguments: { path: "MEMORY.md" } } }],
              }),
            );
            writeSse(res, makeCompletionsChunk({}, "tool_calls"));
            res.end("data: [DONE]\n\n");
          },
          async (baseUrl) => {
            const createStream =
              entry === "openai-completions-transport"
                ? createOpenAICompletionsTransportStreamFn()
                : streamSimpleOpenAICompletions;
            const { result, events } = await collectStream(
              createStream(makeCompletionsModel({ baseUrl }), replyContext("read MEMORY.md"), {
                apiKey: "test-key",
              }),
            );
            expect(result.stopReason).toBe("toolUse");
            expect(result.content).toEqual([
              {
                type: "toolCall",
                id: "call_proof1",
                name: "read",
                arguments: { path: "MEMORY.md" },
              },
            ]);
            expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(1);
          },
        );
      },
    );

    it("keeps the typed rejection when a null-only call ends on a clean [DONE]", async () => {
      await withServer(
        (_req, res) => {
          startSse(res);
          writeSse(
            res,
            makeCompletionsChunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_proof1",
                  type: "function",
                  function: { name: "read", arguments: null },
                },
              ],
            }),
          );
          res.end("data: [DONE]\n\n");
        },
        async (baseUrl) => {
          const { result, events } = await collectStream(
            createOpenAICompletionsTransportStreamFn()(
              makeCompletionsModel({ baseUrl }),
              replyContext("read MEMORY.md"),
              { apiKey: "test-key" },
            ),
          );
          expect(result).toMatchObject({ stopReason: "error", ...malformedArguments });
          expect(result.content).toEqual([]);
          expect(events.some((event) => event.type === "toolcall_end")).toBe(false);
        },
      );
    });
  });

  it(
    "honors turn timeout and pinned SDK retries over real completions HTTP",
    () =>
      expectOpenAITransportRequestPolicy({
        api: "openai-completions" as const,
        provider: "openai",
        createStream: createOpenAICompletionsTransportStreamFn,
      }),
    COLD_RUNNER_HTTP_TEST_TIMEOUT_MS,
  );
  it("preserves OpenAI-compatible error metadata on failed chat requests", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "x-request-id": "req_error_metadata",
        });
        res.end(
          JSON.stringify({
            error: {
              message: "Quota exceeded for api_key=sk-secret1234567890abcd",
              type: "rate_limit_error",
              code: "insufficient_quota",
            },
          }),
        );
      },
      async (baseUrl) => {
        const { terminal } = await collectStream(
          createOpenAICompletionsTransportStreamFn()(
            makeCompletionsModel({ id: "gpt-5.4-mini", baseUrl }),
            replyContext(),
            { apiKey: "test-key" },
          ),
        );
        const errorPayload = terminal?.type === "error" ? terminal.error : undefined;

        expect(errorPayload).toMatchObject({
          stopReason: "error",
          errorCode: "insufficient_quota",
          errorType: "rate_limit_error",
        });
        expect(String(errorPayload?.errorBody)).toContain("Quota exceeded");
        expect(String(errorPayload?.errorBody)).not.toContain("sk-secret1234567890abcd");
      },
    );
  });

  it.each(["mutate", "replace", "encode"] as const)(
    "omits opted-out tools after %s for managed and simple calls",
    async (patch) => {
      const requests: Record<string, unknown>[] = [];
      await withServer(
        (_req, res, body) => {
          requests.push(JSON.parse(body));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-text",
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
            }),
          );
        },
        async (baseUrl) => {
          const model = makeCompletionsModel({
            baseUrl,
            provider: "custom",
            compat: { supportsTools: false },
          });
          const tool = {
            name: "read",
            description: "Read one file",
            parameters: { type: "object" as const },
          };
          const controls = {
            tools: [{ type: "function", function: { name: tool.name } }],
            tool_choice: "required",
            parallel_tool_calls: true,
            tool_stream: true,
            functions: [{ name: tool.name }],
            function_call: "auto",
          };
          for (const createStream of [
            createOpenAICompletionsTransportStreamFn(),
            streamSimpleOpenAICompletions,
          ]) {
            const options: SimpleStreamOptions &
              Pick<OpenAICompletionsOptions, "streaming" | "toolChoice"> & {
                openclawCodeModeToolSurface: boolean;
              } = {
              apiKey: "test-key",
              streaming: false,
              toolChoice: "required",
              openclawCodeModeToolSurface: patch === "replace",
              onPayload: async (payload) => {
                assert(isRecord(payload));
                expect(payload).not.toHaveProperty("tools");
                expect(payload).not.toHaveProperty("tool_choice");
                if (patch === "replace") {
                  return Object.freeze({ ...payload, ...controls });
                }
                if (patch === "mutate") {
                  Object.assign(payload, controls);
                }
                return undefined;
              },
            };
            if (patch === "encode") {
              modelRequestBodyState(options).encode = async (value, finalize) => {
                assert(isRecord(value));
                const next = { ...value, ...controls };
                return serializeModelRequestBody(finalize ? finalize(next) : next);
              };
            }
            const { result } = await collectStream(
              createStream(model, { ...replyContext(), tools: [tool] }, options),
            );
            expect(result.stopReason).toBe("stop");
          }
          expect(requests).toHaveLength(2);
          for (const body of requests) {
            expect(body).toMatchObject({ model: model.id, stream: false });
            expect(body.messages).toContainEqual(expect.objectContaining({ role: "user" }));
            for (const key of Object.keys(controls)) {
              expect(body).not.toHaveProperty(key);
            }
          }
        },
      );
    },
    COLD_RUNNER_HTTP_TEST_TIMEOUT_MS,
  );

  it.each(["managed", "direct"] as const)(
    "preserves JSON completions and honors streaming controls (%s)",
    async (mode) => {
      let request: Record<string, unknown> | undefined;
      let includeTools = false;
      let oversized = false;
      let releaseBody: (() => void) | undefined;
      await withServer(
        (_req, res, body) => {
          request = JSON.parse(body) as Record<string, unknown>;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          const responseBody = oversized
            ? " ".repeat(16 * 1024 * 1024 + 1)
            : JSON.stringify({
                id: "chatcmpl-json-fallback",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      reasoning_content: "Need a direct answer.",
                      content: "live-ok",
                      tool_calls: includeTools
                        ? toolCalls.map(({ name, arguments: args }) => ({
                            id: `call_${name}`,
                            type: "function",
                            function: { name, arguments: JSON.stringify(args) },
                          }))
                        : undefined,
                    },
                    finish_reason: includeTools ? "tool_calls" : "stop",
                  },
                ],
                usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
              });
          if (request.stream === false) {
            releaseBody = () => res.end(responseBody);
            res.flushHeaders();
          } else {
            releaseBody = undefined;
            res.end(responseBody);
          }
        },
        async (baseUrl) => {
          const model = makeCompletionsModel({
            id: "moonshotai/kimi-k2.6",
            provider: "openrouter",
            baseUrl,
            compat: { supportsReasoningEffort: true },
          });
          const createStream =
            mode === "managed"
              ? createOpenAICompletionsTransportStreamFn()
              : streamSimpleOpenAICompletions;
          const options: SimpleStreamOptions & Pick<OpenAICompletionsOptions, "streaming"> = {
            apiKey: "test-key",
            reasoning: "high",
            onResponse: () => releaseBody?.(),
          };
          for (const [param, option, expected, tools] of [
            [undefined, undefined, true, false],
            [false, undefined, false, false],
            [undefined, false, false, true],
            [false, true, true, true],
          ] as const) {
            includeTools = tools;
            options.streaming = option;
            const stream = await createStream(
              { ...model, params: { streaming: param } },
              replyContext("Reply live-ok"),
              options,
            );
            const { result: final, events } = await collectStream(stream);
            const eventTypes = events.map((event) => event.type);
            expect(request?.stream).toBe(expected);
            if (expected) {
              expect(request?.stream_options).toEqual({ include_usage: true });
            } else {
              expect(request).not.toHaveProperty("stream_options");
            }
            expect(eventTypes).toContain("text_delta");
            expect(eventTypes).toContain("thinking_delta");
            expect(eventTypes[0]).toBe("start");
            expect(eventTypes.at(-1)).toBe("done");
            expect(final).toMatchObject({
              responseId: "chatcmpl-json-fallback",
              stopReason: includeTools ? "toolUse" : "stop",
              usage: { input: 2, output: 3, totalTokens: 5 },
            });
            expect(final.content).toMatchObject([
              {
                type: "thinking",
                thinking: "Need a direct answer.",
                thinkingSignature: "reasoning_content",
              },
              { type: "text", text: "live-ok" },
              ...(includeTools
                ? toolCalls.map(({ name, arguments: args }) => ({
                    type: "toolCall",
                    id: `call_${name}`,
                    name,
                    arguments: args,
                  }))
                : []),
            ]);
            expect(eventTypes.filter((type) => type === "toolcall_end")).toHaveLength(
              includeTools ? 2 : 0,
            );
          }
          oversized = true;
          options.streaming = false;
          const oversizedStream = await createStream(
            model,
            { messages: replyContext().messages },
            options,
          );
          expect(await oversizedStream.result()).toMatchObject({
            stopReason: "error",
            errorMessage: expect.stringContaining("JSON response exceeds 16777216 bytes"),
          });
        },
      );
    },
  );
});
