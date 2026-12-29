import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createAiTransportHost, getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { streamSimpleOpenAICompletions } from "@openclaw/ai/internal/openai";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  expectedProfileThinking,
  expectedThinking,
} from "../../../test/helpers/expected-thinking-selection.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveSupportedThinkingLevel } from "../../auto-reply/thinking.js";
import {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "../../llm/providers/stream-wrappers/moonshot-thinking.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import { registerSingleProviderPlugin } from "../../plugin-sdk/plugin-test-runtime.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { hasProfileDefaultOrigin } from "../../plugins/provider-manifest-defaults.js";
import * as providerThinking from "../../plugins/provider-thinking.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { model, providerConfig } from "../model-catalog-fixtures.test-support.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../model-profile-thinking.test-support.js";
import {
  buildThinkingCatalog,
  resolveThinkingSelectionCore,
} from "../model-thinking-default-core.js";
import { resolveThinkingDefault } from "../model-thinking-default.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { completionChunk } from "../simple-completion.test-support.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import {
  createBundledStaticCatalogModelResolver,
  resolveManifestModelCatalogProviderAliasMetadata,
} from "./model.static-catalog.js";
import { resolveAttemptThinkLevel } from "./run/runtime-resolution.js";
import { prepareEmbeddedThinking } from "./utils.js";

const k3Profiles = [
  { modelId: "kimi-k3", profileId: "openclaw/moonshot-kimi-k3" },
  { modelId: "kimi-k3.1-pro", profileId: "openclaw/moonshot-kimi-k3-1-pro" },
  { modelId: "kimi-k3.1-pro-highspeed", profileId: "openclaw/moonshot-kimi-k3-1-pro" },
];

const requiredProfiles = [
  ...k3Profiles.map(({ modelId, profileId }) => ({ modelId, profileId, level: "max" as const })),
  {
    modelId: "kimi-k2.7-code",
    profileId: "openclaw/moonshot-kimi-k2-7-code",
    level: "low" as const,
  },
  {
    modelId: "kimi-k2.7-code-highspeed",
    profileId: "openclaw/moonshot-kimi-k2-7-code",
    level: "low" as const,
  },
];

function moonshotRoute(modelId: string) {
  const route = { provider: "moonshot", modelId, wireModelId: modelId };
  const selection = { provider: route.provider, model: route.modelId, agentRuntime: "openclaw" };
  return { route, selection };
}

registerAgentSessionLoopTestLifecycle();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeStateDatabaseForTest();
    vi.unstubAllEnvs();
    clearPluginMetadataLifecycleCaches();
    cleanup();
  }),
);

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
  const root = tempDirs.make("openclaw-moonshot-profile-");
  const bundled = path.join(root, "bundled");
  const plugin = path.join(bundled, "moonshot");
  const source = path.resolve(import.meta.dirname, "../../../extensions/moonshot");
  fs.mkdirSync(plugin, { recursive: true });
  for (const file of ["openclaw.plugin.json", "package.json"]) {
    fs.copyFileSync(path.join(source, file), path.join(plugin, file));
  }
  for (const entry of ["index.ts", "provider-discovery.ts"]) {
    fs.writeFileSync(path.join(plugin, entry), 'throw new Error("cold lookup loaded runtime");\n');
  }
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OPENCLAW_HOME", path.join(root, "home"));
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundled);
  vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
  vi.stubEnv("VITEST", "true");
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
});

