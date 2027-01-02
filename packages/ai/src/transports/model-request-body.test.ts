import { zstdDecompressSync } from "node:zlib";
import type { Model, SimpleStreamOptions } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createAiTransportHost, runWithAiTransportHost } from "../host.js";
import { anthropicModel } from "../provider-transport-parity.test-support.js";
import { streamAnthropic, streamSimpleAnthropic } from "../providers/anthropic.js";
import { projectProviderError } from "../utils/provider-error.js";
import {
  captureApiRejection,
  copyProviderFailure,
  readRejectedMessagesEffort,
  recordSelectedProviderRequestCredential,
} from "../utils/provider-failure.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import { createAssistantOutput } from "./assistant-output.js";
import {
  hasMutableModelPayloadHook,
  markModelPayloadObserver,
  modelRequestBodyState,
  recordModelResponseRequestBodyContinuity,
  rejectedModelRequestError,
  withModelRequestBodyBytes,
} from "./model-request-body.js";
import { assignTransportErrorDetails } from "./transport-stream-shared.js";

const selectedFailure = Symbol.for("openclaw.ai.selectedProviderFailure");
const selectedMessagesRequest = Symbol.for("openclaw.ai.selectedMessagesRequest");

function readMessagesRequestReceipt(source: unknown): Record<string, unknown> | undefined {
  const record = asOptionalRecord(source);
  if (!record) {
    return undefined;
  }
  const failure = asOptionalRecord(Reflect.get(record, selectedFailure));
  expect(failure && Reflect.get(failure, selectedMessagesRequest)).toBeUndefined();
  return asOptionalRecord(Reflect.get(record, selectedMessagesRequest));
}

type Adapter = "managed" | "stock SDK" | "custom SDK";
type FetchOwner = "model host" | "SDK default" | "client factory";
type RequestMode = "adaptive" | "disabled" | "budgeted" | "omitted";

async function dispatchMessages({
  adapter,
  mode = "adaptive",
  fetchOwner = "model host",
  signal,
  status = 400,
  responseRedirected = false,
  bodyContinuity = true,
  vertexPath,
  finalPath,
  onPayload,
}: {
  adapter: Adapter;
  mode?: RequestMode;
  fetchOwner?: FetchOwner;
  signal?: AbortSignal;
  status?: 400 | 422 | 500;
  responseRedirected?: boolean;
  bodyContinuity?: boolean | "unknown";
  vertexPath?: string;
  finalPath?: string;
  onPayload?: SimpleStreamOptions["onPayload"];
}) {
  const model: Model<"anthropic-messages"> = {
    ...anthropicModel,
    id: mode === "budgeted" || mode === "omitted" ? "fixture-classic" : "claude-opus-5-5",
    provider: "test-messages",
    baseUrl: "https://service.example.invalid",
    reasoning: mode !== "omitted",
    params: { claudeCapabilities: { disabledThinking: true } },
  };
  const requests: Request[] = [];
  const response = Response.json(
    { type: "error", error: { type: "invalid_request_error", message: "Fixture validation" } },
    { status },
  );
  if (responseRedirected) {
    Object.defineProperty(response, "redirected", { value: true });
  }
  const send = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    init?.signal?.throwIfAborted();
    const request = new Request(input, init);
    requests.push(request);
    if (fetchOwner === "SDK default") {
      Object.defineProperty(response, "url", { value: request.url });
    } else if (fetchOwner === "model host" && bodyContinuity !== "unknown") {
      recordModelResponseRequestBodyContinuity(
        response,
        bodyContinuity ? new URL(finalPath ?? request.url, request.url).href : undefined,
      );
    }
    return response;
  });
  const host = createAiTransportHost(
    fetchOwner === "model host" ? { buildModelFetch: () => send } : {},
  );
  if (adapter !== "managed") {
    vi.stubGlobal(
      "fetch",
      fetchOwner === "SDK default"
        ? send
        : async () => {
            throw new Error("Unexpected SDK default fetch");
          },
    );
  }
  const options: SimpleStreamOptions = {
    apiKey: "fixture-key",
    reasoning: mode === "disabled" ? "off" : "low",
    signal,
    onPayload,
  };
  const context = { messages: [{ role: "user" as const, content: "fixture", timestamp: 1 }] };
  try {
    const stream = await runWithAiTransportHost(host, () => {
      if (adapter === "managed") {
        return createAnthropicMessagesTransportStreamFn()(model, context, options);
      }
      if (adapter === "stock SDK") {
        return streamSimpleAnthropic(model, context, options);
      }
      return streamAnthropic(model, context, {
        apiKey: options.apiKey,
        signal: options.signal,
        maxTokens: model.maxTokens,
        thinkingEnabled: mode === "omitted" ? undefined : mode !== "disabled",
        effort: "low",
        onPayload: onPayload && ((payload, payloadModel) => onPayload(payload, payloadModel)),
        createClient:
          fetchOwner === "SDK default"
            ? undefined
            : async (clientOptions) => {
                const { default: Anthropic } = await import("@anthropic-ai/sdk");
                return new Anthropic({
                  ...clientOptions,
                  apiKey: options.apiKey,
                  fetch: clientOptions.fetch ?? send,
                  middleware: vertexPath
                    ? [
                        async (request, next) => {
                          assert(typeof request.body === "string");
                          const payload = asOptionalRecord(JSON.parse(request.body));
                          assert(payload);
                          delete payload.model;
                          return next({
                            ...request,
                            url: new URL(vertexPath, request.url).href,
                            body: JSON.stringify(payload),
                          });
                        },
                      ]
                    : undefined,
                });
              },
      });
    });
    const failure = await stream.result();
    return { failure, requests, response, send };
  } finally {
    if (adapter !== "managed") {
      vi.unstubAllGlobals();
    }
  }
}

