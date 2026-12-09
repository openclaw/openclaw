import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { Context } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildQaCacheContinuity,
  cacheEvidenceHash,
  createTempDirHarness,
  qaCacheObservationSchema,
  stageQaCacheObserver,
  type QaCacheObservation,
} from "../../../../extensions/qa-lab/test-api.js";
import { prepareOpenAISdkSseResponse } from "../../../../src/agents/provider-transport-sse.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { modelRequestBodyState } from "./model-request-body.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { normalizeOpenAIResponsesFunctionCallId } from "./openai-responses-tool-call-id-shape.js";

const dirs = createTempDirHarness();
const host = getAiTransportHost();
const observer = channel("openclaw.provider.responses");
const observations: Record<string, unknown>[] = [];
const receive = (event: unknown) => {
  if (isRecord(event)) {
    observations.push(event);
  }
};
const usage = {
  input_tokens: 100,
  output_tokens: 5,
  total_tokens: 105,
  input_tokens_details: { cached_tokens: 90 },
};
afterEach(async () => {
  observer.unsubscribe(receive);
  observations.length = 0;
  cleanupSessionResources();
  configureAiTransportHost(host);
  vi.unstubAllGlobals();
  await dirs.cleanup();
});

function observe(fetch: typeof globalThis.fetch) {
  vi.stubGlobal("fetch", vi.fn(fetch));
  configureAiTransportHost({ buildModelFetch: () => globalThis.fetch });
  observer.subscribe(receive);
}

it.each(["incomplete", "error"])(
  "observes SDK-final bytes and canonical full replay: %s",
  async (change) => {
    const sent: Record<string, unknown>[] = [];
    const call = {
      type: "function_call",
      id: "fc_original",
      call_id: "call",
      name: "probe",
      status: "completed",
      arguments: '{"value":1}',
    };
    const partial = {
      ...call,
      id: "fc_partial",
      call_id: "partial",
      status: "incomplete",
      arguments: "{",
    };
    const terminal = {
      type: "response.incomplete",
      response: {
        id: "first-response",
        status: "incomplete",
        output: [{ type: "web_search_call", id: "search", status: "completed" }, call, partial],
        incomplete_details: { reason: "max_output_tokens" },
        usage,
      },
    };
    observe(async (_input, init) => {
      sent.push(await fixtures.requestBody(init));
      return fixtures.sseResponse(
        sent.length === 1
          ? [
              { type: "response.output_item.done", output_index: 1, item: call },
              ...(change === "error"
                ? [
                    {
                      type: "response.output_item.added",
                      output_index: 2,
                      item: { ...partial, arguments: "", status: "in_progress" },
                    },
                  ]
                : []),
              terminal,
            ]
          : [fixtures.completedResponse("second-response", [], { usage })],
      );
    });
    const model = fixtures.createModel();
    const context = fixtures.createContext("stable private instructions");
    const originalContext = structuredClone(context);
    const onPayload = vi.fn(() => undefined);
    const options = {
      apiKey: "observer-secret",
      sessionId: "host-session",
      transport: "sse" as const,
      headers: { "content-encoding": "zstd" },
      onPayload,
    };
    Object.assign(modelRequestBodyState(options), {
      enabled: true,
      hasFinalPolicy: true,
      encode: async (payload: unknown, finalize?: (payload: unknown) => unknown) => ({
        body: zstdCompressSync(JSON.stringify(finalize ? finalize(payload) : payload)),
        stream: true,
      }),
    });
    const run = createOpenAIResponsesTransportStreamFn();
    const first = await (await run(model, context, options)).result();
    expect(context).toEqual(originalContext);
    expect(first.usage).toMatchObject({ input: 10, output: 5, cacheRead: 90, totalTokens: 105 });
    const request = observations.find((event) => event.kind === "request");
    expect(request).toMatchObject({
      runtime: "openclaw",
      sessionId: "host-session",
      body: JSON.stringify(sent[0]),
    });
    expect(sent[0]?.instructions).toBe("stable private instructions");
    expect(observations.find((event) => event.kind === "response")?.body).toBe(
      JSON.stringify(terminal),
    );
    const projection = observations.find(
      (event) => event.kind === "replay" && event.id === request?.id,
    );
    if (typeof projection?.body !== "string") {
      throw new Error("Missing canonical replay evidence");
    }
    const projected: unknown = JSON.parse(projection.body);
    expect(JSON.stringify(observations)).not.toContain("observer-secret");
    if (change === "error") {
      expect(first.stopReason).toBe("error");
      expect(projected).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(onPayload).toHaveBeenCalledTimes(1);
      return;
    }
    expect(projected).toEqual([
      { type: "function_call", call_id: "call", name: "probe", arguments: '{"value":1}' },
    ]);
    const replay = structuredClone(first);
    const replayCall = replay.content.find((block) => block.type === "toolCall");
    if (!replayCall || !Array.isArray(projected)) {
      throw new Error("Missing normalized tool call");
    }
    const next: Context = {
      ...context,
      messages: [
        ...context.messages,
        replay,
        {
          role: "toolResult",
          toolCallId: replayCall.id,
          toolName: replayCall.name,
          content: [{ type: "text", text: "done" }],
          isError: false,
          timestamp: 2,
        },
        fixtures.userMessage("continue", 3),
      ],
    };
    await (await run(model, next, options)).result();
    expect(sent).toHaveLength(2);
    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(sent[1]).not.toHaveProperty("previous_response_id");
    const priorInput = sent[0]?.input;
    const prefix = [...(Array.isArray(priorInput) ? priorInput : []), ...projected];
    const input = sent[1]?.input;
    expect(Array.isArray(input)).toBe(true);
    const actual = Array.isArray(input) ? input.slice(0, prefix.length) : undefined;
    expect(actual).toEqual(prefix);
    expect(observations.filter((event) => event.kind === "response")).toHaveLength(2);
  },
);