it.each(requiredProfiles)(
  "distinguishes $modelId intent from required $level effort",
  ({ modelId, profileId, level }) => {
    const alternative = level === "low" ? "high" : "low";
    const { route, selection } = moonshotRoute(modelId);
    const projected = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true })(
      route,
    );
    expect(projected).toMatchObject({
      id: modelId,
      provider: "moonshot",
      api: "openai-completions",
      baseUrl: "https://api.moonshot.ai/v1",
      compat: { defaultThinkingLevel: level, thinkingRequired: true },
      thinkingLevelMap:
        level === "max"
          ? { off: null, low: null, max: "max" }
          : { off: null, minimal: null, medium: null, high: null },
    });
    expect(hasProfileDefaultOrigin(projected?.compat)).toBe(true);
    const params = { ...selection, cfg: {} };
    const preparedModelProfile = prepareCandidateModelProfile({ ...route, runtime: "openclaw" });
    expect(preparedModelProfile.modelProfile.resolved.profileId).toBe(profileId);
    expect(resolveThinkingSelectionCore({ ...params, preparedModelProfile })).toEqual(
      expectedProfileThinking(level, level, true),
    );
    const changed = prepareThinkingProfileFixture({ ...route, level: alternative });
    expect(resolveThinkingSelectionCore({ ...params, preparedModelProfile: changed })).toEqual(
      expectedProfileThinking(alternative, level, false),
    );
    const sibling = modelId.endsWith("-highspeed")
      ? modelId.slice(0, -"-highspeed".length)
      : modelId === "kimi-k3"
        ? "kimi-k3.1-pro"
        : `${modelId}-highspeed`;
    for (const stale of [{ wireModelId: sibling }, { catalogCanonicalModelId: sibling }]) {
      const previous = prepareThinkingProfileFixture({ ...route, ...stale, level: alternative });
      expect(resolveThinkingSelectionCore({ ...params, preparedModelProfile: previous })).toEqual(
        expectedThinking(level, level, true),
      );
    }
    const [row] = buildThinkingCatalog(params);
    expect(row?.compat?.defaultThinkingLevel).toBe(level);
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(true);
    expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  },
);