it.each(["managed", "stock SDK", "custom SDK"] as const)(
  "retains the serialized adaptive effort and encoder provenance from a %s validation response",
  async (adapter) => {
    const { failure, requests } = await dispatchMessages({
      adapter,
      status: 422,
      onPayload: (payload) => {
        const output = asOptionalRecord(asOptionalRecord(payload)?.output_config);
        if (output) {
          output.effort = "high";
        }
      },
    });

    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    expect(await request.json()).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    expect(failure.stopReason).toBe("error");
    expect(failure.errorMessage).toContain("Fixture validation");
    const receipt = {
      thinking: "adaptive",
      effort: "high",
      canonicalProjection: false,
    };
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual(
      receipt,
    );
    const snapshot = { errorMessage: failure.errorMessage };
    copyProviderFailure(snapshot, failure);
    const selected = captureApiRejection(failure.errorMessage, snapshot);
    expect(readMessagesRequestReceipt({ ...selected })).toEqual(receipt);
    expect(JSON.stringify(selected)).not.toContain("canonicalProjection");
    expect(
      readMessagesRequestReceipt(captureApiRejection("A different failure", snapshot)),
    ).toBeUndefined();
  },
);

it.each(["managed", "stock SDK"] as const)(
  "qualifies the native encoder on %s when the payload callback only observes",
  async (adapter) => {
    const sessionObserver = markModelPayloadObserver(
      (payload: unknown) => payload,
      undefined,
      () => true,
    );
    const requestObserver = markModelPayloadObserver(
      (payload: unknown) => sessionObserver(payload),
      sessionObserver,
      () => true,
    );
    const { failure, requests } = await dispatchMessages({ adapter, onPayload: requestObserver });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    expect(await request.json()).toMatchObject({ output_config: { effort: "low" } });
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual({
      thinking: "adaptive",
      effort: "low",
      canonicalProjection: true,
    });
  },
);

it.each(["managed", "stock SDK"] as const)(
  "keeps actual thinking from an implicitly marked provider patch unqualified on %s",
  async (adapter) => {
    const onPayload = markModelPayloadObserver((payload: unknown) => {
      const request = asOptionalRecord(payload);
      if (request) {
        request.thinking = { type: "adaptive" };
        request.output_config = { effort: "high" };
      }
    });
    expect(hasMutableModelPayloadHook(onPayload)).toBe(false);
    const { failure, requests } = await dispatchMessages({ adapter, mode: "disabled", onPayload });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    expect(await request.json()).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual({
      thinking: "adaptive",
      effort: "high",
      canonicalProjection: false,
    });
  },
);

