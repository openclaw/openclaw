import fs from "node:fs";
import path from "node:path";
import {
  configureAiTransportHost,
  getAiTransportHost,
  getDefaultAiTransportHost,
} from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createPluginModuleLoader } from "../plugins/loader-module-runtime.js";
import { createEmptyPluginMetadataSnapshot } from "../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../plugins/plugin-metadata-snapshot.types.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import "./ai-transport-runtime-host.js";
import {
  clearProviderPromptState,
  getProviderPromptState,
  readSessionForkContext,
  wrapStreamFnWithProviderPromptState,
} from "./embedded-agent-runner/provider-prompt-state.js";
import { applySessionForkRequest } from "./embedded-agent-runner/session-fork-request.js";
import { readRecordedModelServingContextLimit } from "./model-serving-context.js";
import { attachModelProviderLocalServiceReconciler as attachReconciler } from "./provider-local-service-reconcile.js";
import {
  attachModelProviderLocalService,
  ensureModelProviderLocalService,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import {
  attachModelProviderRequestRouteFacts,
  getModelProviderRequestRouteFacts,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

const owners: PluginMetadataSnapshotOwnerMaps = {
  ...createEmptyPluginMetadataSnapshot().owners,
  providerEndpoints: [
    { endpointClass: "openai-public", hosts: ["prepared.example"] },
    { endpointClass: "anthropic-public", hosts: ["projected.example"] },
  ],
  providerRequests: new Map([["openai", { family: "prepared-openai-family" }]]),
};

it("retains guarded defaults and configured observers across native SDK loading", async () => {
  const originalHost = getDefaultAiTransportHost();
  const requests: unknown[] = [];
  const fetchObserver = vi.fn<typeof fetch>(async (input, init) => {
    requests.push(await new Request(input, init).json());
    return new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "observed" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const buildModelFetch = () => fetchObserver;
  const model = attachModelProviderRequestRouteFacts(
    makeProviderModelFixture<"openai-completions">({
      id: "prepared-model",
      provider: "openai",
      api: "openai-completions",
      baseUrl: "https://prepared.example/v1",
    }),
    owners,
  );
  const unexpectedFetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected real fetch"));
  try {
    const retiredAuthority = new Error("Provider credential owner retired");
    const guardedFetch = originalHost.buildModelFetch(
      attachProviderAuthAuthority(model, () => {
        throw retiredAuthority;
      }),
    );
    if (!guardedFetch) {
      throw new Error("Guarded model fetch is not installed");
    }
    await expect(guardedFetch(`${model.baseUrl}/chat/completions`)).rejects.toThrow(
      retiredAuthority,
    );
    expect(unexpectedFetch).not.toHaveBeenCalled();

    configureAiTransportHost({ ...originalHost, buildModelFetch });
    const plugin = path.join(temp.make("native-fetch-observer-"), "index.cjs");
    fs.writeFileSync(plugin, `module.exports = require("openclaw/plugin-sdk/llm");`);
    const load = createPluginModuleLoader({ tryNative: true, pluginSdkResolution: "src" });
    const sdk = load(plugin) as typeof import("../plugin-sdk/llm.js");
    expect(getDefaultAiTransportHost().buildModelFetch).toBe(buildModelFetch);
    const response = await sdk.complete(
      model,
      { messages: [{ role: "user", content: "observer fixture", timestamp: 0 }] },
      { apiKey: "synthetic-observer-key" },
    );
    expect(response).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "observed" }],
    });
    expect(requests).toMatchObject([{ model: "prepared-model", stream: true }]);
    expect(fetchObserver).toHaveBeenCalledTimes(1);
    expect(unexpectedFetch).not.toHaveBeenCalled();
    expect(
      getDefaultAiTransportHost().resolveProviderRequestCapabilities({
        model,
        provider: model.provider,
        api: model.api,
        baseUrl: model.baseUrl,
        capability: "llm",
        transport: "stream",
      }),
    ).toMatchObject({
      endpointClass: "openai-public",
      knownProviderFamily: "prepared-openai-family",
    });
  } finally {
    unexpectedFetch.mockRestore();
    configureAiTransportHost(originalHost);
  }
});

it("keeps prepared metadata for headers, SSRF posture, and projected routes", () => {
  const model = attachModelProviderRequestRouteFacts(
    makeProviderModelFixture<"openai-responses">({
      id: "gpt-5.6-luna",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://prepared.example/v1",
    }),
    owners,
  );
  const host = getAiTransportHost();
  const route = { model, provider: model.provider, api: model.api, baseUrl: model.baseUrl };
  const request = { ...route, capability: "llm" as const, transport: "stream" as const };
  const capabilities = host.resolveProviderRequestCapabilities(request);
  const routeFacts = getModelProviderRequestRouteFacts(model);
  const requestPolicy = resolveProviderRequestPolicyConfig({ ...request, routeFacts });

  expect(host.resolveProviderRequestHeaders(route)).toMatchObject({ originator: "openclaw" });
  expect(capabilities).toMatchObject({
    endpointClass: "openai-public",
    knownProviderFamily: "prepared-openai-family",
  });
  expect(requestPolicy.trustConfiguredBaseUrlOrigin).toBe(false);
  const projected = host.inheritManagedTransport(model, {
    ...model,
    baseUrl: "https://projected.example/v1",
  });
  const projectedFacts = getModelProviderRequestRouteFacts(projected);

  expect(projectedFacts?.providerMetadataOwners).toBe(owners);
  expect(projectedFacts).toMatchObject({
    capabilities: { endpointClass: "anthropic-public" },
    providerOwner: "anthropic-public",
  });
});

