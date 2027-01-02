import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { beforeAll, describe, expect, it } from "vitest";
import {
  applyExtraParamsToAgent,
  resolvePreparedExtraParams,
} from "../../src/agents/embedded-agent-runner/extra-params.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareOpenClawModelProfiles } from "../../src/agents/model-profile.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import { buildAgentRuntimePlan } from "../../src/agents/runtime-plan/build.js";
import type { StreamFn } from "../../src/agents/runtime/index.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { Model, StreamOptions } from "../../src/llm/types.js";
import { createAssistantMessageEventStream } from "../../src/llm/utils/event-stream.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "amazon-bedrock";
const profileId = "openclaw/amazon-bedrock-claude-cache";
const classId = "openclaw:amazon-bedrock-claude-cache";
const sonnet = "anthropic.claude-sonnet-5";
const dottedOpus = [
  { modelId: "anthropic.claude-opus-4.8-v1:0", canonicalModelId: undefined },
  { modelId: "us.anthropic.claude-opus-4.8-v1:0", canonicalModelId: "claude-opus-4-8-v1:0" },
] as const;
const shortOnly = "anthropic.claude-3-7-sonnet-20250219-v1:0";
const nova = "global.amazon.nova-2-lite-v1:0";
let plugin: ProviderPlugin;

beforeAll(async () => {
  plugin = await registerSingleProviderPlugin(await loadBundledProviderPlugin(provider));
});

function bedrockTarget(
  modelId: string,
  wireModelId: string,
  canonicalModelId: string | undefined,
  config: OpenClawConfig,
) {
  const handle = { provider, modelId, plugin, config, prepared: true } as const;
  const model = attachModelProviderRuntimePluginHandle(
    makeProviderModelFixture<"bedrock-converse-stream">({
      provider,
      id: wireModelId,
      api: "bedrock-converse-stream",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      params: canonicalModelId !== undefined ? { canonicalModelId } : undefined,
    }),
    handle,
  );
  return { model, handle };
}

function prepare({
  modelId = sonnet,
  wireModelId = modelId,
  canonicalModelId,
  config = {},
  override,
  previous,
  runtime = "openclaw",
}: {
  modelId?: string;
  wireModelId?: string;
  canonicalModelId?: string;
  config?: OpenClawConfig;
  override?: Record<string, unknown>;
  previous?: PreparedCandidateModelProfile;
  runtime?: string;
} = {}) {
  const { model, handle } = bedrockTarget(modelId, wireModelId, canonicalModelId, config);
  const plan = buildAgentRuntimePlan({
    provider,
    modelId,
    model,
    config,
    harnessRuntime: runtime,
    providerRuntimeHandle: handle,
    preparedAuthPlan: { providerForAuth: provider, authProfileProviderForAuth: provider },
    preparedModelProfile: previous,
    extraParamsOverride: override,
  });
  const cachePreference = plan.transport.resolveCachePreference?.({ provider, modelId, model });
  const seen: StreamOptions[] = [];
  const agent: { streamFn: StreamFn } = {
    streamFn(_model, _context, options) {
      seen.push(options ?? {});
      return createAssistantMessageEventStream();
    },
  };
  applyExtraParamsToAgent(
    agent,
    config,
    provider,
    modelId,
    override,
    undefined,
    undefined,
    undefined,
    model,
    undefined,
    undefined,
    { preparedExtraParams: plan.transport.extraParams, cachePreference },
  );
  async function capture(options?: StreamOptions, target: Model = model) {
    await agent.streamFn(target, { messages: [] }, options);
    expect(seen).toHaveLength(1);
    return seen.pop();
  }
  return { plan, model, cachePreference, capture };
}