it.each(["managed", "stock SDK"] as const)(
  "records a first disabled response through an implicitly marked forwarding callback on %s",
  async (adapter) => {
    const sessionObserver = markModelPayloadObserver(
      (payload: unknown) => payload,
      undefined,
      () => true,
    );
    const onPayload = markModelPayloadObserver(
      (payload: unknown) => sessionObserver(payload),
      sessionObserver,
    );
    const { failure, requests } = await dispatchMessages({ adapter, mode: "disabled", onPayload });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    const payload: unknown = await request.json();
    expect(payload).toMatchObject({ thinking: { type: "disabled" } });
    expect(payload).not.toHaveProperty("output_config.effort");
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual({
      thinking: "disabled",
      canonicalProjection: false,
    });
  },
);

it.each([
  { adapter: "managed", mode: "disabled", thinking: "disabled" },
  { adapter: "stock SDK", mode: "disabled", thinking: "disabled" },
  { adapter: "custom SDK", mode: "budgeted", thinking: "enabled" },
  { adapter: "custom SDK", mode: "omitted", thinking: undefined },
] as const)(
  "records $mode provenance without assigning an effort on $adapter",
  async ({ adapter, mode, thinking }) => {
    const { failure, requests } = await dispatchMessages({ adapter, mode });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    const payload: unknown = await request.json();
    if (thinking) {
      expect(payload).toMatchObject({ thinking: { type: thinking } });
    } else {
      expect(payload).not.toHaveProperty("thinking");
    }
    expect(payload).not.toHaveProperty("output_config.effort");
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual({
      thinking,
      effort: undefined,
      canonicalProjection: adapter !== "custom SDK",
    });
  },
);

it("withholds a Messages receipt when native fetch reports an opaque redirect", async () => {
  const { failure, requests } = await dispatchMessages({
    adapter: "stock SDK",
    fetchOwner: "SDK default",
    status: 422,
    responseRedirected: true,
  });
  expect(requests).toHaveLength(1);
  expect(failure.errorMessage).toContain("Fixture validation");
  expect(
    readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure)),
  ).toBeUndefined();
});

it.each([false, "unknown"] as const)(
  "withholds a Messages receipt when the managed body's continuity is %s",
  async (bodyContinuity) => {
    const { failure, requests } = await dispatchMessages({
      adapter: "managed",
      status: 422,
      bodyContinuity,
    });
    expect(requests).toHaveLength(1);
    expect(failure.errorMessage).toContain("Fixture validation");
    expect(
      readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure)),
    ).toBeUndefined();
  },
);

const vertexModels = "/projects/fixture/locations/fixture/publishers/anthropic/models";

it("uses the Vertex prediction URL to qualify a model-free Messages body", async () => {
  const vertexPath = `${vertexModels}/claude-opus-5-5:streamRawPredict`;
  const { failure, requests } = await dispatchMessages({
    adapter: "custom SDK",
    status: 422,
    vertexPath,
  });
  expect(requests).toHaveLength(1);
  const request = requests[0];
  assert(request);
  expect(new URL(request.url).pathname).toBe(vertexPath);
  const payload: unknown = await request.json();
  expect(payload).not.toHaveProperty("model");
  expect(payload).toMatchObject({
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
  });
  const receipt = { thinking: "adaptive", effort: "low", canonicalProjection: false };
  expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual(
    receipt,
  );
});

it.each([`${vertexModels}/count-tokens:rawPredict`, "/unrelated/claude-opus-5-5:streamRawPredict"])(
  "leaves model-free requests on %s outside Messages evidence",
  async (vertexPath) => {
    const { failure, requests } = await dispatchMessages({ adapter: "custom SDK", vertexPath });
    expect(requests).toHaveLength(1);
    expect(
      readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure)),
    ).toBeUndefined();
  },
);

