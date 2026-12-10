import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { Context, SimpleStreamOptions } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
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
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { isToolChoiceCacheNeutral } from "../utils/prompt-cache-stability.js";
import { modelRequestBodyState } from "./model-request-body.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "./openai-responses-client.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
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
const completeEvidence = { evidenceComplete: true, failures: [] };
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
  options: SimpleStreamOptions & Pick<OpenAIResponsesOptions, "replayResponsesItemIds"> = {},
  model = fixtures.createModel<"openai-responses" | "azure-openai-responses">(),
  encode?: (payload: unknown) => unknown,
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
        body: zstdCompressSync(
          JSON.stringify(
            encode
              ? encode(finalize ? finalize(payload) : payload)
              : finalize
                ? finalize(payload)
                : payload,
          ),
        ),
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

it.each([
  "rejected",
  "incomplete",
  "partial-error",
  "unknown",
  "reasoning-rewrite",
  "wire-rewrite",
] as const)("scores compressed SDK replay at the production boundary (%s)", async (mode) => {
  const fullReplay = mode === "incomplete" || mode === "partial-error";
  const reasoning = {
    type: "reasoning",
    id: "rs_accepted",
    summary: [],
    encrypted_content: "accepted-ciphertext-A",
  };
  const changedReasoning = mode === "reasoning-rewrite";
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
        ...(changedReasoning ? [reasoning] : []),
        { type: "web_search_call", id: "search", status: "completed" },
        call,
        ...(fullReplay ? [partial] : []),
      ],
      ...(fullReplay ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
      usage,
    },
  };
  let encodedRequests = 0;
  const c = await capture((n) => {
    if (
      (mode === "rejected" && [2, 5].includes(n)) ||
      ((mode === "unknown" || changedReasoning || mode === "wire-rewrite") && n === 2)
    ) {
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
            ...(changedReasoning
              ? [{ type: "response.output_item.done", output_index: 0, item: reasoning }]
              : []),
            {
              type: "response.output_item.done",
              output_index: changedReasoning ? 2 : 1,
              item: call,
            },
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
  const encode =
    mode === "wire-rewrite"
      ? (payload: unknown) => {
          if (!isRecord(payload) || !Array.isArray(payload.input)) {
            throw new Error("Missing input");
          }
          encodedRequests++;
          return {
            ...payload,
            input: payload.input.map((item) =>
              isRecord(item) && item.role === "user" && encodedRequests === 1
                ? { ...item, content: [{ type: "input_text", text: "actually accepted user" }] }
                : item,
            ),
          };
        }
      : undefined;
  const untouched = structuredClone(context);
  const first = await invoke(context, options, model, encode);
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
  const projection = JSON.parse(String(events.find((e) => e.kind === "replay")?.body));
  expect(JSON.stringify(events)).not.toContain("observer-secret");
  if (mode === "partial-error") {
    expect(first.stopReason).toBe("error");
    expect(projection).toEqual([]);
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
  const content = changedReasoning
    ? first.content
        .filter((block) => block.type === "thinking")
        .map((block) =>
          Object.assign({}, block, {
            thinkingSignature: JSON.stringify({
              ...JSON.parse(block.thinkingSignature ?? "null"),
              encrypted_content: "changed-ciphertext-B",
            }),
          }),
        )
    : [];
  if (changedReasoning) {
    expect(content).toHaveLength(1);
  }
  context.messages.push(
    { ...first, content: [...content, replay] },
    makeTextToolResult(replay.id, "gateway", "done", false, 2),
  );
  const second = await invoke(context, options, model, encode);
  if (mode === "unknown") {
    expect(second.stopReason).toBe("error");
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]).toHaveProperty("previous_response_id", "r1");
    expect(events.filter((e) => e.kind === "rejected")).toEqual([]);
    expect(events.filter((e) => e.kind === "response")).toHaveLength(1);
    expect(score(await c.read(), 1).evidenceComplete).toBe(false);
  } else if (changedReasoning || mode === "wire-rewrite") {
    expect(second.stopReason).toBe("stop");
    expect(c.sent[1]).toHaveProperty("previous_response_id", "r1");
    if (changedReasoning) {
      expect(JSON.stringify(c.sent[1]?.input)).not.toContain("changed-ciphertext-B");
      expect(JSON.stringify(c.sent[2]?.input)).toContain("changed-ciphertext-B");
    } else {
      expect(JSON.stringify(c.sent[0]?.input)).toContain("actually accepted user");
      expect(JSON.stringify(c.sent[2]?.input)).not.toContain("actually accepted user");
    }
    expect(score(await c.read(), 2)).toMatchObject({
      evidenceComplete: true,
      failures: ["Previous provider history was rewritten."],
    });
  } else if (mode === "incomplete") {
    expect(projection).toEqual([
      { type: "function_call", call_id: "call", name: "gateway", arguments: "{}" },
    ]);
    expect(c.sent[1]).not.toHaveProperty("previous_response_id");
    const captured = await c.read();
    expect(score(captured, 2)).toEqual({ ...completeEvidence, comparisons: 1 });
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
    let result = second;
    for (let turn = 3; turn <= 6; turn++) {
      context.messages.push(result, fixtures.userMessage("turn " + turn, turn));
      rewrite = turn === 6;
      result = await invoke(context, options, model, encode);
      if (!rewrite) {
        expect(score(await c.read(), turn)).toEqual({
          ...completeEvidence,
          comparisons: turn - 1,
        });
      }
    }
    expect(c.sent).toHaveLength(8);
    for (const rejected of [1, 4]) {
      expect(c.sent[rejected]).toHaveProperty("previous_response_id");
      expect(c.sent[rejected + 1]).not.toHaveProperty("previous_response_id");
    }
    const input = c.sent.at(-1)?.input;
    expect(
      Array.isArray(input) &&
        input.some(
          (item) =>
            isRecord(item) && item.type === "function_call_output" && item.output === "rewritten",
        ),
    ).toBe(true);
    expect(score(await c.read(), 6).failures).toEqual(["Previous provider history was rewritten."]);
  }
  expect(onPayload).toHaveBeenCalledTimes(c.sent.length);
});

