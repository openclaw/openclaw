import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it, vi } from "vitest";
import { wrapLmstudioInferencePreload } from "./stream.js";
import { listedModel, streamModel } from "./stream.test-support.js";

const loads = vi.hoisted(() => [] as Array<{ timeoutMs: number; body: unknown }>);

vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-transport-runtime")>()),
  buildGuardedModelFetch:
    (_model: unknown, timeoutMs: number) => async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) {
        loads.push({
          timeoutMs,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
      }
      return await fetch(url, init);
    },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  loads.length = 0;
});

it.each([
  { needsLoad: false, replacePayload: true },
  { needsLoad: true, timeoutSeconds: 300 },
  { needsLoad: true, timeoutSeconds: 300, timeoutMs: 180_000 },
  { needsLoad: true, failure: "timeout" },
  { needsLoad: true, failure: "http" },
])(
  "routes instances: load=$needsLoad replace=$replacePayload failure=$failure seconds=$timeoutSeconds ms=$timeoutMs",
  async ({ needsLoad, replacePayload: replace, failure, timeoutSeconds, timeoutMs }) => {
    const key = "qwen3.5-0.8b";
    const instanceId = "openclaw-long-context";
    let discoveryUnavailable = false;
    const loaded_instances = [
      { id: key, config: { context_length: 4096 } },
      ...(!needsLoad ? [{ id: instanceId, config: { context_length: 16384 } }] : []),
    ];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/api/v1/models/load")) {
        if (failure === "timeout") {
          throw new DOMException("Load request timed out", "TimeoutError");
        }
        if (failure === "http") {
          return Response.json({ error: "load unavailable" }, { status: 503 });
        }
        return Response.json({ status: "loaded", instance_id: instanceId });
      }
      if (discoveryUnavailable) {
        throw new Error("discovery temporarily unavailable");
      }
      return Response.json(listedModel(key, 262144, loaded_instances));
    });
    const payload: Record<string, unknown> = { model: key };
    const streamFn = vi.fn<StreamFn>(async (model, _context, options) => {
      expect((await options?.onPayload?.(payload, model)) ?? payload).toEqual({
        model: instanceId,
        ...(replace ? { temperature: 0.25 } : {}),
      });
      const stream = createAssistantMessageEventStream();
      stream.end();
      return stream;
    });
    const baseUrl = `http://instance-${needsLoad}-${replace}-${failure}-${timeoutSeconds}-${timeoutMs}.localhost:1234/v1`;
    const wrapped = wrapLmstudioInferencePreload({
      provider: "lmstudio",
      modelId: key,
      config: { models: { providers: { lmstudio: { baseUrl, timeoutSeconds, models: [] } } } },
      streamFn,
    });
    const model = streamModel(baseUrl, { id: key });
    const onPayload = async () => (replace ? { model: key, temperature: 0.25 } : undefined);
    if (failure) {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now");
      const errorBody = JSON.stringify({ requestedContextLength: 16384 });
      const errorMessage = expect.stringMatching(
        /LM Studio could not load "qwen3\.5-0\.8b" with 16384 context tokens.*retry/,
      );
      const error = { model: key, errorCode: "model_load_failed", errorBody, errorMessage };
      for (const time of [now, now, now + 60_001]) {
        clock.mockReturnValue(time);
        discoveryUnavailable = time !== now;
        const events = [];
        for await (const event of await wrapped(
          model,
          { messages: [] },
          { onPayload, apiKey: "fixture-key" },
        )) {
          events.push(event);
        }
        expect(events).toMatchObject([{ type: "error", reason: "error", error }]);
      }
      expect(streamFn).not.toHaveBeenCalled();
    } else {
      await wrapped(model, { messages: [] }, { onPayload, timeoutMs, apiKey: "fixture-key" });
      expect([model.id, streamFn.mock.calls[0]?.[0].id]).toEqual([key, key]);
    }
    const timeout = timeoutMs ?? (timeoutSeconds ? timeoutSeconds * 1000 : 120_000);
    expect(loads).toEqual(
      needsLoad ? [{ timeoutMs: timeout, body: { model: key, context_length: 16384 } }] : [],
    );
  },
);