it.each([
  {
    vertexPath: `${vertexModels}/claude-opus-5-5:streamRawPredict`,
    finalPath: `${vertexModels}/count-tokens:rawPredict`,
    receipt: undefined,
  },
  {
    vertexPath: "/prediction-router",
    finalPath: `${vertexModels}/claude-opus-5-5:streamRawPredict`,
    receipt: { thinking: "adaptive", effort: "low", canonicalProjection: false },
  },
] as const)(
  "qualifies the model-free body at the final endpoint $finalPath",
  async ({ vertexPath, finalPath, receipt }) => {
    const { failure, requests } = await dispatchMessages({
      adapter: "custom SDK",
      status: 422,
      vertexPath,
      finalPath,
    });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    expect(new URL(request.url).pathname).toBe(vertexPath);
    expect(await request.json()).not.toHaveProperty("model");
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual(
      receipt,
    );
  },
);

async function createSelectedMessagesError(
  effort: "low" | "high",
  selectedCredential = false,
): Promise<Error> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const sdk = new Anthropic({
    apiKey: "fixture-key",
    baseURL: "https://service.example.invalid",
    maxRetries: 0,
    fetch: withModelRequestBodyBytes(
      undefined,
      async () => {
        const response = Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "Same diagnostic" } },
          { status: 422 },
        );
        if (selectedCredential) {
          recordSelectedProviderRequestCredential(response.headers);
        }
        recordModelResponseRequestBodyContinuity(
          response,
          "https://service.example.invalid/v1/messages",
        );
        return response;
      },
      { canonicalProjection: true },
    ),
  });
  const error = await sdk.messages
    .create({
      model: "claude-opus-5-5",
      messages: [{ role: "user", content: "fixture" }],
      max_tokens: 64,
      thinking: { type: "adaptive" },
      output_config: { effort },
    })
    .asResponse()
    .then(
      () => undefined,
      (reason: unknown) => reason,
    );
  assert(error instanceof Error);
  return error;
}

it("binds an explicitly supplied Messages projection to the exact SDK error", async () => {
  const original = await createSelectedMessagesError("high");
  const unrelated = await createSelectedMessagesError("low");
  expect(original.message).toBe(unrelated.message);
  expect(original).not.toBe(unrelated);
  const projection = projectProviderError(original);
  const otherProjection = projectProviderError(unrelated);
  const receipt = { thinking: "adaptive", effort: "high", canonicalProjection: true };
  expect(
    readMessagesRequestReceipt(captureApiRejection(original.message, original, projection)),
  ).toEqual(receipt);
  expect(
    readMessagesRequestReceipt(captureApiRejection(unrelated.message, unrelated, otherProjection)),
  ).toEqual({
    ...receipt,
    effort: "low",
  });
  expect(
    readMessagesRequestReceipt(captureApiRejection(unrelated.message, unrelated, projection)),
  ).toBeUndefined();
  const linked = rejectedModelRequestError(projection.errorMessage, projection);
  expect(
    readMessagesRequestReceipt(captureApiRejection(linked.message, linked, projection)),
  ).toBeUndefined();
});

it("retains selected credential evidence for a linked generic replay without transferring Messages evidence", async () => {
  const original = await createSelectedMessagesError("high", true);
  const projection = projectProviderError(original, undefined, 250);
  const markedCredential = Symbol.for("openclaw.ai.selectedProviderRequestCredential");
  const originalCapture = captureApiRejection(original.message, original, projection);
  expect(Reflect.get(originalCapture, markedCredential)).toBe(true);
  expect(readMessagesRequestReceipt(originalCapture)?.effort).toBe("high");
  const linked = rejectedModelRequestError(projection.errorMessage, projection);
  const replayedCapture = captureApiRejection(linked.message, linked, projection);
  expect(Reflect.get(replayedCapture, markedCredential)).toBe(true);
  expect(readMessagesRequestReceipt(replayedCapture)).toBeUndefined();
  const linkedAgain = rejectedModelRequestError(replayedCapture.message, replayedCapture);
  const repeated = projectProviderError(linkedAgain);
  expect(repeated.retryAfterMs).toBe(250);
  expect(JSON.stringify(repeated)).toBe(JSON.stringify(projection));
  const repeatedCapture = captureApiRejection(repeated.errorMessage, repeated);
  expect(repeatedCapture.status).toBe(422);
  expect(Reflect.get(repeatedCapture, markedCredential)).toBe(true);
  expect(readMessagesRequestReceipt(repeatedCapture)).toBeUndefined();
});