it.each(requiredProfiles)("preserves $modelId omission and session intent", async (leaf) => {
  const { modelId, profileId, level: required } = leaf;
  const alternative = required === "low" ? "high" : "low";
  const { route, selection } = moonshotRoute(modelId);
  const cold = expectDefined(
    createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true })(route),
    "cold Moonshot model",
  );
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: route.provider, artifactBasename: "index.js" });
  const owner = await registerSingleProviderPlugin(plugin);
  const normalized = expectDefined(
    owner.normalizeResolvedModel?.({ ...route, model: cold }),
    "Moonshot transport",
  );
  expect(hasProfileDefaultOrigin(normalized.compat)).toBe(true);
  const identity = {
    ...route,
    runtime: selection.agentRuntime,
    selectedModel: normalized,
    modelParams: normalized.params,
  };
  const automatic = prepareCandidateModelProfile(identity);
  const alternate = prepareThinkingProfileFixture({ ...route, level: alternative });
  const defaults = { modelProfile: profileId };
  const named = prepareCandidateModelProfile({ ...identity, config: { agents: { defaults } } });
  const masked = prepareCandidateModelProfile({
    ...identity,
    agentId: "main",
    config: { agents: { defaults, entries: { main: { modelProfile: "auto" } } } },
  });
  const startup = { ...route, model: normalized, agentRuntime: selection.agentRuntime };
  const catalog = { ...selection, catalog: [normalized] };
  {
    using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
    for (const available of [true, false]) {
      policy.mockImplementation(({ context }) =>
        available ? owner.resolveThinkingProfile?.(context) : undefined,
      );
      const rawDefault = resolveThinkingDefault({
        cfg: {},
        provider: route.provider,
        model: route.modelId,
        catalog: [{ provider: route.provider, id: route.modelId, reasoning: normalized.reasoning }],
      });
      expect(rawDefault).toBe(available ? "off" : "medium");
      const initial = resolveAttemptThinkLevel(prepareThinkingAttemptFixture(startup));
      expect(initial).toBe(required);
      for (const preparedModelProfile of [automatic, alternate, masked]) {
        expect(
          resolveAttemptThinkLevel(
            prepareThinkingAttemptFixture({ ...startup, preparedModelProfile }),
          ),
        ).toBe(initial);
      }
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...startup, preparedModelProfile: named }),
        ),
      ).toBe(required);
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            ...startup,
            preparedModelProfile: named,
            requested: "off",
          }),
        ),
      ).toBe(required);
      expect(resolveSupportedThinkingLevel({ ...catalog, level: rawDefault })).toBe(required);
    }
  }

  const requests: Request[] = [];
  const host = createAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("ok", route.modelId), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
    assert(wireModel.api === "openai-completions");
    return runWithAiTransportHost(host, () =>
      streamSimpleOpenAICompletions({ ...wireModel, api: "openai-completions" }, context, options),
    );
  });
  for (const [preparedModelProfile, level, requestedLevel] of [
    [automatic, undefined, required],
    [alternate, undefined, alternative],
    [alternate, "off", "off"],
  ] as const) {
    const selected = resolveThinkingSelectionCore({
      ...catalog,
      cfg: {},
      preparedModelProfile,
      level,
    });
    expect(selected).toStrictEqual({
      requestedLevel,
      level: required,
      supported: requestedLevel === required,
      ...(level === undefined ? { requestedProfileDefault: true } : {}),
    });
    const initial = resolveAttemptThinkLevel(
      prepareThinkingAttemptFixture({
        ...startup,
        preparedModelProfile,
        admittedLevel: selected.level,
      }),
    );
    expect(initial).toBe(required);
    const admitted = resolveSupportedThinkingLevel({
      ...catalog,
      preparedModelProfile,
      level: initial,
    });
    expect(admitted).toBe(required);
    const { providerThinkingLevel: thinkingLevel, agentCoreThinkingLevel } =
      prepareEmbeddedThinking(admitted, normalized);
    const { session, sessionManager } = await createTestSession({
      model: normalized,
      thinkingLevel: agentCoreThinkingLevel,
    });
    session.agent.streamFn = expectDefined(
      owner.wrapStreamFn?.({
        ...route,
        model: normalized,
        thinkingLevel,
        streamFn: session.agent.streamFn,
      }),
      "registered Moonshot wrapper",
    );
    let prefix: unknown[] | undefined;
    for (const prompt of preparedModelProfile === automatic ? ["hello", "again"] : ["hello"]) {
      await session.prompt(prompt);
      expect(session.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
      expect(streamMocks.streamSimple.mock.lastCall?.[2]?.reasoning).toBe(required);
      expect(requests).toHaveLength(1);
      const request = expectDefined(requests.shift(), "Moonshot request");
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://api.moonshot.ai/v1/chat/completions");
      const body: unknown = await request.json();
      expect(body).toMatchObject({ model: modelId, stream: true });
      if (required === "max") {
        expect(body).toHaveProperty("reasoning_effort", "max");
      } else {
        expect(body).not.toHaveProperty("reasoning_effort");
      }
      expect(body).not.toHaveProperty("thinking");
      expect(body).not.toHaveProperty("reasoning");
      assert(
        body && typeof body === "object" && "messages" in body && Array.isArray(body.messages),
      );
      expect(JSON.stringify(body.messages.at(-1))).toContain(prompt);
      if (prefix) {
        expect(body.messages.slice(0, prefix.length)).toStrictEqual(prefix);
      }
      prefix = body.messages;
    }
    expect(session.thinkingLevel).toBe(required);
    expect(
      sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    ).toEqual([required]);
  }
});

it.each(["moonshotai", "moonshot-ai"])(
  "canonicalizes %s before selecting the cold K3 profile",
  (alias) => {
    const { route, selection } = moonshotRoute("kimi-k3");
    const identity = resolveManifestModelCatalogProviderAliasMetadata({
      provider: alias,
      modelId: route.modelId,
    });
    expect(identity).toEqual({ provider: "moonshot" });
    const canonical = { ...route, provider: identity.provider };
    const row = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true })(
      canonical,
    );
    expect(row?.provider).toBe("moonshot");
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(true);
    const preparedModelProfile = prepareCandidateModelProfile({
      ...canonical,
      runtime: "openclaw",
    });
    expect(resolveThinkingSelectionCore({ ...selection, cfg: {}, preparedModelProfile })).toEqual(
      expectedProfileThinking("max", "max", true),
    );
    expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  },
);

