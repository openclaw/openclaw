import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  streamOpenAIResponses,
  streamSimpleOpenAIResponses,
} from "../../../packages/ai/src/providers/openai-responses.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../packages/ai/src/transports/openai-responses-client.js";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import type { SdkResponse } from "../../../packages/ai/src/transports/openai-responses-sdk.test-support.js";
import { completedResponse } from "../../../packages/ai/src/transports/openai-stream-cases.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CacheRetention, Model, StreamOptions } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type { PreparedModelProfile } from "../model-profile.types.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { applyExtraParamsToAgent, resolvePreparedExtraParams } from "./extra-params.js";
import { parseCacheRetention } from "./prompt-cache-retention.js";

const wire = vi.hoisted(() => ({
  outcomes: [] as Array<Error | SdkResponse>,
  requests: [] as Array<Record<string, unknown>>,
  requestBodies: [] as Uint8Array<ArrayBuffer>[],
  headers: [] as Array<Record<string, string>>,
}));
// mock-isolation: capture Responses SDK requests without provider network calls.
vi.mock("openai", async () => {
  const { createResponsesSdkMock } =
    await import("../../../packages/ai/src/transports/openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(wire, {
    onConstruct: (options) => wire.headers.push(options.defaultHeaders ?? {}),
  });
});

const openaiModel = makeProviderModelFixture({
  id: "fixture-model",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
});

function cacheProfile(
  retention?: CacheRetention,
  runtime = "embedded",
  model: Model = openaiModel,
): PreparedModelProfile {
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "fixture", name: "cache" },
          spec: {
            common: {
              behavior: {
                chat: { defaults: { cache: retention === undefined ? {} : { retention } } },
              },
            },
          },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "fixture/cache" },
  )({
    providerId: model.provider,
    canonicalModelId: model.id,
    wireModelId: model.id,
    runtime,
    task: "chat",
  });
}

function prepare(
  params: {
    retention?: CacheRetention;
    model?: Model;
    modelProfile?: PreparedModelProfile;
    cfg?: OpenClawConfig;
    override?: Record<string, unknown>;
    plugin?: Partial<ProviderPlugin>;
  } = {},
) {
  const model = params.model ?? openaiModel;
  const cfg = params.cfg ?? {};
  const handle: ProviderRuntimePluginHandle = {
    provider: model.provider,
    modelId: model.id,
    config: cfg,
    plugin: { id: model.provider, label: "Cache fixture", auth: [], ...params.plugin },
  };
  const prepared = resolvePreparedExtraParams({
    cfg,
    provider: model.provider,
    modelId: model.id,
    agentId: "worker",
    model,
    providerRuntimeHandle: handle,
    modelProfile: Object.hasOwn(params, "modelProfile")
      ? params.modelProfile
      : cacheProfile(params.retention),
    profilePolicy: undefined,
    extraParamsOverride: params.override,
  });
  return { prepared, handle, model };
}