it("reconciles the current source before fetching with a structured-cloned projection", async () => {
  const baseUrl = "http://127.0.0.1:12345/v1";
  const events: string[] = [];
  const model = makeProviderModelFixture<"openai-completions">({
    id: "local-model",
    provider: "local-projection",
    api: "openai-completions",
    baseUrl,
  });
  const service = { command: process.execPath, healthUrl: `${baseUrl}/health`, idleStopMs: 0 };
  const managed = attachModelProviderLocalService(model, service);
  const source = attachReconciler(managed, async () => {
    throw new Error("Stale source reconciler must not run");
  });
  const cloned = structuredClone(source);
  const currentSource = attachReconciler(source, async (context) => {
    expect(context.baseUrl).toBe(baseUrl);
    await Promise.resolve();
    events.push("current reconcile");
  });
  const projected = getAiTransportHost().inheritManagedTransport(currentSource, cloned);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${baseUrl}/health`) {
      return new Response("healthy");
    }
    expect(url).toBe(`${baseUrl}/chat/completions`);
    events.push("model fetch");
    return Response.json({ content: "ready" });
  });

  try {
    const lease = await ensureModelProviderLocalService(projected);
    try {
      expect(lease).toBeDefined();
      const response = await fetch(`${projected.baseUrl}/chat/completions`);
      expect(await response.json()).toEqual({ content: "ready" });
      expect(events).toEqual(["current reconcile", "model fetch"]);
    } finally {
      lease?.release();
    }
  } finally {
    await stopManagedProviderLocalServices();
    fetchSpy.mockRestore();
  }
});

type Payload = { max_tokens?: number };
type RejectedTurn = {
  configured?: number;
  window?: number;
  limit?: number;
  edit?: Payload | "remove";
  hook?: Payload;
};

// The server rejects every request. The last column has the cap of a fork started during each one.
// The estimate is 13,750 tokens, about that of an empty chat with the default prompt.
it.each<[string, RejectedTurn, unknown[], unknown[]]>([
  // A limit is remembered only if it also leaves later chats room for a longer first message.
  ["remembers a wide limit", { limit: 40_960 }, [32_768, 26_959, 13_479], [32_768, 5_000, 5_000]],
  ["ignores a tight limit", { window: 16_384 }, [32_768, 2_383, 1_191], [32_768, 5_000, 5_000]],
  // An unsent retry must not replace the rejected attempt, which guards against an identical one.
  ["blocks a restored cap", { limit: 40_960, hook: { max_tokens: 32_768 } }, [32_768], [32_768]],
  // 45,000 - 1 - 13,750: an automatic cap fits only its own request, so a fork uses its own.
  [
    "keeps an automatic cap from forks",
    { configured: 45_000, limit: 40_960 },
    [31_249, 26_959, 13_479],
    [5_000, 5_000, 5_000],
  ],
  // Otherwise a fork replays the parent's cap, or the lack of one.
  ["ignores the limit for a fixed cap", { edit: { max_tokens: 30_000 } }, [30_000], [30_000]],
  ["adds no cap to a fork", { edit: "remove" }, [undefined], [undefined]],
])("after a context rejection, %s", async (id, turn, caps, forks) => {
  const { configured = 128_000, window = 40_960, limit, edit, hook } = turn;
  const originalHost = getAiTransportHost();
  const model = {
    ...makeProviderModelFixture<"openai-completions">({
      id,
      provider: "limited-server",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:12346/v1",
      contextWindow: configured,
      maxTokens: 32_768,
    }),
    compat: { maxTokensField: "max_tokens" as const },
  };
  const message = `This model's maximum context length is ${window} tokens and your request has 14000 input tokens.`;
  const state = getProviderPromptState(id);
  let sentAttempt: typeof state.lastAttempt;
  const sentCaps: unknown[] = [];
  const forkCaps: unknown[] = [];
  const buildModelFetch = (): typeof fetch => async (input, init) => {
    const body: Payload & { messages: object[] } = await new Request(input, init).json();
    sentCaps.push(body.max_tokens);
    sentAttempt = state.lastAttempt;
    const { preparedRequest } = readSessionForkContext({ modelId: id, model, runId: id });
    const messages = [...body.messages, { role: "user", content: "side question" }];
    const fork: Record<string, unknown> = { messages, max_tokens: 5_000 };
    applySessionForkRequest(
      fork,
      { preparedRequest: preparedRequest?.body, ownOutputLimit: false },
      { api: model.api, allowedTools: [] },
    );
    forkCaps.push(fork.max_tokens);
    return Response.json({ error: { message } }, { status: 400 });
  };
  configureAiTransportHost({ ...originalHost, buildModelFetch });
  try {
    const send = wrapStreamFnWithProviderPromptState({
      state,
      effectiveContextTokenBudget: 128_000,
      streamFn: createOpenAICompletionsTransportStreamFn(),
      transformPayload: async (payload) => Object.assign({}, payload, hook),
    });
    const context = {
      messages: [{ role: "user" as const, content: "x".repeat(44_000), timestamp: 0 }],
    };
    const onPayload = (payload: unknown) => {
      // SAFETY: Chat Completions payloads are JSON objects.
      const body = payload as Payload;
      if (edit === "remove") {
        delete body.max_tokens;
      } else {
        Object.assign(body, edit);
      }
    };
    const stream = await send(model, context, { apiKey: "synthetic-key", onPayload });
    await stream.result();
    expect(sentCaps).toEqual(caps);
    expect(state.lastAttempt).toBe(sentAttempt);
    expect(forkCaps).toEqual(forks);
    expect(readRecordedModelServingContextLimit(model)?.tokens).toBe(limit);
    const moved = { ...model, baseUrl: "http://127.0.0.1:12347/v1" };
    expect(readRecordedModelServingContextLimit(moved)).toBeUndefined();
  } finally {
    clearProviderPromptState(id);
    configureAiTransportHost(originalHost);
  }
});