it.each(k3Profiles)("forces $modelId max on the wire even if excluded", async ({ modelId }) => {
  const { route, selection } = moonshotRoute(modelId);
  const cfg = providerConfig(route.provider, {
    api: "openai-completions",
    baseUrl: "https://api.moonshot.ai/v1",
    models: [
      model(route.modelId, "Configured K3", { reasoning: true, thinkingLevelMap: { max: null } }),
    ],
  });
  const catalog = buildThinkingCatalog({ ...selection, cfg });
  const [row] = catalog;
  assert(row?.api === "openai-completions" && row.baseUrl === "https://api.moonshot.ai/v1");
  expect(row.thinkingLevelMap?.max).toBeNull();
  expect(row.compat?.defaultThinkingLevel).toBe("max");
  expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
  const params = { ...selection, cfg, catalog };
  const fallback = { requestedLevel: "off", level: "off", supported: false };
  expect(resolveThinkingSelectionCore(params)).toStrictEqual(fallback);
  const prepared = {
    ...params,
    preparedModelProfile: prepareCandidateModelProfile({ ...route, runtime: "openclaw" }),
  };
  const implicit = resolveThinkingSelectionCore(prepared);
  expect(implicit).toStrictEqual(fallback);
  expect(resolveThinkingSelectionCore({ ...prepared, level: "max" })).toStrictEqual(
    expectedThinking("max", "off", false),
  );

  const wire = makeProviderModelFixture<"openai-completions">({
    id: row.id,
    provider: row.provider,
    api: row.api,
    baseUrl: row.baseUrl,
    reasoning: row.reasoning,
    thinkingLevelMap: row.thinkingLevelMap,
    compat: row.compat,
  });
  const payload = { model: wire.id };
  const stream = createMoonshotThinkingWrapper(
    async (request, _context, options) => {
      await options?.onPayload?.(payload, request);
      return createAssistantMessageEventStream();
    },
    resolveMoonshotThinkingType({ configuredThinking: undefined, thinkingLevel: implicit.level }),
  );
  await stream(wire, { messages: [] });
  expect(payload).toStrictEqual({ model: modelId, reasoning_effort: "max" });
});

it.each([undefined, "off", "high", "max"] as const)(
  "preserves a configured K3 default of %s and its provenance",
  (level) => {
    const { route, selection } = moonshotRoute("kimi-k3");
    const cfg = providerConfig(route.provider, {
      api: "openai-completions",
      baseUrl: "https://api.moonshot.cn/v1",
      models: [
        model(route.modelId, "Configured K3", {
          reasoning: true,
          ...(level === undefined ? {} : { compat: { defaultThinkingLevel: level } }),
        }),
      ],
    });
    const params = {
      ...selection,
      cfg,
      preparedModelProfile: prepareCandidateModelProfile({ ...route, runtime: "openclaw" }),
    };
    const projected = createBundledStaticCatalogModelResolver({
      cfg,
      includeRuntimeDiscovery: true,
    })(route);
    expect(projected).toMatchObject({
      provider: "moonshot",
      api: "openai-completions",
      baseUrl: "https://api.moonshot.ai/v1",
      compat: { defaultThinkingLevel: "max", thinkingRequired: true },
    });
    expect(hasProfileDefaultOrigin(projected?.compat)).toBe(true);
    const [row] = buildThinkingCatalog(params);
    expect(row).toMatchObject({
      id: route.modelId,
      name: "Configured K3",
      provider: "moonshot",
      api: "openai-completions",
      baseUrl: "https://api.moonshot.cn/v1",
    });
    expect(row?.compat?.defaultThinkingLevel).toBe(level ?? "max");
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(level === undefined);
    expect(resolveThinkingSelectionCore(params)).toStrictEqual({
      requestedLevel: "max",
      level: "max",
      supported: true,
      ...(level === undefined ? { requestedProfileDefault: true } : {}),
    });
    if (level !== undefined) {
      expect(resolveThinkingSelectionCore({ ...params, level })).toStrictEqual(
        expectedThinking(level, "max", level === "max"),
      );
    }
  },
);