it("does not settle an unknown continuation failure", async () => {
  const sent: Record<string, unknown>[] = [];
  observe(async (_input, init) => {
    sent.push(await fixtures.requestBody(init));
    return sent.length === 2
      ? new Response(
          JSON.stringify({
            error: {
              code: "server_error",
              message: "Synthetic rejection",
              type: "invalid_request_error",
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        )
      : fixtures.sseResponse([
          fixtures.completedResponse(
            "response-" + sent.length,
            [fixtures.outputMessage("answer")],
            { usage },
          ),
        ]);
  });
  const onPayload = vi.fn((payload: unknown) => {
    if (!isRecord(payload)) {
      throw new Error("Missing request");
    }
    return { ...payload, store: true };
  });
  const sessionId = "rejection-session";
  const stream = createOpenAIResponsesTransportStreamFn();
  const run = async (context: Context) => {
    const options = {
      apiKey: "rejection-secret",
      sessionId,
      transport: "sse" as const,
      onPayload,
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
    };
    return (await stream(fixtures.createModel(), context, options)).result();
  };
  const user = fixtures.userMessage("first");
  const first = await run({ messages: [user] });
  const second = await run({ messages: [user, first, fixtures.userMessage("next", 2)] });
  expect(sent[1]).toMatchObject({ previous_response_id: "response-1" });
  expect(second.stopReason).toBe("error");
  expect(sent).toHaveLength(2);
  expect(onPayload).toHaveBeenCalledTimes(2);
  const rejectedId = observations.filter((entry) => entry.kind === "request")[1]?.id;
  expect(observations.filter((entry) => entry.kind === "rejected")).toEqual([]);
  const receipts = observations.filter((entry) => entry.kind === "response");
  expect(receipts).toHaveLength(1);
  expect(receipts.some((entry) => entry.id === rejectedId)).toBe(false);
  expect(JSON.stringify(observations)).not.toContain("rejection-secret");
});

it("settles supported unary Responses through the guarded stream adapter", async () => {
  const body = {
    object: "response",
    id: "unary",
    status: "completed",
    output: [fixtures.outputMessage("answer")],
    usage,
  };
  observe(async () =>
    prepareOpenAISdkSseResponse(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
      { sanitize: true, synthesizeJsonAsSse: true },
    ),
  );
  const result = await (
    await createOpenAIResponsesTransportStreamFn()(
      fixtures.createModel(),
      fixtures.createContext("stable"),
      { apiKey: "test", transport: "sse", sessionId: "unary" },
    )
  ).result();
  expect(result.stopReason).toBe("stop");
  expect(result.usage).toMatchObject({ input: 10, output: 5, cacheRead: 90, totalTokens: 105 });
  expect(observations.find((e) => e.kind === "response")?.body).toBe(JSON.stringify(body));
});

it.each([2, 3])(
  "scores real SDK normalized continuation and rejected full replay without hiding rewrites (request %i)",
  async (rejectedAt) => {
    const dir = await dirs.makeTempDir("sdk-cache-proof-");
    const recorder: { startQaCacheObserver: (file: string) => () => void } = await import(
      await stageQaCacheObserver(dir)
    );
    const file = path.join(dir, "wire.jsonl");
    const stop = recorder.startQaCacheObserver(file);
    try {
      const sent: Record<string, unknown>[] = [];
      const rawCall = {
        type: "function_call",
        id: "fc_original",
        call_id: "functions.gateway:0",
        name: "gateway",
        arguments: "{}",
        status: "completed",
      };
      observe(async (_input, init) => {
        sent.push(await fixtures.requestBody(init));
        return sent.length === rejectedAt
          ? new Response(
              JSON.stringify({
                error: {
                  code: "previous_response_not_found",
                  message: "expired",
                  type: "invalid_request_error",
                },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            )
          : fixtures.sseResponse([
              fixtures.completedResponse(
                "r" + sent.length,
                sent.length === 1
                  ? [rawCall]
                  : [fixtures.outputMessage("answer", "msg_" + sent.length)],
                {
                  usage: {
                    input_tokens: 100,
                    output_tokens: 5,
                    total_tokens: 105,
                    input_tokens_details: { cached_tokens: 90 },
                  },
                },
              ),
            ]);
      });
      const run = createOpenAIResponsesTransportStreamFn();
      const onPayload = vi.fn((payload: unknown) => {
        if (!isRecord(payload)) {
          throw new Error("missing payload");
        }
        return {
          ...payload,
          store: true,
          input: Array.isArray(payload.input)
            ? payload.input.map((item) =>
                isRecord(item) && item.type === "function_call_output"
                  ? { ...item, output: "prepared result" }
                  : item,
              )
            : payload.input,
        };
      });
      const sessionId = "session";
      const model = fixtures.createModel({
        provider: "omniroute",
        baseUrl: "https://gateway.example/v1",
        compat: { supportsResponsesContinuation: true },
      });
      const invoke = async (context: Context) => {
        const options = {
          apiKey: "test",
          transport: "sse" as const,
          sessionId,
          onPayload,
          [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
        };
        return (await run(model, context, options)).result();
      };
      const context: Context = { messages: [fixtures.userMessage("first")] };
      const first = await invoke(context);
      const call = first.content.find((b) => b.type === "toolCall");
      if (!call) {
        throw new Error("missing tool call");
      }
      const replayCall = { ...call, id: normalizeOpenAIResponsesFunctionCallId(call.id) };
      expect(replayCall.id).not.toBe(call.id);
      context.messages.push(
        { ...first, content: [replayCall] },
        {
          role: "toolResult",
          toolCallId: replayCall.id,
          toolName: "gateway",
          content: [{ type: "text", text: "done" }],
          isError: false,
          timestamp: 2,
        },
      );
      const second = await invoke(context);
      expect(sent[1]).toMatchObject({
        previous_response_id: "r1",
        input: [
          { type: "function_call_output", call_id: rawCall.call_id, output: "prepared result" },
        ],
      });
      context.messages.push(second, fixtures.userMessage("next", 3));
      expect((await invoke(context)).stopReason).toBe("stop");
      expect(sent).toHaveLength(4);
      expect(onPayload).toHaveBeenCalledTimes(4);
      expect(sent[rejectedAt - 1]).toHaveProperty("previous_response_id", "r" + (rejectedAt - 1));
      expect(sent[rejectedAt]).not.toHaveProperty("previous_response_id");
      const captured = (await fs.readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => qaCacheObservationSchema.parse(JSON.parse(line)));
      const check = (values: QaCacheObservation[]) =>
        buildQaCacheContinuity({
          observations: values,
          sessionHashes: [cacheEvidenceHash(sessionId)],
          runtime: "openclaw",
          expectedUsage: {
            inputTokens: 30,
            outputTokens: 15,
            totalTokens: 315,
            cacheRead: 270,
            cacheWrite: 0,
          },
        });
      expect(check(captured)).toEqual({ comparisons: 2, evidenceComplete: true, failures: [] });
      const fallback = captured.filter((e) => e.kind === "request")[rejectedAt];
      const fallbackRequest = sent[rejectedAt];
      if (!fallback || !Array.isArray(fallbackRequest?.input)) {
        throw new Error("Missing final full replay request");
      }
      fallback.input[2] = cacheEvidenceHash({ ...fallbackRequest.input[2], output: "rewritten" });
      expect(check(captured).failures).toEqual(["Previous provider history was rewritten."]);
    } finally {
      stop();
    }
  },
);