it.each(["loaded", "cold", "embedding-only"])(
  "keeps embedding variants out of chat preload (%s)",
  async (scenario) => {
    const alias = "shared@q4_k_m";
    const baseUrl = `http://variant-${scenario}.localhost:1234/v1`;
    const chat = {
      type: "llm",
      key: "chat",
      variants: [alias],
      max_context_length: 16384,
      loaded_instances:
        scenario === "loaded" ? [{ id: "chat-instance", config: { context_length: 16384 } }] : [],
    };
    const embedding = {
      type: "embedding",
      key: "embed",
      selected_variant: alias,
      max_context_length: 512,
      loaded_instances: [{ id: "embed-instance", config: { context_length: 512 } }],
    };
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/load")
        ? Response.json({ status: "loaded", instance_id: "chat-instance" })
        : Response.json({
            models: scenario === "embedding-only" ? [embedding] : [embedding, chat],
          }),
    );
    const sent: string[] = [];
    const wrapped = wrapLmstudioInferencePreload({
      provider: "lmstudio",
      modelId: alias,
      streamFn: async (model, _context, options) => {
        const payload = { model: model.id };
        await options?.onPayload?.(payload, model);
        sent.push(payload.model);
        const stream = createAssistantMessageEventStream();
        stream.end();
        return stream;
      },
    });
    await wrapped(streamModel(baseUrl, { id: alias }), { messages: [] }, { apiKey: "fixture-key" });
    expect(sent).toEqual([scenario === "embedding-only" ? alias : "chat-instance"]);
    expect(loads.map((entry) => entry.body)).toEqual(
      scenario === "cold" ? [{ model: "chat", context_length: 16384 }] : [],
    );
  },
);

it.each(["preferred", "short", "missing", "cold", "canonical", "other-task"] as const)(
  "routes a requested instance: %s",
  async (scenario) => {
    const requested = "Bench";
    const baseUrl = `http://explicit-${scenario}.localhost:1234/v1`;
    const instances = [
      ...(scenario === "cold" ? [] : [{ id: "sibling", config: { context_length: 32768 } }]),
      {
        id: requested,
        config:
          scenario === "missing"
            ? {}
            : { context_length: scenario === "short" || scenario === "cold" ? 4096 : 16384 },
      },
    ];
    const models = [
      {
        key: "owner",
        type: scenario === "other-task" ? "embedding" : "llm",
        loaded_instances: instances,
        max_context_length: 32768,
      },
      ...(scenario === "canonical"
        ? [
            {
              key: requested,
              type: "llm",
              loaded_instances: [{ id: "canonical-long", config: { context_length: 16384 } }],
            },
          ]
        : []),
    ];
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/load")
        ? Response.json({ status: "loaded", instance_id: "new" })
        : Response.json({ models }),
    );
    const sent: unknown[] = [];
    const wrapped = wrapLmstudioInferencePreload({
      provider: "lmstudio",
      modelId: requested,
      streamFn: async (model, _context, options) => {
        const payload = { model: model.id };
        sent.push((await options?.onPayload?.(payload, model)) ?? payload);
        const stream = createAssistantMessageEventStream();
        stream.end();
        return stream;
      },
    });
    await wrapped(
      streamModel(baseUrl, { id: requested }),
      { messages: [] },
      { apiKey: "fixture-key", onPayload: async () => ({ model: requested }) },
    );
    expect(loads.map((x) => x.body)).toEqual(
      scenario === "cold" ? [{ model: "owner", context_length: 16384 }] : [],
    );
    const expected = {
      preferred: requested,
      short: "sibling",
      missing: "sibling",
      cold: "new",
      canonical: "canonical-long",
      "other-task": requested,
    };
    expect(sent).toEqual([{ model: expected[scenario] }]);
  },
);