describe("Bedrock Claude chat cache profile", () => {
  it.each([sonnet, "global.anthropic.claude-opus-5"])(
    "carries the registered class default through the Bedrock wrapper for %s",
    async (modelId) => {
      expect(plugin.id).toBe(provider);
      expect(plugin.resolveModelProfileClasses).toBeTypeOf("function");
      const { plan, cachePreference, capture } = prepare({
        modelId,
        override: { temperature: 0.25 },
      });
      const resolved = plan.modelProfile?.resolved;
      expect(resolved).toMatchObject({
        profileId,
        selection: { source: "class", binding: { selector: { classId } } },
        context: {
          providerId: provider,
          canonicalModelId: modelId,
          wireModelId: modelId,
          runtime: "embedded",
          task: "chat",
        },
      });
      expect(resolved?.ancestry.map((entry) => entry.profileId)).toEqual([
        "openclaw/base",
        profileId,
      ]);
      expect(cachePreference).toEqual({
        retention: "short",
        origin: { profileId, kind: "profile", packIdentity: "openclaw/built-in", inherited: false },
      });
      expect(plan.transport.extraParams).not.toHaveProperty("cacheRetention");
      expect(plan.transport.extraParams).not.toHaveProperty("cacheRetentionDefault");
      const options = await capture();
      expect(options).toMatchObject({ region: "us-east-1", cacheRetentionDefault: "short" });
      expect(options).not.toHaveProperty("cacheRetention");
      expect(options).not.toHaveProperty("temperature");
    },
  );

  it.each(dottedOpus)("selects $modelId automatically and explicitly", async (route) => {
    const automatic = prepare(route);
    expect(automatic.plan.modelProfile?.resolved).toMatchObject({
      profileId,
      selection: { source: "class", binding: { selector: { classId } } },
    });
    expect(automatic.cachePreference).toMatchObject({ retention: "short", origin: { profileId } });
    expect(await automatic.capture()).toHaveProperty("cacheRetentionDefault", "short");
    const config = { agents: { defaults: { modelProfile: profileId } } };
    const explicit = prepare({ ...route, config });
    expect(explicit.plan.modelProfile?.resolved).toMatchObject({
      profileId,
      selection: { source: "defaults-explicit" },
    });
    expect(explicit.cachePreference).toEqual(automatic.cachePreference);
    expect(await explicit.capture()).toHaveProperty("cacheRetentionDefault", "short");
  });

  it("forwards an alternate prepared long preference without making it explicit", async () => {
    const resolve = prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          {
            apiVersion: "agentprofiles.io/v2",
            kind: "AgentProfile",
            metadata: { namespace: "fixture", name: "long" },
            spec: {
              common: { behavior: { chat: { defaults: { cache: { retention: "long" } } } } },
            },
          },
        ],
        bindings: [],
      },
      { fallbackProfileId: "fixture/long" },
    );
    const modelProfile = resolve({
      providerId: provider,
      canonicalModelId: sonnet,
      wireModelId: sonnet,
      runtime: "embedded",
      task: "chat",
    });
    const { plan, cachePreference, capture } = prepare({
      previous: { modelProfile, policy: plugin },
    });
    expect(plan.modelProfile).toBe(modelProfile);
    expect(cachePreference).toMatchObject({
      retention: "long",
      origin: { profileId: "fixture/long" },
    });
    const options = await capture();
    expect(options).toHaveProperty("cacheRetentionDefault", "long");
    expect(options).not.toHaveProperty("cacheRetention");
  });

  const direct = { modelId: sonnet, wireModelId: sonnet, canonicalModelId: undefined };
  const longPoint = { cachePoint: { type: "default", ttl: "1h" } };
  it.each([
    { ...direct, retention: "none", point: undefined },
    { ...direct, retention: "long", point: longPoint },
    ...dottedOpus.map(({ modelId, canonicalModelId }) => ({
      modelId,
      wireModelId: modelId,
      canonicalModelId,
      retention: "long" as const,
      point: longPoint,
    })),
    { ...direct, wireModelId: nova, retention: "long", point: undefined },
    {
      modelId: sonnet,
      wireModelId: "opaque-deployment",
      canonicalModelId: "claude-sonnet-5",
      retention: "none",
      point: { cachePoint: { type: "default" } },
    },
  ] as const)(
    "prepares native checkpoints for $modelId on $wireModelId with $retention",
    async ({ modelId, wireModelId, canonicalModelId, retention, point }) => {
      await withEnvAsync(
        { OPENCLAW_CACHE_RETENTION: undefined, AWS_BEDROCK_SKIP_AUTH: "1" },
        async () => {
          const alternateId = "fixture/alternate-cache";
          const resolve = prepareOpenClawModelProfiles(
            {
              schemaVersion: 2,
              profiles: [
                {
                  apiVersion: "agentprofiles.io/v2",
                  kind: "AgentProfile",
                  metadata: { namespace: "fixture", name: "base" },
                  spec: {},
                },
                {
                  apiVersion: "agentprofiles.io/v2",
                  kind: "AgentProfile",
                  metadata: { namespace: "fixture", name: "alternate-cache" },
                  extends: "fixture/base",
                  spec: {
                    common: { behavior: { chat: { defaults: { cache: { retention } } } } },
                  },
                },
              ],
              bindings: [{ profileId: alternateId, selector: { classId } }],
            },
            { fallbackProfileId: "fixture/base" },
          );
          const modelProfile = resolve({
            providerId: provider,
            canonicalModelId: modelId,
            wireModelId,
            runtime: "embedded",
            task: "chat",
            classes: [classId],
          });
          expect(modelProfile.resolved.selection.source).toBe("class");
          expect(modelProfile.resolved.ancestry.map((entry) => entry.profileId)).toEqual([
            "fixture/base",
            alternateId,
          ]);
          const { plan, model, cachePreference } = prepare({
            modelId,
            wireModelId,
            canonicalModelId,
            previous: { modelProfile, policy: plugin, catalogCanonicalModelId: canonicalModelId },
          });
          expect(plan.modelProfile).toBe(modelProfile);
          expect(cachePreference).toMatchObject({
            retention,
            origin: { profileId: alternateId, kind: "profile", inherited: false },
          });
          const native = plugin.createStreamFn?.({ provider, modelId, model });
          if (!native) {
            throw new Error("expected the registered native Bedrock stream");
          }
          const agent = { streamFn: native };
          applyExtraParamsToAgent(
            agent,
            {},
            provider,
            modelId,
            undefined,
            undefined,
            undefined,
            undefined,
            model,
            undefined,
            undefined,
            { preparedExtraParams: plan.transport.extraParams, cachePreference },
          );
          const payloads: unknown[] = [];
          const stop = new Error("fixture stopped before Bedrock send");
          const result = await agent.streamFn(
            model,
            { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
            {
              onPayload(payload, target) {
                expect(target).toBe(model);
                payloads.push(payload);
                throw stop;
              },
            },
          );
          expect(await result.result()).toMatchObject({
            stopReason: "error",
            errorMessage: stop.message,
          });
          expect(payloads).toHaveLength(1);
          expect(payloads[0]).toMatchObject({
            modelId: wireModelId,
            messages: [
              { role: "user", content: point ? [{ text: "Hello" }, point] : [{ text: "Hello" }] },
            ],
          });
          expect(payloads[0]).not.toHaveProperty("cacheRetention");
          expect(payloads[0]).not.toHaveProperty("cacheRetentionDefault");
        },
      );
    },
  );

  it("keeps configured, request and late cache settings above the profile", async () => {
    const config = { agents: { defaults: { params: { cacheRetention: "long" } } } };
    expect(await prepare({ config }).capture()).toMatchObject({
      cacheRetention: "long",
      cacheRetentionDefault: "short",
    });
    const { capture } = prepare({ config, override: { cacheRetention: "none" } });
    expect(await capture()).toMatchObject({
      cacheRetention: "none",
      cacheRetentionDefault: "short",
    });
    expect(await capture({ cacheRetention: "long", cacheRetentionDefault: "none" })).toMatchObject({
      cacheRetention: "long",
      cacheRetentionDefault: "none",
    });
    expect(await prepare({ override: { cacheControlTtl: "1h" } }).capture()).toMatchObject({
      cacheRetention: "long",
      cacheRetentionDefault: "short",
    });
  });

  it.each([
    { modelId: shortOnly },
    { modelId: nova },
    { modelId: "claude-sonnet-5" },
    { modelId: "opaque-deployment", canonicalModelId: "claude-sonnet-5" },
    { modelId: `arn:aws:bedrock:us-east-1::foundation-model/${sonnet}` },
  ])("leaves $modelId outside the cache class", async (route) => {
    const { plan, cachePreference, capture } = prepare(route);
    expect(plan.modelProfile?.resolved.profileId).toBe("openclaw/base");
    expect(cachePreference).toBeUndefined();
    expect(await capture()).not.toHaveProperty("cacheRetentionDefault");
  });

  it.each(["", shortOnly])(
    "uses catalog backing %j when resolving standalone transport params",
    (canonicalModelId) => {
      const cfg = { agents: { defaults: { modelProfile: profileId } } };
      const { model } = bedrockTarget(sonnet, sonnet, canonicalModelId, cfg);
      const params = { cfg, provider, modelId: sonnet, model };
      expect(() => resolvePreparedExtraParams(params)).toThrow("Explicit profile does not apply");
      expect(resolvePreparedExtraParams({ ...params, modelProfile: undefined })).toEqual({});
    },
  );

  it.each([
    { modelId: "opaque-deployment", wireModelId: sonnet, canonicalModelId: "claude-sonnet-5" },
    { modelId: sonnet, canonicalModelId: "" },
    { modelId: sonnet, runtime: "claude-cli" },
    {
      modelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/assistant",
      canonicalModelId: "claude-sonnet-5",
    },
  ])("rejects explicit and automatic cache selection for %j", (route) => {
    const { plan, cachePreference } = prepare(route);
    expect(plan.modelProfile?.resolved.profileId).toBe("openclaw/base");
    expect(cachePreference).toBeUndefined();
    const configured = () =>
      prepare({ ...route, config: { agents: { defaults: { modelProfile: profileId } } } });
    if (route.runtime) {
      expect(configured().plan.modelProfile?.resolved.profileId).toBe("openclaw/base");
    } else {
      expect(configured).toThrow("Explicit profile does not apply");
    }
  });

  it("leaves a mixed route to the shared GPT-5 class", async () => {
    const { plan, cachePreference, capture } = prepare({
      modelId: `${sonnet}-v1:0/gpt-5.4`,
      canonicalModelId: "claude-sonnet-5",
    });
    expect(plan.modelProfile?.resolved.profileId).toBe("openclaw/gpt-5");
    expect(cachePreference).toBeUndefined();
    expect(await capture()).not.toHaveProperty("cacheRetentionDefault");
  });

  it("drops a prepared leaf when catalog facts or configured selection change", async () => {
    const previous = prepareCandidateModelProfile({
      provider,
      modelId: sonnet,
      wireModelId: sonnet,
      runtime: "openclaw",
      policy: plugin,
    });
    expect(previous.modelProfile.resolved.profileId).toBe(profileId);
    for (const route of [
      { canonicalModelId: shortOnly },
      { config: { agents: { defaults: { modelProfile: "openclaw/base" } } } },
    ]) {
      const { plan, cachePreference, capture } = prepare({ previous, ...route });
      expect(plan.modelProfile?.resolved.profileId).toBe("openclaw/base");
      expect(cachePreference).toBeUndefined();
      expect(await capture()).not.toHaveProperty("cacheRetentionDefault");
    }
  });

  it("checks the selected route again at both plan and stream time", async () => {
    const { plan, model, cachePreference, capture } = prepare();
    expect(cachePreference?.retention).toBe("short");
    for (const change of [
      { id: nova },
      { provider: "anthropic" },
      { api: "anthropic-messages" },
      { baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com" },
    ]) {
      const target = { ...model, ...change };
      expect(
        plan.transport.resolveCachePreference?.({ provider, modelId: sonnet, model: target }),
      ).toBeUndefined();
      expect(await capture(undefined, target)).not.toHaveProperty("cacheRetentionDefault");
    }
    expect(await capture()).toHaveProperty("cacheRetentionDefault", "short");
  });
});
