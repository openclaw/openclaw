import { resolveAnthropicEphemeralCacheControl } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CacheRetention, Model } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type { PreparedModelProfile } from "../model-profile.types.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import {
  applyExtraParamsToAgent,
  resolveExtraParams,
  resolvePreparedExtraParams,
} from "./extra-params.js";
import { parseCacheRetention } from "./prompt-cache-retention.js";

const openaiModel = makeProviderModelFixture({
  id: "fixture-model",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
});

function cacheProfile(retention?: CacheRetention, runtime = "embedded"): PreparedModelProfile {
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
  )({ providerId: "openai", canonicalModelId: "fixture-model", runtime, task: "chat" });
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

describe("cache profile preparation", () => {
  it.each([
    { provider: "fixture", api: "anthropic-messages", id: "claude-fixture" },
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "amazon.nova-pro-v1:0" },
    { provider: "google", api: "google-generative-ai", id: "gemini-3-pro" },
  ])("does not lower profile defaults for $provider/$api", (route) => {
    const model = makeProviderModelFixture({ ...route, baseUrl: "https://fixture.invalid" });
    expect(prepare({ model, retention: "long" }).prepared).toEqual({});
  });

  it("does not promote implicit environment retention to an explicit custom-host TTL", () => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
    const model = makeProviderModelFixture({
      id: "claude-fixture",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://custom.invalid/v1",
    });
    const baseline = resolveAnthropicEphemeralCacheControl(
      model.baseUrl,
      parseCacheRetention(prepare({ model, modelProfile: undefined }).prepared.cacheRetention),
    );
    expect(baseline).toEqual({ type: "ephemeral" });
    const projected = resolveAnthropicEphemeralCacheControl(
      model.baseUrl,
      parseCacheRetention(prepare({ model, retention: "short" }).prepared.cacheRetention),
    );
    expect(projected).toEqual(baseline);
  });

  it("exposes the typed cache preference without projecting it as an explicit override", () => {
    let observed: CacheRetention | undefined;
    const result = resolveExtraParams({
      cfg: {},
      provider: "openai",
      modelId: "fixture-model",
      modelProfile: cacheProfile("none"),
      profilePolicy: {
        prepareModelProfileExtraParams({ defaults, extraParams }) {
          observed = defaults?.cache?.retention;
          return { ...extraParams };
        },
      },
    });
    expect(observed).toBe("none");
    expect(result).toBeUndefined();
  });
  it.each(["none", "short", "long"] as const)(
    "projects an eligible %s profile default",
    (retention) => {
      expect(prepare({ retention }).prepared).toEqual({ cacheRetention: retention });
    },
  );

  it.each(["none", "short", "long"] as const)(
    "keeps explicit %s above a profile and environment",
    (retention) => {
      vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
      expect(
        prepare({ retention: "none", override: { cacheRetention: retention } }).prepared,
      ).toEqual({ cacheRetention: retention });
    },
  );

  it.each(["none", "short"] as const)("keeps the environment above profile %s", (retention) => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
    expect(prepare({ retention }).prepared).toEqual({ cacheRetention: "long" });
  });

  it("does not extend the existing environment vocabulary", () => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "none");
    expect(prepare({ retention: "long" }).prepared).toEqual({ cacheRetention: "long" });
  });

  it("keeps config layers and run overrides above the profile", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          params: { cacheRetention: "none" },
          models: { "openai/fixture-model": { params: { cacheRetention: "short" } } },
        },
        entries: {
          worker: {
            models: { "openai/fixture-model": { params: { cacheRetention: "long" } } },
            params: { cacheRetention: "none" },
          },
        },
      },
    };
    expect(prepare({ retention: "long", cfg }).prepared.cacheRetention).toBe("none");
    expect(
      prepare({ retention: "none", cfg, override: { cacheRetention: "short" } }).prepared
        .cacheRetention,
    ).toBe("short");
  });

  it.each(["5m", "1h"] as const)(
    "keeps eligible legacy %s above the profile and environment",
    (cacheControlTtl) => {
      vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
      const model = makeProviderModelFixture({
        provider: "anthropic",
        id: "claude-fixture",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      });
      expect(prepare({ model, retention: "none", override: { cacheControlTtl } }).prepared).toEqual(
        {
          cacheControlTtl,
          cacheRetention: cacheControlTtl === "5m" ? "short" : "long",
        },
      );
    },
  );

  it("does not reinterpret legacy TTL as OpenAI retention", () => {
    expect(prepare({ retention: "none", override: { cacheControlTtl: "1h" } }).prepared).toEqual({
      cacheControlTtl: "1h",
      cacheRetention: "none",
    });
  });

  it.each([undefined, "standard"])(
    "preserves omission or invalid explicit input %s without normalization",
    (cacheRetention) => {
      const prepared = prepare({ retention: "long", override: { cacheRetention } }).prepared;
      expect(prepared.cacheRetention).toBe(cacheRetention === undefined ? "long" : cacheRetention);
    },
  );

  it("does not manufacture a value for omitted, deferred, or native profiles", () => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
    expect(prepare().prepared).toEqual({});
    expect(prepare({ modelProfile: undefined }).prepared).toEqual({});
    expect(prepare({ modelProfile: cacheProfile("long", "codex") }).prepared).toEqual({});
  });

  it("does not expand endpoint eligibility", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      baseUrl: "https://custom.invalid/v1",
    });
    expect(prepare({ model, retention: "long" }).prepared).toEqual({});
  });

  it("honors existing explicit compatibility eligibility", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      provider: "fixture",
      api: "openai-completions",
      baseUrl: "https://custom.invalid/v1",
      compat: { supportsPromptCacheKey: true },
    });
    expect(prepare({ model, retention: "none" }).prepared).toEqual({ cacheRetention: "none" });
  });

  it("keeps provider preparation and transport overrides above the profile", () => {
    expect(
      prepare({
        retention: "long",
        plugin: {
          prepareExtraParams: ({ extraParams }) => ({ ...extraParams, cacheRetention: "short" }),
          extraParamsForTransport: () => ({ patch: { cacheRetention: "none" } }),
        },
      }).prepared,
    ).toEqual({ cacheRetention: "none" });
  });

  it("forwards a default while preserving final call overrides and actual-model eligibility", async () => {
    const { prepared, handle, model } = prepare({ retention: "long" });
    const base = vi.fn<StreamFn>(() => createAssistantMessageEventStream());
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
    await agent.streamFn(attached, { messages: [] });
    await agent.streamFn(attached, { messages: [] }, { cacheRetention: "none" });
    await agent.streamFn(
      makeProviderModelFixture({ ...model, baseUrl: "https://custom.invalid/v1" }),
      { messages: [] },
    );
    expect(base.mock.calls.map((args) => args[2]?.cacheRetention)).toEqual([
      "long",
      "none",
      undefined,
    ]);
  });
});