beforeEach(() => vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("post-review cache origin", () => {
  it.each(["anthropic", "anthropic-vertex", "amazon-bedrock-mantle"])(
    "preserves omitted, supplied and explicit cache inputs for %s",
    async (provider) => {
      const model = makeProviderModelFixture({
        id: "fixture-model",
        provider,
        api: "anthropic-messages",
        baseUrl: "https://cache.example.test",
      });
      const legacyDefault = provider === "amazon-bedrock-mantle" ? undefined : "short";
      const cases: Array<{
        params?: Record<string, unknown>;
        retention?: CacheRetention;
        defaultBlocked?: true;
        providerParams?: true;
        ttl?: "30m";
      }> = [
        {},
        { params: {} },
        { params: { fastMode: false }, retention: legacyDefault },
        { params: { cacheRetention: undefined } },
        {
          params: { cacheRetention: undefined },
          providerParams: true,
          retention: legacyDefault,
        },
        { params: { cacheRetention: "invalid" }, retention: legacyDefault, defaultBlocked: true },
        { params: { promptCacheTtl: "invalid" }, retention: legacyDefault, defaultBlocked: true },
        { params: { promptCacheTtl: "30m" }, retention: legacyDefault, ttl: "30m" },
        { params: { cacheControlTtl: "1h" }, retention: "long" },
        { params: { cacheControlTtl: "5m" }, retention: "short" },
        ...(["none", "short", "long"] as const).map((retention) => ({
          params: { cacheRetention: retention },
          retention,
        })),
      ];
      for (const testCase of cases) {
        const { prepared, handle } = prepare({
          model,
          modelProfile: undefined,
          override: testCase.params,
          plugin: testCase.providerParams
            ? { prepareExtraParams: ({ extraParams }) => ({ ...extraParams, ...testCase.params }) }
            : undefined,
        });
        const seen: Array<StreamOptions | undefined> = [];
        const agent: { streamFn: StreamFn } = {
          streamFn: (_model, _context, options) => {
            seen.push(options);
            return createAssistantMessageEventStream();
          },
        };
        const attached = attachModelProviderRuntimePluginHandle(model, handle);
        applyExtraParamsToAgent(
          agent,
          handle.config,
          provider,
          model.id,
          undefined,
          undefined,
          undefined,
          undefined,
          attached,
          undefined,
          undefined,
          { preparedExtraParams: prepared, cachePreference: { retention: "long" } },
        );
        await agent.streamFn(attached, { messages: [] });
        expect(seen[0]?.cacheRetention).toBe(testCase.retention);
        expect(Object.hasOwn(seen[0] ?? {}, "cacheRetention")).toBe(
          testCase.retention !== undefined,
        );
        expect(seen[0]?.cacheRetentionDefault).toBe(testCase.defaultBlocked ? undefined : "long");
        expect(Object.hasOwn(seen[0] ?? {}, "cacheRetentionDefault")).toBe(
          !testCase.defaultBlocked,
        );
        expect(seen[0]?.promptCacheTtl).toBe(testCase.ttl);
        const explicit = { cacheRetention: "none" as const };
        await agent.streamFn(attached, { messages: [] }, explicit);
        expect(seen[1]?.cacheRetention).toBe("none");
        expect(explicit).toEqual({ cacheRetention: "none" });
      }
    },
  );

  it.each(["prepared", "call"] as const)(
    "preserves an explicit %s Responses TTL above profile none",
    async (source) => {
      const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
      const { prepared, handle } = prepare({
        model,
        retention: "none",
        override: source === "prepared" ? { promptCacheTtl: "12h" } : undefined,
      });
      const requests: Array<ReturnType<typeof buildOpenAIResponsesParams>> = [];
      const base: StreamFn = (callModel, context, options) => {
        requests.push(buildOpenAIResponsesParams(callModel, context, options));
        return createAssistantMessageEventStream();
      };
      const agent: { streamFn: StreamFn } = { streamFn: base };
      const attached = attachModelProviderRuntimePluginHandle(model, handle);
      applyExtraParamsToAgent(
        agent,
        handle.config,
        model.provider,
        model.id,
        undefined,
        undefined,
        undefined,
        undefined,
        attached,
        undefined,
        undefined,
        { preparedExtraParams: prepared },
      );
      await agent.streamFn(
        attached,
        { messages: [] },
        source === "call" ? { promptCacheTtl: "12h" } : undefined,
      );
      expect(requests[0]?.prompt_cache_options).toEqual({ ttl: "12h" });
    },
  );

  it("keeps an explicitly disabled cache above an explicit TTL", () => {
    const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
    const options = { cacheRetention: "none" as const, promptCacheTtl: "12h" as const };
    const request = buildOpenAIResponsesParams(model, { messages: [] }, options);
    expect(request.prompt_cache_options).toBeUndefined();
  });

  it("keeps an existing explicit TTL without a profile", () => {
    const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
    const request = buildOpenAIResponsesParams(model, { messages: [] }, { promptCacheTtl: "12h" });
    expect(request.prompt_cache_options).toEqual({ ttl: "12h" });
  });

  it("does not opt a dual-capability proxy into one-hour markers", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      api: "openai-completions",
      provider: "fixture",
      baseUrl: "https://custom.invalid/v1",
      compat: {
        supportsPromptCacheKey: true,
        cacheControlFormat: "anthropic",
        supportsLongCacheRetention: true,
      },
    });
    const context = { messages: [], systemPrompt: "Fixture system prompt" };
    const baseline = buildOpenAICompletionsParams(model, context, {});
    const projected = buildOpenAICompletionsParams(model, context, {
      cacheRetention: parseCacheRetention(
        prepare({ model, retention: "long" }).prepared.cacheRetention,
      ),
    });
    expect(baseline.messages).toEqual(expect.any(Array));
    expect(JSON.stringify(baseline.messages)).toContain('"type":"ephemeral"');
    expect(JSON.stringify(baseline.messages)).not.toContain('"ttl":"1h"');
    expect(projected.messages).toEqual(baseline.messages);
  });

  it("retains explicit long markers on a dual-capability proxy", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      api: "openai-completions",
      provider: "fixture",
      baseUrl: "https://custom.invalid/v1",
      compat: {
        supportsPromptCacheKey: true,
        cacheControlFormat: "anthropic",
        supportsLongCacheRetention: true,
      },
    });
    const request = buildOpenAICompletionsParams(
      model,
      { messages: [], systemPrompt: "Fixture system prompt" },
      { cacheRetention: "long" },
    );
    expect(JSON.stringify(request.messages)).toContain('"ttl":"1h"');
  });
});