it("keeps Messages dispatch receipts off replayed assistant output", async () => {
  const original = await createSelectedMessagesError("high", true);
  const markedCredential = Symbol.for("openclaw.ai.selectedProviderRequestCredential");
  const freshOutput = createAssistantOutput(anthropicModel, "anthropic-messages");
  const freshProjection = assignTransportErrorDetails(
    freshOutput,
    original,
    undefined,
    undefined,
    250,
  );
  const freshCopy = createAssistantOutput(anthropicModel, "anthropic-messages");
  freshCopy.errorMessage = freshProjection.errorMessage;
  copyProviderFailure(freshCopy, freshOutput);
  expect(
    readMessagesRequestReceipt(captureApiRejection(freshCopy.errorMessage, freshCopy)),
  ).toEqual({ thinking: "adaptive", effort: "high", canonicalProjection: true });

  const linked = rejectedModelRequestError(freshProjection.errorMessage, freshCopy);
  const replayOutput = createAssistantOutput(anthropicModel, "anthropic-messages");
  const replayProjection = assignTransportErrorDetails(replayOutput, linked);
  expect(JSON.stringify(replayProjection)).toBe(JSON.stringify(freshProjection));
  const replayCapture = captureApiRejection(replayOutput.errorMessage, replayOutput);
  expect(replayCapture.status).toBe(422);
  expect(Reflect.get(replayCapture, markedCredential)).toBe(true);
  expect(readMessagesRequestReceipt(replayCapture)).toBeUndefined();
  copyProviderFailure(freshCopy, replayOutput);
  expect(
    readMessagesRequestReceipt(captureApiRejection(freshCopy.errorMessage, freshCopy)),
  ).toBeUndefined();
  for (const source of [original, linked]) {
    const explicit = captureApiRejection(source.message, source, replayProjection);
    expect(Reflect.get(explicit, markedCredential)).toBe(true);
    expect(readMessagesRequestReceipt(explicit)).toBeUndefined();
  }

  const linkedAgain = rejectedModelRequestError(replayProjection.errorMessage, replayOutput);
  const repeated = projectProviderError(linkedAgain);
  expect(JSON.stringify(repeated)).toBe(JSON.stringify(freshProjection));
  const repeatedCapture = captureApiRejection(repeated.errorMessage, repeated);
  expect(Reflect.get(repeatedCapture, markedCredential)).toBe(true);
  expect(readMessagesRequestReceipt(repeatedCapture)).toBeUndefined();
});

it("leaves nonvalidation failures without a Messages receipt", async () => {
  const { failure, requests } = await dispatchMessages({ adapter: "managed", status: 500 });
  expect(requests).toHaveLength(1);
  expect(failure.stopReason).toBe("error");
  expect(
    readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure)),
  ).toBeUndefined();
});

it.each(["stock SDK", "custom SDK"] as const)(
  "observes validation on %s using the SDK default fetch",
  async (adapter) => {
    const { failure, requests } = await dispatchMessages({
      adapter,
      fetchOwner: "SDK default",
      status: 422,
    });
    expect(requests).toHaveLength(1);
    expect(failure.errorMessage).toContain("Fixture validation");
    expect(readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure))).toEqual({
      thinking: "adaptive",
      effort: "low",
      canonicalProjection: adapter === "stock SDK",
    });
  },
);

it("keeps the client factory's default fetch when the host does not provide one", async () => {
  const { failure, requests } = await dispatchMessages({
    adapter: "custom SDK",
    fetchOwner: "client factory",
  });
  expect(requests).toHaveLength(1);
  expect(failure.errorMessage).toContain("Fixture validation");
  expect(
    readMessagesRequestReceipt(captureApiRejection(failure.errorMessage, failure)),
  ).toBeUndefined();
});

it.each(["managed", "stock SDK"] as const)(
  "keeps observed %s receipts without Error.isError",
  async (adapter) => {
    const nativeBrand = Object.getOwnPropertyDescriptor(Error, "isError");
    Reflect.deleteProperty(Error, "isError");
    try {
      const prior = await dispatchMessages({ adapter, status: 422 });
      expect(prior.requests).toHaveLength(1);
      assert(prior.failure.errorMessage);
      const receipt = { thinking: "adaptive", effort: "low", canonicalProjection: true };
      expect(
        readMessagesRequestReceipt(captureApiRejection(prior.failure.errorMessage, prior.failure)),
      ).toEqual(receipt);
    } finally {
      if (nativeBrand) {
        Object.defineProperty(Error, "isError", nativeBrand);
      }
    }
  },
);

