import OpenAI from "openai";
import type { ResponseError, ResponseErrorEvent } from "openai/resources/responses/responses.js";
import { expect, it, vi } from "vitest";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { buildBaseOptions } from "../providers/simple-options.js";
import { modelDictationRecording, bindModelInputMessage } from "./dictation.js";
import {
  requestBody,
  sseResponse as sse,
} from "./openai-responses-prompt-observer.test-support.js";
import {
  createResponsesStreamWithRecovery,
  prepareResponsesBody,
} from "./openai-responses-replay-internal.js";
import { convertResponsesMessages } from "./openai-responses-replay-messages-internal.js";
import { nextResponsesServiceTier as nextTier } from "./openai-responses-service-tier.js";
import { completedResponse } from "./openai-stream-cases.test-support.js";

const model = makeProviderModel("openai-responses", "openai", "fixture-model", {
  baseUrl: "https://api.openai.com/v1",
});
const rejection = {
  type: "invalid_request_error",
  code: null,
  param: "service_tier",
  message: "Invalid service_tier argument",
};
const complete = completedResponse("resp_ok", []);
const created = { type: "response.created", response: { id: "resp_rejected", output: [] } };
async function fixture(
  respond: (attempt: number) => Response,
  opts: {
    signal?: AbortSignal;
    native?: boolean;
    provider?: string;
    retryOnServiceTierNotAllowed?: boolean;
    persistent?: boolean;
    supportedServiceTiers?: string[];
    onRejected?: () => void;
    wrapStream?: Parameters<typeof createResponsesStreamWithRecovery>[0]["wrapStream"];
  } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const rejected: string[] = [];
  const client = new OpenAI({
    apiKey: "synthetic-key",
    maxRetries: 0,
    organization: null,
    project: null,
    fetch: async (_url, init) => {
      bodies.push(await requestBody(init));
      return respond(bodies.length);
    },
  });
  const request = {
    model: model.id,
    stream: true,
    service_tier: opts.persistent ? "priority" : "ultrafast",
    input: [{ role: "user", content: "Hello" }],
  } satisfies Parameters<typeof createResponsesStreamWithRecovery>[0]["request"];
  if (opts.persistent) {
    Object.assign(request, { reasoning: { experimental: { persistent: { deadline: "24h" } } } });
  }
  const stream = await createResponsesStreamWithRecovery({
    client,
    model: {
      ...model,
      provider: opts.provider ?? model.provider,
      ...(opts.native === false ? { baseUrl: "https://proxy.example/v1" } : {}),
      compat: {
        supportedServiceTiers: opts.supportedServiceTiers,
        retryOnServiceTierNotAllowed: opts.retryOnServiceTierNotAllowed,
      },
    },
    request,
    buildFullHistoryRequest: () => request,
    requestOptions: { signal: opts.signal },
    preserveReasoningChain: opts.persistent,
    canRetryStream: () => !opts.persistent,
    wrapStream: opts.wrapStream,
    onServiceTierRejected: (tier) => {
      rejected.push(tier);
      opts.onRejected?.();
    },
  });
  const events: unknown[] = [];
  let error: unknown;
  try {
    for await (const event of stream.stream) {
      events.push(event);
    }
  } catch (caught) {
    error = caught;
  }
  return { bodies, rejected, events, error };
}
const failed = (error: unknown = rejection) => ({
  type: "response.failed",
  response: { error, output: [] },
});
function expectTiers(result: Awaited<ReturnType<typeof fixture>>, tiers: string[]) {
  expect(result.bodies.map((body) => body.service_tier)).toEqual(tiers);
  expect(result.rejected).toEqual(tiers.slice(0, -1));
}

it("changes only the tier when the initial Persistent request gets an HTTP tier rejection", async () => {
  const result = await fixture(
    (attempt) =>
      attempt === 1 ? Response.json({ error: rejection }, { status: 400 }) : sse([complete]),
    { persistent: true },
  );
  expectTiers(result, ["priority", "default"]);
  expect(result.bodies[1]).toEqual({ ...result.bodies[0], service_tier: "default" });
  expect(result.events).toEqual([complete]);
});

it("recovers HTTP and streamed tier rejections without changing input", async () => {
  const result = await fixture((attempt) => {
    if (attempt === 1) {
      return Response.json({ error: rejection }, { status: 400 });
    }
    return sse(attempt === 2 ? [created, failed()] : [complete]);
  });
  expect(result.error).toBeUndefined();
  expectTiers(result, ["ultrafast", "priority", "default"]);
  for (const body of result.bodies) {
    expect(body.input).toEqual([{ role: "user", content: "Hello" }]);
  }
  expect(result.events).toEqual([created, complete]);
});

it.each(["http", "stream"])("skips disallowed Fast after a %s tier rejection", async (kind) => {
  const result = await fixture(
    (attempt) => {
      if (attempt > 1) {
        return sse([complete]);
      }
      return kind === "http"
        ? Response.json({ error: rejection }, { status: 400 })
        : sse([failed()]);
    },
    { supportedServiceTiers: ["default", "ultrafast"] },
  );
  expect(result.error).toBeUndefined();
  expectTiers(result, ["ultrafast", "default"]);
});

it.each([
  failed({ code: "invalid_prompt", message: rejection.message } satisfies ResponseError),
  {
    type: "error",
    code: null,
    param: "service_tier",
    message: rejection.message,
    sequence_number: 1,
  } satisfies ResponseErrorEvent,
])("recovers the SDK $type error contract", async (event) => {
  const result = await fixture((attempt) => sse([attempt > 1 ? complete : event]));
  expect(result.error).toBeUndefined();
  expectTiers(result, ["ultrafast", "priority"]);
});

