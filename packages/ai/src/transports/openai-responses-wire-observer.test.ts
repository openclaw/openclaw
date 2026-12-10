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
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "./openai-responses-client.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { normalizeOpenAIResponsesFunctionCallId } from "./openai-responses-tool-call-id-shape.js";

const dirs = createTempDirHarness();
const host = getAiTransportHost();
const observer = channel("openclaw.provider.responses");
const events: Record<string, unknown>[] = [];
const receive = (event: unknown) => {
  if (isRecord(event)) {
    events.push(event);
  }
};
const usage = {
  input_tokens: 100,
  output_tokens: 5,
  total_tokens: 105,
  input_tokens_details: { cached_tokens: 90 },
};
let stopRecording: (() => void) | undefined;

afterEach(async () => {
  stopRecording?.();
  stopRecording = undefined;
  observer.unsubscribe(receive);
  events.length = 0;
  cleanupSessionResources();
  configureAiTransportHost(host);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await dirs.cleanup();
});

async function capture(reply: (request: number) => Response | Promise<Response>) {
  const dir = await dirs.makeTempDir("sdk-cache-proof-");
  const recorder: { startQaCacheObserver: (file: string) => () => void } = await import(
    await stageQaCacheObserver(dir)
  );
  const file = path.join(dir, "wire.jsonl");
  stopRecording = recorder.startQaCacheObserver(file);
  const sent: Record<string, unknown>[] = [],
    urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      urls.push(input instanceof Request ? input.url : String(input));
      sent.push(await fixtures.requestBody(init));
      return reply(sent.length);
    }),
  );
  configureAiTransportHost({ buildModelFetch: () => globalThis.fetch });
  observer.subscribe(receive);
  return {
    sent,
    urls,
    read: async () =>
      (await fs.readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => qaCacheObservationSchema.parse(JSON.parse(line))),
  };
}

const score = (observations: QaCacheObservation[], billed: number, runtime = "openclaw") =>
  buildQaCacheContinuity({
    observations,
    sessionHashes: [cacheEvidenceHash("session")],
    runtime,
    expectedUsage: {
      inputTokens: billed * 10,
      outputTokens: billed * 5,
      totalTokens: billed * 105,
      cacheRead: billed * 90,
      cacheWrite: 0,
    },
  });