it.each(["stock SDK", "custom SDK"] as const)(
  "keeps an already aborted %s request from reaching its default fetch",
  async (adapter) => {
    const controller = new AbortController();
    controller.abort();
    const { failure, requests, send } = await dispatchMessages({
      adapter,
      fetchOwner: "SDK default",
      signal: controller.signal,
    });
    expect(failure.stopReason).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  },
);

it("keeps the two-argument byte observer's fetch promise and notifications", async () => {
  const options = {};
  const onBytes = vi.fn();
  modelRequestBodyState(options).onBytes = onBytes;
  const response = Promise.resolve(Response.json({}, { status: 400 }));
  const rawFetch = vi.fn<typeof globalThis.fetch>(() => response);
  const fetch = withModelRequestBodyBytes(options, rawFetch);
  const url = "https://service.example.invalid";
  const init = { method: "POST", body: JSON.stringify({ content: "🦊" }) };
  expect(fetch(url, init)).toBe(response);
  expect(rawFetch).toHaveBeenCalledExactlyOnceWith(url, init);
  expect(onBytes).toHaveBeenCalledExactlyOnceWith(Buffer.byteLength(init.body));
  const headers = (await response).headers;
  expect(readMessagesRequestReceipt(headers)).toBeUndefined();
});

it.each([
  ["managed native fallback", false],
  ["managed native fallback", true],
  ["stock SDK host fetch", false],
  ["stock SDK host fetch", true],
] as const)(
  "retains direct Messages effort through %s compression (fallback %s)",
  async (adapter, declinesCompression) => {
    const model: Model<"anthropic-messages"> = {
      ...anthropicModel,
      id: "claude-opus-5-5",
      provider: "test-messages",
      baseUrl:
        "https://compressed.example.invalid/" +
        (adapter.startsWith("managed") ? "transport" : "sdk") +
        (declinesCompression ? "-fallback" : "-accepted"),
      reasoning: true,
    };
    const attempts: Array<{ encoding: string | null; body: unknown }> = [];
    const send = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      const encoding = request.headers.get("content-encoding");
      const bytes = new Uint8Array(await request.arrayBuffer());
      const payload = encoding === "zstd" ? zstdDecompressSync(bytes) : bytes;
      attempts.push({ encoding, body: JSON.parse(new TextDecoder().decode(payload)) });
      const declined = declinesCompression && encoding === "zstd";
      const response = Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: declined ? "Compression declined" : "Selected validation",
          },
        },
        { status: declined ? 400 : 422, headers: { "x-cpa-trace-id": "fixture-trace" } },
      );
      Object.defineProperty(response, "url", { value: request.url });
      return response;
    });
    vi.stubGlobal("fetch", send);
    try {
      const managed = adapter.startsWith("managed");
      const host = createAiTransportHost(managed ? {} : { buildModelFetch: () => send });
      const dispatch = managed ? createAnthropicMessagesTransportStreamFn() : streamSimpleAnthropic;
      const context = {
        messages: [
          { role: "user" as const, content: "fixture content ".repeat(512), timestamp: 1 },
        ],
      };
      const options = { apiKey: "fixture-key", reasoning: "high" as const };
      for (let turn = 0; turn < 2; turn++) {
        const failure = await runWithAiTransportHost(host, async () =>
          (await dispatch(model, context, options)).result(),
        );
        expect(failure.errorMessage).toContain("Selected validation");
        expect(readRejectedMessagesEffort(captureApiRejection(failure.errorMessage, failure))).toBe(
          "high",
        );
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(attempts.map(({ encoding }) => encoding)).toEqual(
      declinesCompression ? [null, "zstd", null] : [null, "zstd"],
    );
    const [first] = attempts;
    assert(first);
    expect(first.body).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    expect(attempts.map(({ body }) => body)).toEqual(attempts.map(() => first.body));
  },
);