it("settles unary Responses without counting omitted hosted output as reusable history", async () => {
  const body = {
    object: "response",
    id: "unary1",
    status: "completed",
    output: [{ type: "web_search_call", id: "search", status: "completed" }],
    usage,
  };
  const c = await capture((n) =>
    prepareOpenAISdkSseResponse(
      Response.json(n === 1 ? body : { ...body, id: "unary2", output: [] }),
      { sanitize: true, synthesizeJsonAsSse: true },
    ),
  );
  const result = await invoke({ messages: [] });
  expect(result.stopReason).toBe("stop");
  expect(result.usage).toMatchObject({ input: 10, output: 5, cacheRead: 90, totalTokens: 105 });
  expect(events.find((e) => e.kind === "response")?.body).toBe(JSON.stringify(body));
  expect((await invoke({ messages: [] })).stopReason).toBe("stop");
  expect(score(await c.read(), 2)).toEqual({
    comparisons: 0,
    evidenceComplete: true,
    failures: [],
  });
});

it.each(["tier", "query", "tool-choice"] as const)(
  "qualifies real SDK retry, replay and requested-route evidence (%s)",
  async (kind) => {
    const errors = [
      {
        code: "invalid_encrypted_content",
        message: "could not decrypt the provided encrypted_content",
      },
      { code: "item_conflict", message: "Item already exists with different content." },
      ...[3, 4].map(() => ({
        type: "invalid_request_error",
        param: "service_tier",
        message: "Invalid service_tier argument",
      })),
    ];
    const c = await capture((n) => {
      const error = kind === "tier" ? errors[n - 1] : undefined;
      return error
        ? n % 2
          ? Response.json({ error }, { status: 400 })
          : fixtures.sseResponse([
              { type: "response.failed", response: { id: "rejected", error, output: [] } },
            ])
        : fixtures.sseResponse([fixtures.completedResponse("r" + n, [], { usage })]);
    });
    const model = fixtures.createModel<"openai-responses" | "azure-openai-responses">(
      kind === "query"
        ? {
            api: "azure-openai-responses",
            provider: "azure",
            baseUrl: "https://synthetic.openai.azure.com",
          }
        : {},
    );
    const context: Context =
      kind === "tier"
        ? fixtures.createPriorTurnContext(model, { sessionId: "session" }, true)
        : { messages: [fixtures.userMessage("retained")] };
    if (kind === "tool-choice") {
      expect(isToolChoiceCacheNeutral(model.api)).toBe(true);
      context.tools = [
        { name: "lookup", description: "Look up a value", parameters: Type.Object({}) },
      ];
    }
    if (kind === "tier") {
      context.messages.push(
        fixtures.createAssistant(model, [
          { type: "toolCall", id: "call_saved|fc_saved", name: "lookup", arguments: {} },
        ]),
        makeTextToolResult("call_saved|fc_saved", "lookup", "done", false, 3),
      );
    }
    for (const [turn, version] of (kind === "query"
      ? ["private-version-a", "private-version-a", "private-version-b"]
      : ["", ""]
    ).entries()) {
      if (version) {
        vi.stubEnv("AZURE_OPENAI_API_VERSION", version);
      }
      const result = await invoke(
        context,
        kind !== "query"
          ? {
              ...(kind === "tier" ? { replayResponsesItemIds: true } : {}),
              onPayload: (payload: unknown) => {
                if (!isRecord(payload)) {
                  throw new Error("Missing payload");
                }
                return {
                  ...payload,
                  ...(kind === "tier"
                    ? { store: true, service_tier: turn ? "default" : "ultrafast" }
                    : { tool_choice: turn ? "none" : "auto" }),
                };
              },
            }
          : {},
        model,
      );
      expect(result.stopReason, result.errorMessage).toBe("stop");
      context.messages.push(result);
    }
    const captured = await c.read();
    expect(score(captured, kind === "query" ? 3 : 2)).toEqual({
      comparisons: kind === "query" ? 2 : 1,
      evidenceComplete: true,
      failures: kind === "query" ? ["Cache affinity changed."] : [],
    });
    if (kind === "tier") {
      expect(c.sent.slice(0, 3).every((body) => body.service_tier === "ultrafast")).toBe(true);
      expect(c.sent.slice(3).map((body) => body.service_tier)).toEqual([
        "priority",
        "default",
        "default",
      ]);
      expect(JSON.stringify(c.sent[0])).toContain(fixtures.SDK_REASONING_CIPHERTEXT);
      expect(JSON.stringify(c.sent[1])).not.toContain(fixtures.SDK_REASONING_CIPHERTEXT);
      expect(captured.filter((e) => e.kind === "rejected").map((e) => e.reason)).toEqual([
        "reasoning-stripped",
        "items-reanchored",
        "service_tier",
        "service_tier",
      ]);
    }
    if (kind === "tool-choice") {
      expect(c.sent.map((request) => request.tool_choice)).toEqual(["auto", "none"]);
      expect(c.sent[0]?.tools).toHaveLength(1);
      expect(c.sent[1]?.tools).toEqual(c.sent[0]?.tools);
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