function preparedAgent(
  retention?: CacheRetention,
  stream?: StreamFn,
  planOverrides?: Partial<Parameters<typeof buildAgentRuntimePlan>[0]>,
  plugin?: Partial<ProviderPlugin>,
) {
  const model = makeProviderModelFixture({
    ...openaiModel,
    id: "gpt-6.1-sol",
    compat: { sendSessionIdHeader: true },
  });
  const modelProfile = cacheProfile(retention, "embedded", model);
  const { handle } = prepare({ model, modelProfile, plugin });
  const plan = buildAgentRuntimePlan({
    provider: model.provider,
    modelId: model.id,
    model,
    config: handle.config,
    workspaceDir: "/tmp/cache-profile-fixture",
    providerRuntimeHandle: {
      ...handle,
      modelId: model.id,
      prepared: true,
      workspaceDir: "/tmp/cache-profile-fixture",
    },
    modelProfile,
    ...planOverrides,
  });
  const agent = { streamFn: stream ?? createOpenAIResponsesTransportStreamFn() };
  const attached = attachModelProviderRuntimePluginHandle(model, handle);
  const cachePreference = () =>
    plan.transport.resolveCachePreference?.({
      provider: model.provider,
      modelId: model.id,
      model: attached,
    });
  applyExtraParamsToAgent(
    agent,
    handle.config,
    model.provider,
    model.id,
    undefined,
    undefined,
    undefined,
    undefined,
    attached,
    undefined,
    undefined,
    {
      preparedExtraParams: plan.transport.extraParams,
      cachePreference: cachePreference(),
    },
  );
  return { plan, agent, model: attached, modelProfile, cachePreference };
}

function completeWire() {
  wire.outcomes.push({
    data: (async function* () {
      yield completedResponse("resp_cache", []);
    })(),
    response: new Response(null, { status: 200 }),
  });
}