it("recovers a native SDK error event and stops after Standard", async () => {
  const result = await fixture(() => sse([{ type: "error", error: rejection }]));
  expect(result.error).toBeDefined();
  expectTiers(result, ["ultrafast", "priority", "default"]);
});

it("does not classify a hook rejection as a provider tier rejection", async () => {
  const error = new OpenAI.APIError(400, rejection, rejection.message, new Headers());
  const result = await fixture(() => sse([complete]), {
    wrapStream: () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
    }),
  });
  expect(result.error).toBe(error);
  expectTiers(result, ["ultrafast"]);
});

it("does not send a retry after cancellation during rejection observation", async () => {
  const controller = new AbortController();
  const result = await fixture(() => sse([failed()]), {
    signal: controller.signal,
    onRejected: () => controller.abort(),
  });
  expect(result.bodies).toHaveLength(1);
  expect(result.error).toBeDefined();
});

it("leaves custom endpoint policy unchanged", async () => {
  const result = await fixture(() => sse([failed()]), { native: false });
  expect(result.bodies).toHaveLength(1);
});

it("does not retry an HTTP tier denial based on the provider name alone", async () => {
  let requests = 0;
  await expect(
    fixture(
      () => {
        requests++;
        return Response.json({ error: { code: "service_tier_not_allowed" } }, { status: 400 });
      },
      { native: false, provider: "clawrouter" },
    ),
  ).rejects.toMatchObject({ status: 400, code: "service_tier_not_allowed" });
  expect(requests).toBe(1);
});

it("does not resend a compatible request after HTTP acceptance", async () => {
  const event = failed({ code: "service_tier_not_allowed", param: "service_tier" });
  const result = await fixture(() => sse([created, event]), {
    native: false,
    retryOnServiceTierNotAllowed: true,
  });
  expectTiers(result, ["ultrafast"]);
  expect(result.events).toEqual([created, event]);
});

it("does not replay unrelated failures", () => {
  expect(nextTier("ultrafast", { status: 503, error: rejection })).toBeUndefined();
});

it.each(["http", "stream"])(
  "keeps recorded input for a definitive %s tier rejection",
  async (kind) => {
    const routed = {
      ...makeProviderModel(
        "openai-responses",
        kind === "stream" ? "openai" : "clawrouter",
        "audio-fixture",
        {
          ...(kind === "stream" ? { baseUrl: model.baseUrl } : {}),
          compat: { retryOnServiceTierNotAllowed: true },
        },
      ),
      catalogInput: ["text", "audio"],
    };
    const bodies: Record<string, unknown>[] = [];
    const client = new OpenAI({
      apiKey: "synthetic-key",
      maxRetries: 0,
      fetch: async (_url, init) => {
        bodies.push(await requestBody(init));
        if (kind === "stream" && bodies.length === 1) {
          return sse([created, failed()]);
        }
        return bodies.length === 1
          ? Response.json(
              { error: { code: "service_tier_not_allowed", message: "tier rejected" } },
              { status: 400 },
            )
          : sse([complete]);
      },
    });
    const source = { role: "user" as const, content: "Hello", timestamp: 1 };
    const options = {};
    const take = vi.fn(() => "YQ==");
    modelDictationRecording.set(options, {
      matchesInput: bindModelInputMessage(source),
      take,
      onCompleted() {},
    });
    const input = convertResponsesMessages(
      routed,
      {
        messages: [
          source,
          { role: "user", content: "Hello", timestamp: 2 },
          { role: "user", content: "Background result", timestamp: 3 },
        ],
      },
      new Set(),
    );
    const request = {
      model: routed.id,
      stream: true,
      service_tier: "priority",
      input,
    } satisfies Parameters<typeof createResponsesStreamWithRecovery>[0]["request"];
    for (const invalid of [
      structuredClone(input),
      input.slice(1),
      [...input, input[0]],
      ...["", "  \t"].map((text) => [{ ...input[0], content: [{ type: "input_text", text }] }]),
    ]) {
      await expect(
        prepareResponsesBody(
          routed,
          buildBaseOptions(routed, { ...options }),
        )({ ...request, input: invalid }),
      ).rejects.toThrow("cannot be replayed");
    }
    expect(take).not.toHaveBeenCalled();
    const strict = { ...routed, compat: { ...routed.compat, supportsStore: false } };
    const strictBody = await prepareResponsesBody(
      strict,
      buildBaseOptions(routed, { ...options }),
    )({ ...request, store: true });
    expect(JSON.parse(new TextDecoder().decode(strictBody.body))).not.toHaveProperty("store");
    const encodeBody = prepareResponsesBody(routed, buildBaseOptions(routed, { ...options }));
    const response = await createResponsesStreamWithRecovery({
      canRetryStream: () => true,
      client,
      model: routed,
      request,
      requestOptions: undefined,
      encodeBody,
      buildFullHistoryRequest: () => request,
    });
    const events: unknown[] = [];
    for await (const event of response.stream) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual(complete);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual({ ...bodies[0], service_tier: "default" });
    expect(bodies[1]?.input).toMatchObject([
      {
        content: [
          { type: "input_text" },
          { type: "input_audio", audio_url: "data:audio/wav;base64,YQ==" },
        ],
      },
      { content: [{ type: "input_text", text: "Hello" }] },
      { content: [{ type: "input_text", text: "Background result" }] },
    ]);
    await expect(encodeBody(request)).rejects.toThrow("cannot be replayed");
    expect(take).toHaveBeenCalledTimes(2);
  },
);
