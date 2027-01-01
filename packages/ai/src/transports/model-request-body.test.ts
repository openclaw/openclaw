import type { Model, SimpleStreamOptions } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createAiTransportHost, runWithAiTransportHost } from "../host.js";
import { anthropicModel } from "../provider-transport-parity.test-support.js";
import { streamAnthropic, streamSimpleAnthropic } from "../providers/anthropic.js";
import {
  captureApiRejection,
  copyProviderFailure,
  readMessagesRequestReceipt,
} from "../utils/provider-failure.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import {
  hasMutableModelPayloadHook,
  markModelPayloadObserver,
  modelRequestBodyState,
  recordModelResponseRequestBodyContinuity,
  rejectedModelRequestError,
  withModelRequestBodyBytes,
} from "./model-request-body.js";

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
      recordModelResponseRequestBodyContinuity(response, bodyContinuity);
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

it("uses the Vertex prediction URL to qualify a model-free Messages body and guard", async () => {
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
  assert(failure.errorMessage);
  const signal = new AbortController().signal;
  const rejection = rejectedModelRequestError(failure.errorMessage, failure, true);
  const guard = vi.fn(() => rejection);
  modelRequestBodyState(signal).rejectMessagesEffort = guard;
  const duplicate = await dispatchMessages({ adapter: "custom SDK", vertexPath, signal });
  expect(guard).toHaveBeenCalledExactlyOnceWith("low");
  expect(duplicate.send).not.toHaveBeenCalled();
  expect(duplicate.failure.errorMessage).toBe(failure.errorMessage);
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

it.each([
  { adapter: "managed", fetchOwner: "model host" },
  { adapter: "stock SDK", fetchOwner: "model host" },
  { adapter: "custom SDK", fetchOwner: "model host" },
  { adapter: "stock SDK", fetchOwner: "SDK default" },
  { adapter: "custom SDK", fetchOwner: "SDK default" },
] as const)(
  "replays the selected failure before a duplicate $adapter fetch through $fetchOwner",
  async ({ adapter, fetchOwner }) => {
    const prior = await dispatchMessages({ adapter, fetchOwner });
    expect(prior.requests).toHaveLength(1);
    assert(prior.failure.errorMessage);
    const receipt = {
      thinking: "adaptive",
      effort: "low",
      canonicalProjection: adapter !== "custom SDK",
    };
    expect(
      readMessagesRequestReceipt(captureApiRejection(prior.failure.errorMessage, prior.failure)),
    ).toEqual(receipt);
    const original = new AbortController();
    const signal = AbortSignal.any([original.signal]);
    const rejection = rejectedModelRequestError(prior.failure.errorMessage, prior.failure, true);
    modelRequestBodyState(signal).rejectMessagesEffort = (effort) =>
      effort === "low" ? rejection : undefined;
    const onPayload = vi.fn();
    const duplicate = await dispatchMessages({ adapter, fetchOwner, signal, onPayload });
    expect(onPayload).toHaveBeenCalledOnce();
    expect(duplicate.requests).toHaveLength(0);
    expect(duplicate.failure.errorMessage).toBe(prior.failure.errorMessage);
    expect(
      readMessagesRequestReceipt(
        captureApiRejection(duplicate.failure.errorMessage, duplicate.failure),
      ),
    ).toEqual(receipt);
    const distinct = await dispatchMessages({
      adapter,
      fetchOwner,
      signal,
      onPayload: (payload) => {
        const output = asOptionalRecord(asOptionalRecord(payload)?.output_config);
        if (output) {
          output.effort = "high";
        }
      },
    });
    expect(distinct.requests).toHaveLength(1);
    const request = distinct.requests[0];
    assert(request);
    expect(await request.json()).toMatchObject({ output_config: { effort: "high" } });
    const unscoped = await dispatchMessages({ adapter, fetchOwner, signal: original.signal });
    expect(unscoped.requests).toHaveLength(1);
  },
);

it.each(["managed", "stock SDK"] as const)(
  "keeps observed %s receipts and original replay errors without Error.isError",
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

      const signal = new AbortController().signal;
      const rejection = rejectedModelRequestError(prior.failure.errorMessage, prior.failure, true);
      modelRequestBodyState(signal).rejectMessagesEffort = () => rejection;
      const duplicate = await dispatchMessages({ adapter, signal });
      expect(duplicate.requests).toHaveLength(0);
      expect(duplicate.failure.errorMessage).toBe(prior.failure.errorMessage);
      expect(
        readMessagesRequestReceipt(
          captureApiRejection(duplicate.failure.errorMessage, duplicate.failure),
        ),
      ).toEqual(receipt);
    } finally {
      if (nativeBrand) {
        Object.defineProperty(Error, "isError", nativeBrand);
      }
    }
  },
);

it.each(["stock SDK", "custom SDK"] as const)(
  "keeps an already aborted %s request from reaching its default fetch or retry guard",
  async (adapter) => {
    const controller = new AbortController();
    const guard = vi.fn(() => new Error("Fixture validation"));
    modelRequestBodyState(controller.signal).rejectMessagesEffort = guard;
    controller.abort();
    const { failure, requests, send } = await dispatchMessages({
      adapter,
      fetchOwner: "SDK default",
      signal: controller.signal,
    });
    expect(failure.stopReason).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
  },
);

it("preserves cancellation ahead of a scoped Messages replay", async () => {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal]);
  const guard = vi.fn(() => new Error("Fixture validation"));
  modelRequestBodyState(signal).rejectMessagesEffort = guard;
  const rawFetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
    init?.signal?.throwIfAborted();
    return Response.json({}, { status: 400 });
  });
  const fetch = withModelRequestBodyBytes({ signal }, rawFetch, { canonicalProjection: true });
  const body = JSON.stringify({
    model: "fixture",
    messages: [],
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
  });

  controller.abort();
  await expect(
    fetch("https://service.example.invalid", { method: "POST", body, signal }),
  ).rejects.toBe(signal.reason);
  expect(rawFetch).toHaveBeenCalledOnce();
  expect(guard).not.toHaveBeenCalled();
});

it("reads ordinary Messages signals without adding state to them", async () => {
  const signal = new AbortController().signal;
  const keys = Reflect.ownKeys(signal);
  const rawFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}, { status: 400 }));
  const fetch = withModelRequestBodyBytes({ signal }, rawFetch, { canonicalProjection: true });
  await fetch("https://service.example.invalid", { method: "POST", body: "{}" });
  expect(Reflect.ownKeys(signal)).toEqual(keys);
});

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