describe("prepared cache runtime consumer", () => {
  beforeEach(() => {
    wire.outcomes.length = 0;
    wire.requests.length = 0;
    wire.requestBodies.length = 0;
    wire.headers.length = 0;
  });
  it.each(["none", "short", "long"] as const)(
    "keeps %s and its real origin outside explicit extra params",
    (retention) => {
      const { plan, modelProfile, cachePreference } = preparedAgent(retention);
      expect(cachePreference()).toEqual({
        retention,
        origin: modelProfile.resolved.origins["/behavior/chat/defaults/cache/retention"],
      });
      expect(Object.isFrozen(cachePreference())).toBe(true);
      expect(Object.isFrozen(cachePreference()?.origin)).toBe(true);
      expect(cachePreference()).toBe(cachePreference());
      expect(plan.transport.extraParams).not.toHaveProperty("cacheRetention");
    },
  );
  it.each(["managed", "direct", "simple"] as const)(
    "serializes the prepared long default through %s Responses",
    async (route) => {
      const stream: StreamFn | undefined =
        route === "managed"
          ? undefined
          : (model, context, options) => {
              const requestModel: Model<"openai-responses"> = { ...model, api: "openai-responses" };
              return (route === "direct" ? streamOpenAIResponses : streamSimpleOpenAIResponses)(
                requestModel,
                context,
                options,
              );
            };
      const { agent, model } = preparedAgent("long", stream);
      completeWire();
      const result = await (
        await agent.streamFn(
          model,
          { messages: [] },
          { apiKey: "fixture-key", sessionId: "cache-session" },
        )
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(wire.requests[0]).toMatchObject({
        prompt_cache_key: "cache-session",
        prompt_cache_options: { ttl: "30m" },
        store: true,
      });
      expect(wire.requests[0]).not.toHaveProperty("cacheRetentionDefault");
      expect(wire.requestBodies).toHaveLength(1);
      expect(JSON.parse(new TextDecoder().decode(wire.requestBodies[0]))).toMatchObject({
        prompt_cache_options: { ttl: "30m" },
      });
    },
  );
  it.each([
    { retention: "none", source: "override" },
    { retention: "short", source: "override" },
    { retention: "long", source: "override" },
    { retention: "none", source: "provider" },
    { retention: "short", source: "provider" },
    { retention: "long", source: "provider" },
  ] as const)(
    "treats undefined $source options as absent for a $retention profile",
    async ({ retention, source }) => {
      const prepared: Pick<StreamOptions, "cacheRetention" | "promptCacheTtl"> = {
        cacheRetention: undefined,
        promptCacheTtl: undefined,
      };
      const { agent, model } = preparedAgent(
        retention,
        undefined,
        { extraParamsOverride: prepared },
        source === "provider"
          ? { prepareExtraParams: ({ extraParams }) => ({ ...extraParams, ...prepared }) }
          : undefined,
      );
      completeWire();
      const result = await (
        await agent.streamFn(
          model,
          { messages: [] },
          { apiKey: "fixture-key", sessionId: "cache-session" },
        )
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(wire.requests[0]?.prompt_cache_key).toBe(
        retention === "none" ? undefined : "cache-session",
      );
      expect(wire.requests[0]?.prompt_cache_options).toEqual(
        retention === "long" ? { ttl: "30m" } : undefined,
      );
      expect(wire.headers[0]?.session_id).toBe(retention === "none" ? undefined : "cache-session");
    },
  );
  it.each(
    (["none", "short", "long"] as const).flatMap((retention) =>
      ([undefined, "none", "short", "long"] as const).map((cacheRetentionDefault) => ({
        retention,
        cacheRetentionDefault,
      })),
    ),
  )(
    "preserves profile $retention with late default $cacheRetentionDefault",
    async ({ retention, cacheRetentionDefault }) => {
      const { agent, model } = preparedAgent(retention);
      completeWire();
      const options: StreamOptions = {
        apiKey: "fixture-key",
        sessionId: "cache-session",
        cacheRetentionDefault,
      };
      const result = await (await agent.streamFn(model, { messages: [] }, options)).result();
      const effective = cacheRetentionDefault ?? retention;
      expect(result.stopReason).toBe("stop");
      expect(wire.requests[0]?.prompt_cache_key).toBe(
        effective === "none" ? undefined : "cache-session",
      );
      expect(wire.requests[0]?.prompt_cache_options).toEqual(
        effective === "long" ? { ttl: "30m" } : undefined,
      );
      expect(wire.headers[0]?.session_id).toBe(effective === "none" ? undefined : "cache-session");
      expect(options.cacheRetentionDefault).toBe(cacheRetentionDefault);
      expect(options.cacheRetention).toBeUndefined();
    },
  );
  it("preserves custom delegation, late explicit options, and changed-route absence", async () => {
    const seen: Array<StreamOptions | undefined> = [];
    const custom = vi.fn<StreamFn>((_model, _context, options) => {
      seen.push(options);
      return createAssistantMessageEventStream();
    });
    const { agent, model } = preparedAgent("long", custom);
    const explicit = { cacheRetention: "none", promptCacheTtl: "12h" } as const;
    await agent.streamFn(model, { messages: [] }, explicit);
    await agent.streamFn({ ...model, id: "different-model" }, { messages: [] }, explicit);
    expect(custom).toHaveBeenCalledTimes(2);
    expect(seen[0]).toMatchObject({ ...explicit, cacheRetentionDefault: "long" });
    expect(seen[1]).toMatchObject(explicit);
    expect(seen[1]).not.toHaveProperty("cacheRetentionDefault");
    expect(explicit).not.toHaveProperty("cacheRetentionDefault");
  });
  it("omits the preference when the profile has no cache leaf", () => {
    expect(preparedAgent().cachePreference()).toBeUndefined();
  });
});

describe("prepared cache applicability and precedence", () => {
  it("uses the prepared transport profile while prompt selection remains deferred", () => {
    const { modelProfile } = preparedAgent("long");
    const { plan, cachePreference } = preparedAgent("long", undefined, {
      modelProfile: undefined,
      preparedModelProfile: { modelProfile, policy: undefined },
    });
    expect(plan.modelProfile).toBeUndefined();
    expect(cachePreference()?.retention).toBe("long");
  });
  it.each(["codex", "claude"])(
    "does not project an embedded transport preference for %s",
    (harnessRuntime) => {
      expect(
        preparedAgent("long", undefined, { harnessRuntime }).cachePreference(),
      ).toBeUndefined();
    },
  );
  it.each(["provider", "model", "task", "runtime"] as const)(
    "rejects a prepared profile with another %s",
    (mismatch) => {
      const { modelProfile } = preparedAgent("long");
      const context = {
        ...modelProfile.resolved.context,
        ...(mismatch === "provider" ? { providerId: "other" } : {}),
        ...(mismatch === "model" ? { canonicalModelId: "other" } : {}),
        ...(mismatch === "task" ? { task: "speech-synthesis" as const } : {}),
        ...(mismatch === "runtime" ? { runtime: "codex" } : {}),
      };
      const profile = { ...modelProfile, resolved: { ...modelProfile.resolved, context } };
      expect(
        preparedAgent("long", undefined, { modelProfile: profile }).cachePreference(),
      ).toBeUndefined();
    },
  );
  it("does not invent missing leaf origin", () => {
    const { modelProfile } = preparedAgent("long");
    const profile = { ...modelProfile, resolved: { ...modelProfile.resolved, origins: {} } };
    expect(preparedAgent("long", undefined, { modelProfile: profile }).cachePreference()).toEqual({
      retention: "long",
    });
  });
  it.each([
    {
      name: "prepared TTL",
      preference: "none",
      prepared: { promptCacheTtl: "12h" },
      late: {},
      ttl: "12h",
      key: true,
    },
    {
      name: "late TTL",
      preference: "none",
      prepared: {},
      late: { promptCacheTtl: "12h" },
      ttl: "12h",
      key: true,
    },
    {
      name: "late none",
      preference: "long",
      prepared: { cacheRetention: "long" },
      late: { cacheRetention: "none", promptCacheTtl: "12h" },
      ttl: undefined,
      key: false,
    },
    {
      name: "late short",
      preference: "long",
      prepared: { cacheRetention: "long" },
      late: { cacheRetention: "short" },
      ttl: undefined,
      key: true,
    },
    {
      name: "untranslated legacy long",
      preference: "none",
      prepared: { cacheControlTtl: "1h" },
      late: {},
      ttl: undefined,
      key: false,
    },
    {
      name: "untranslated legacy short",
      preference: "none",
      prepared: { cacheControlTtl: "5m" },
      late: {},
      ttl: undefined,
      key: false,
    },
    {
      name: "invalid explicit retention",
      preference: "none",
      prepared: { cacheRetention: "invalid" },
      late: {},
      ttl: undefined,
      key: true,
    },
    {
      name: "invalid explicit TTL",
      preference: "none",
      prepared: { promptCacheTtl: "invalid" },
      late: {},
      ttl: undefined,
      key: true,
    },
  ] as const)(
    "keeps $name above a prepared preference",
    async ({ preference, prepared, late, ttl, key }) => {
      wire.requests.length = 0;
      wire.requestBodies.length = 0;
      wire.headers.length = 0;
      const { agent, model } = preparedAgent(preference, undefined, {
        extraParamsOverride: prepared,
      });
      completeWire();
      const result = await (
        await agent.streamFn(
          model,
          { messages: [] },
          { apiKey: "fixture-key", sessionId: "cache-session", ...late },
        )
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(wire.requests[0]?.prompt_cache_key).toBe(key ? "cache-session" : undefined);
      expect(wire.requests[0]?.prompt_cache_options).toEqual(ttl ? { ttl } : undefined);
      expect(wire.headers[0]?.session_id).toBe(key ? "cache-session" : undefined);
    },
  );
});