async function invoke(
  context: Context,
  options: Parameters<ReturnType<typeof createOpenAIResponsesTransportStreamFn>>[2] = {},
  model = fixtures.createModel<"openai-responses" | "azure-openai-responses">(),
) {
  const prepared = {
    apiKey: "observer-secret",
    sessionId: "session",
    transport: "sse" as const,
    [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session"),
    ...options,
  };
  if (options.headers?.["content-encoding"] === "zstd") {
    Object.assign(modelRequestBodyState(prepared), {
      enabled: true,
      hasFinalPolicy: true,
      encode: async (payload: unknown, finalize?: (payload: unknown) => unknown) => ({
        body: zstdCompressSync(JSON.stringify(finalize ? finalize(payload) : payload)),
        stream: true,
      }),
    });
  }
  const run =
    model.api === "azure-openai-responses"
      ? createAzureOpenAIResponsesTransportStreamFn()
      : createOpenAIResponsesTransportStreamFn();
  return (await run(model, context, prepared)).result();
}

it.each(["rejected", "incomplete", "partial-error", "unknown"] as const)(
  "scores compressed SDK replay at the production boundary (%s)",
  async (mode) => {
    const fullReplay = mode === "incomplete" || mode === "partial-error";
    const call = {
      type: "function_call",
      id: "fc_original",
      call_id: fullReplay ? "call" : "functions.gateway:0",
      name: "gateway",
      arguments: "{}",
      status: "completed",
    };
    const partial = {
      ...call,
      id: "fc_partial",
      call_id: "partial",
      arguments: "{",
      status: "incomplete",
    };
    const terminal = {
      type: fullReplay ? "response.incomplete" : "response.completed",
      response: {
        id: "r1",
        status: fullReplay ? "incomplete" : "completed",
        output: [
          { type: "web_search_call", id: "search", status: "completed" },
          call,
          ...(fullReplay ? [partial] : []),
        ],
        ...(fullReplay ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        usage,
      },
    };
    const c = await capture((n) => {
      if ((mode === "rejected" && [2, 5].includes(n)) || (mode === "unknown" && n === 2)) {
        return Response.json(
          {
            error: {
              code: mode === "unknown" ? "server_error" : "previous_response_not_found",
              message: "synthetic rejection",
              type: "invalid_request_error",
            },
          },
          { status: mode === "unknown" ? 500 : 400 },
        );
      }
      return fixtures.sseResponse(
        n === 1
          ? [
              { type: "response.output_item.done", output_index: 1, item: call },
              ...(mode === "partial-error"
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
          : [
              fixtures.completedResponse("r" + n, [fixtures.outputMessage("answer", "msg_" + n)], {
                usage,
              }),
            ],
      );
    });
    let rewrite = false;
    const onPayload = vi.fn((payload: unknown) => {
      if (!isRecord(payload)) {
        throw new Error("Missing payload");
      }
      return {
        ...payload,
        store: !fullReplay,
        input: Array.isArray(payload.input)
          ? payload.input.map((item) =>
              isRecord(item) && item.type === "function_call_output"
                ? { ...item, output: rewrite ? "rewritten" : "prepared result" }
                : item,
            )
          : payload.input,
      };
    });
    const model = fullReplay
      ? fixtures.createModel()
      : fixtures.createModel({
          provider: "omniroute",
          baseUrl: "https://gateway.example/v1",
          compat: { supportsResponsesContinuation: true },
        });
    const options = { onPayload, headers: { "content-encoding": "zstd" } };
    const context: Context = {
      systemPrompt: "stable private instructions",
      messages: [fixtures.userMessage("first")],
    };
    const untouched = structuredClone(context);
    const first = await invoke(context, options, model);
    expect(context).toEqual(untouched);
    expect(first.usage).toMatchObject({ input: 10, output: 5, cacheRead: 90, totalTokens: 105 });
    expect(events.find((e) => e.kind === "request")?.body).toBe(JSON.stringify(c.sent[0]));
    if (fullReplay) {
      expect(c.sent[0]?.instructions).toBe(context.systemPrompt);
    } else {
      expect(c.sent[0]).not.toHaveProperty("instructions");
      expect(c.sent[0]?.input).toContainEqual(
        fixtures.inputMessage("stable private instructions", "developer"),
      );
    }
    expect(events.find((e) => e.kind === "response")?.body).toBe(JSON.stringify(terminal));
    const projection = events.find((e) => e.kind === "replay");
    if (typeof projection?.body !== "string") {
      throw new Error("Missing replay");
    }
    expect(JSON.stringify(events)).not.toContain("observer-secret");
    if (mode === "partial-error") {
      expect(first.stopReason).toBe("error");
      expect(JSON.parse(projection.body)).toEqual([]);
      expect(c.sent).toHaveLength(1);
      expect(onPayload).toHaveBeenCalledTimes(1);
      return;
    }
    const tool = first.content.find((block) => block.type === "toolCall");
    if (!tool) {
      throw new Error("Missing tool call");
    }
    const replay = {
      ...tool,
      id: fullReplay ? tool.id : normalizeOpenAIResponsesFunctionCallId(tool.id),
    };
    if (!fullReplay) {
      expect(replay.id).not.toBe(tool.id);
    }
    context.messages.push(
      { ...first, content: [replay] },
      {
        role: "toolResult",
        toolCallId: replay.id,
        toolName: "gateway",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 2,
      },
    );
    const second = await invoke(context, options, model);
    if (mode === "unknown") {
      expect(second.stopReason).toBe("error");
      expect(c.sent).toHaveLength(2);
      expect(c.sent[1]).toHaveProperty("previous_response_id", "r1");
      expect(events.filter((e) => e.kind === "rejected")).toEqual([]);
      expect(events.filter((e) => e.kind === "response")).toHaveLength(1);
      expect(score(await c.read(), 1).evidenceComplete).toBe(false);
    } else if (mode === "incomplete") {
      expect(JSON.parse(projection.body)).toEqual([
        { type: "function_call", call_id: "call", name: "gateway", arguments: "{}" },
      ]);
      expect(c.sent[1]).not.toHaveProperty("previous_response_id");
      const captured = await c.read();
      expect(score(captured, 2)).toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
      const native = captured.map((e) =>
        e.kind === "request" ? Object.assign({}, e, { runtime: "codex" as const }) : e,
      );
      expect(score(native, 2, "codex").failures).toEqual([
        "Previous provider history was rewritten.",
      ]);
    } else {
      expect(c.sent[1]).toMatchObject({
        previous_response_id: "r1",
        input: [{ type: "function_call_output", call_id: call.call_id, output: "prepared result" }],
      });
      context.messages.push(second, fixtures.userMessage("next", 3));
      const third = await invoke(context, options, model);
      context.messages.push(third, fixtures.userMessage("last", 4));
      const fourth = await invoke(context, options, model);
      context.messages.push(fourth, fixtures.userMessage("rewrite control", 5));
      expect(c.sent).toHaveLength(6);
      for (const rejected of [1, 4]) {
        expect(c.sent[rejected]).toHaveProperty("previous_response_id");
        expect(c.sent[rejected + 1]).not.toHaveProperty("previous_response_id");
      }
      expect(score(await c.read(), 4)).toEqual({
        comparisons: 3,
        evidenceComplete: true,
        failures: [],
      });
      const fifth = await invoke(context, options, model);
      expect(score(await c.read(), 5).failures).toEqual([]);
      context.messages.push(fifth, fixtures.userMessage("rewrite now", 6));
      rewrite = true;
      await invoke(context, options, model);
      const input = c.sent.at(-1)?.input;
      expect(
        Array.isArray(input) &&
          input.some(
            (item) =>
              isRecord(item) && item.type === "function_call_output" && item.output === "rewritten",
          ),
      ).toBe(true);
      expect(score(await c.read(), 6).failures).toEqual([
        "Previous provider history was rewritten.",
      ]);
    }
    expect(onPayload).toHaveBeenCalledTimes(c.sent.length);
  },
);

it("settles supported unary Responses through the guarded stream adapter", async () => {
  const body = {
    object: "response",
    id: "unary",
    status: "completed",
    output: [fixtures.outputMessage("answer")],
    usage,
  };
  const c = await capture(() =>
    prepareOpenAISdkSseResponse(Response.json(body), { sanitize: true, synthesizeJsonAsSse: true }),
  );
  const result = await invoke(fixtures.createContext("stable"));
  expect(result.stopReason).toBe("stop");
  expect(result.usage).toMatchObject({ input: 10, output: 5, cacheRead: 90, totalTokens: 105 });
  expect(events.find((e) => e.kind === "response")?.body).toBe(JSON.stringify(body));
  expect(score(await c.read(), 1).evidenceComplete).toBe(true);
});

it.each(["tier", "empty-hosted", "query"] as const)(
  "qualifies real SDK retry, replay and requested-route evidence (%s)",
  async (kind) => {
    const c = await capture((n) =>
      kind === "tier" && n <= 2
        ? (() => {
            const error = {
              type: "invalid_request_error",
              param: "service_tier",
              message: "Invalid service_tier argument",
            };
            return n === 1
              ? Response.json({ error }, { status: 400 })
              : fixtures.sseResponse([
                  { type: "response.failed", response: { id: "rejected", error, output: [] } },
                ]);
          })()
        : fixtures.sseResponse([
            fixtures.completedResponse(
              "r" + n,
              kind === "empty-hosted" && n === 1
                ? [{ type: "web_search_call", id: "search", status: "completed" }]
                : [],
              { usage },
            ),
          ]),
    );
    const model = fixtures.createModel<"openai-responses" | "azure-openai-responses">(
      kind === "query"
        ? {
            api: "azure-openai-responses",
            provider: "azure",
            baseUrl: "https://synthetic.openai.azure.com",
          }
        : {},
    );
    const context: Context = {
      messages: kind === "empty-hosted" ? [] : [fixtures.userMessage("retained")],
    };
    for (const version of kind === "query"
      ? ["private-version-a", "private-version-a", "private-version-b"]
      : ["", ""]) {
      if (version) {
        vi.stubEnv("AZURE_OPENAI_API_VERSION", version);
      }
      const result = await invoke(
        context,
        kind === "tier"
          ? {
              onPayload: (payload: unknown) => {
                if (!isRecord(payload)) {
                  throw new Error("Missing payload");
                }
                return { ...payload, service_tier: c.sent.length ? "default" : "ultrafast" };
              },
            }
          : {},
        model,
      );
      expect(result.stopReason).toBe("stop");
    }
    const captured = await c.read();
    expect(score(captured, kind === "query" ? 3 : 2)).toEqual({
      comparisons: kind === "empty-hosted" ? 0 : kind === "query" ? 2 : 1,
      evidenceComplete: true,
      failures: kind === "query" ? ["Cache affinity changed."] : [],
    });
    if (kind === "tier") {
      expect(c.sent.map((body) => body.service_tier)).toEqual([
        "ultrafast",
        "priority",
        "default",
        "default",
      ]);
      expect(captured.filter((e) => e.kind === "rejected")).toHaveLength(2);
    }
    if (kind === "query") {
      expect(c.urls.map((url) => new URL(url).searchParams.get("api-version"))).toEqual([
        "private-version-a",
        "private-version-a",
        "private-version-b",
      ]);
      const requests = captured.filter((e) => e.kind === "request");
      expect(requests[0]?.affinity).toBe(requests[1]?.affinity);
      expect(requests[1]?.affinity).not.toBe(requests[2]?.affinity);
      expect(JSON.stringify(events)).not.toContain("private-version");
      expect(JSON.stringify(captured)).not.toContain("observer-secret");
    }
  },
);
