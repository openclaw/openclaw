import { readFileSync } from "node:fs";
import { prepareModelRequestBody } from "@openclaw/ai/internal/model-request-body";
import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  parseAgentProfileV2Yaml,
  type AgentProfileV2Resource,
  type AgentProfileV2BindingSelector,
} from "agentprofiles";
import { transform } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildOpenAIResponsesParams } from "../../packages/ai/src/transports/openai-responses-params-internal.js";
import {
  generateModelProfileModules,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";
import { intersectProfileScopes } from "../../scripts/lib/model-profile-scope.mjs";
import type { ProviderModelProfilePolicy } from "../../src/agents/model-profile.types.js";
import type { StreamFn } from "../../src/agents/runtime/index.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
      files.get(String(args[0])) ?? actual.readFileSync(...args),
  };
});

const root = new URL("../../", import.meta.url);
const baseSource = "src/agents/model-profiles/base.yml";
const manifestSource = "extensions/synthetic/openclaw.plugin.json";
const cacheSource = "extensions/synthetic/model-profiles/cache.yml";
const thinkingSource = "extensions/synthetic/model-profiles/thinking.yml";
const provider = "synthetic-chat";
const cacheClass = "openclaw:synthetic-cache";
const thinkingClass = "openclaw:synthetic-thinking";
const cache = [
  "FAST",
  cacheSource,
  { provider, classId: cacheClass, fallback: "cacheRetention" },
] as const satisfies ProfileSource;
const thinking = [
  "DEEP",
  thinkingSource,
  { provider, classId: thinkingClass, fallback: "defaultThinkingLevel" },
] as const satisfies ProfileSource;

function put(path: string, value: unknown) {
  files.set(new URL(path, root).href, JSON.stringify(value));
}

function resource(name: string) {
  return {
    apiVersion: "agentprofiles.io/v2",
    kind: "AgentProfile",
    metadata: { namespace: "openclaw", name },
  };
}

function runtimeJson(profile: ReturnType<typeof parseAgentProfileV2Yaml>) {
  const { sources: _sources, ...metadata } = profile.metadata;
  return JSON.stringify({ ...profile, metadata });
}

function common(defaults: Record<string, unknown>) {
  return { behavior: { chat: { defaults } } };
}

function leaf(name: string, classId: string, defaults: Record<string, unknown>) {
  return {
    ...resource(name),
    extends: "openclaw/base",
    appliesTo: {
      providers: [provider],
      runtimes: ["embedded"],
      tasks: ["chat"],
      classes: [classId],
    },
    spec: { common: common(defaults) },
  };
}

const baseSpec = {
  "openclaw.ai": {
    schemaVersion: 1,
    embedded: { chat: { defaults: { tools: { toolSearch: { enabled: true, mode: "tools" } } } } },
  },
};
const manifest = { id: "synthetic", providers: ["other", provider] };
const cacheLeaf = leaf("synthetic-cache", cacheClass, { cache: { retention: "short" } });
const thinkingLeaf = leaf("synthetic-thinking", thinkingClass, { reasoning: { level: "high" } });

beforeEach(() => {
  put(baseSource, { ...resource("base"), spec: baseSpec });
  put(manifestSource, manifest);
  put(cacheSource, cacheLeaf);
  put(thinkingSource, thinkingLeaf);
});
afterEach(() => files.clear());

it.each([
  ["short", "high"],
  ["long", "xhigh"],
  ["none", "off"],
])("publishes %s and %s to host and plugin without manifest rows", async (retention, level) => {
  const cached = leaf("synthetic-cache", cacheClass, { cache: { retention } });
  const reasoned = leaf("synthetic-thinking", thinkingClass, { reasoning: { level } });
  put(cacheSource, cached);
  put(thinkingSource, reasoned);
  const outputs = await generateModelProfileModules([cache, thinking]);
  expect([...outputs.keys()].toSorted()).toEqual([
    "extensions/synthetic/model-profiles/cache.generated.ts",
    "extensions/synthetic/model-profiles/thinking.generated.ts",
    "src/agents/model-profiles/base.generated.ts",
    "src/agents/model-profiles/synthetic-cache.generated.ts",
    "src/agents/model-profiles/synthetic-thinking.generated.ts",
    "src/plugins/provider-manifest-defaults.generated.ts",
  ]);
  const hostCache = outputs.get("src/agents/model-profiles/synthetic-cache.generated.ts");
  const hostThinking = outputs.get("src/agents/model-profiles/synthetic-thinking.generated.ts");
  expect(hostCache).toContain("export const FAST_MODEL_PROFILE = JSON.parse(");
  expect(hostCache).toContain(JSON.stringify(cached));
  expect(hostThinking).toContain("export const DEEP_MODEL_PROFILE = JSON.parse(");
  expect(hostThinking).toContain(JSON.stringify(reasoned));
  expect(outputs.get("extensions/synthetic/model-profiles/cache.generated.ts")).toContain(
    `export const FAST_CACHE_RETENTION = "${retention}" as const;`,
  );
  expect(outputs.get("extensions/synthetic/model-profiles/thinking.generated.ts")).toContain(
    `export const DEEP_DEFAULT_THINKING_LEVEL = "${level}" as const;`,
  );
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
});

it("generates one exact fallback for a shared profile only when every provider agrees", async () => {
  const providers = [provider, "other"];
  const shared = {
    ...thinkingLeaf,
    appliesTo: { providers, runtimes: ["embedded"], tasks: ["chat"] },
  };
  put(thinkingSource, shared);
  const generate = (owner: string | string[]) =>
    generateModelProfileModules([
      [
        "DEEP",
        thinkingSource,
        {
          provider: owner,
          canonicalModelId: "chat/model",
          defaultThinkingLevels: ["high"],
          fallback: "defaultThinkingLevel",
        },
      ],
    ]);
  const outputs = await generate(providers);
  expect(outputs.get("extensions/synthetic/model-profiles/thinking.generated.ts")).toContain(
    '["chat/model", "high"]',
  );
  expect(outputs.get("src/agents/model-profiles/synthetic-thinking.generated.ts")).toContain(
    JSON.stringify(shared),
  );
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
  await expect(generate(provider)).rejects.toThrow("Invalid profile fallback applicability");
  await expect(generate([provider, provider])).rejects.toThrow(
    "Invalid profile fallback applicability",
  );
  put(manifestSource, { ...manifest, providers: [provider] });
  await expect(generate(providers)).rejects.toThrow("Invalid plugin profile fallback owner");
});

it("validates selector-only chat routes against their complete ancestry scope", async () => {
  const parent = "extensions/synthetic/model-profiles/parent.yml";
  const wireModelId = "wire/first";
  const appliesTo = {
    providers: [provider, "other"],
    runtimes: ["embedded"],
    tasks: ["chat"],
    modelIds: [{ exact: wireModelId }],
  };
  const parentProfile = {
    ...resource("synthetic-parent"),
    extends: "openclaw/base",
    appliesTo,
    spec: {},
  };
  const childProfile = {
    ...thinkingLeaf,
    extends: "openclaw/synthetic-parent",
    appliesTo: undefined,
  };
  put(parent, parentProfile);
  put(thinkingSource, childProfile);
  const selector = { canonicalModelId: "logical/first" };
  const route = { provider: [provider, "other"], wireModelId };
  const generate = (selectedRoute: { provider: string | string[]; wireModelId: string }) =>
    generateModelProfileModules([
      ["PARENT", parent],
      ["DEEP", thinkingSource, { selector, route: selectedRoute }],
    ]);
  const untyped = (registration: unknown) =>
    Reflect.apply(generateModelProfileModules, undefined, [
      [
        ["PARENT", parent],
        ["DEEP", thinkingSource, registration],
      ],
    ]);

  await expect(generate(route)).resolves.toBeInstanceOf(Map);
  await expect(untyped({ selector })).rejects.toThrow("Invalid exact profile selector route");
  for (const invalidSelector of [
    { model: selector.canonicalModelId },
    { ...selector, model: "unvalidated" },
  ]) {
    await expect(untyped({ selector: invalidSelector, route })).rejects.toThrow(
      "Invalid plugin profile binding",
    );
  }
  await expect(generate({ ...route, provider })).rejects.toThrow(
    "Incomplete exact profile selector route scope",
  );
  await expect(generate({ ...route, wireModelId: " " })).rejects.toThrow(
    "Invalid exact profile selector route",
  );
  await expect(
    generate({ ...route, wireModelId: selector.canonicalModelId }),
  ).rejects.toMatchObject({
    issues: ["openclaw/synthetic-parent:mismatch:wireModelId"],
  });

  put(parent, { ...parentProfile, appliesTo: { ...appliesTo, runtimes: ["embedded", "muse"] } });
  await expect(generate(route)).rejects.toThrow("Incomplete exact profile selector route scope");
  put(thinkingSource, { ...childProfile, appliesTo: { runtimes: ["embedded"] } });
  await expect(generate(route)).resolves.toBeInstanceOf(Map);

  put(parent, { ...parentProfile, appliesTo: { ...appliesTo, tasks: ["chat", "realtime"] } });
  await expect(generate(route)).rejects.toThrow("Incomplete exact profile selector route scope");
  put(thinkingSource, { ...childProfile, appliesTo: { tasks: ["chat"] } });
  await expect(generate(route)).resolves.toBeInstanceOf(Map);

  for (const invalidManifest of [
    { ...manifest, providers: [provider] },
    { ...manifest, id: " " },
  ]) {
    put(manifestSource, invalidManifest);
    await expect(generate(route)).rejects.toThrow("Invalid plugin profile selector owner");
  }
});

it("generates config-only cache policy without adding a selectable model profile", async () => {
  put(cacheSource, leaf("synthetic-cache", cacheClass, { cache: { retention: "none" } }));
  const outputs = await generateModelProfileModules([
    [cache[0], cacheSource, { ...cache[2], pluginOnly: true }],
  ]);
  expect(outputs.get("extensions/synthetic/model-profiles/cache.generated.ts")).toContain(
    'export const FAST_CACHE_RETENTION = "none" as const;',
  );
  expect(outputs.has("src/agents/model-profiles/synthetic-cache.generated.ts")).toBe(false);
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
});

it("generates a catalog-only model output limit without publishing a chat binding", async () => {
  const path = "extensions/synthetic/model-profiles/output-limit.yml";
  const classId = "openclaw:synthetic-output-limit";
  const source = [
    "OUTPUT",
    path,
    { provider, classId, fallback: "defaultMaxOutputTokens", pluginOnly: true },
  ] as const satisfies ProfileSource;
  put(path, leaf("synthetic-output-limit", classId, { generation: { maxOutputTokens: 32_000 } }));
  const outputs = await generateModelProfileModules([source]);
  expect(outputs.get("extensions/synthetic/model-profiles/output-limit.generated.ts")).toContain(
    "export const OUTPUT_MAX_OUTPUT_TOKENS = 32000 as const;",
  );
  expect(outputs.has("src/agents/model-profiles/synthetic-output-limit.generated.ts")).toBe(false);

  put(path, {
    ...leaf("synthetic-output-limit", classId, {
      generation: { maxOutputTokens: 32_000, temperature: 1 },
    }),
  });
  await expect(generateModelProfileModules([source])).rejects.toThrow(
    "Unsupported profile fallback or non-leaf origin",
  );
});

it("checks transport-only effort without installing a host binding", async () => {
  const source = [
    thinking[0],
    thinkingSource,
    {
      provider,
      classId: thinkingClass,
      defaultThinkingLevels: ["low", "medium", "high"],
      pluginOnly: true,
    },
  ] as const satisfies ProfileSource;
  put(
    thinkingSource,
    leaf("synthetic-thinking", thinkingClass, { reasoning: { level: "medium" } }),
  );
  const outputs = await generateModelProfileModules([source]);
  expect(outputs.get("extensions/synthetic/model-profiles/thinking.generated.ts")).toContain(
    'export const DEEP_DEFAULT_THINKING_LEVEL = "medium" as const;',
  );
  expect(outputs.has("src/agents/model-profiles/synthetic-thinking.generated.ts")).toBe(false);
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
  put(thinkingSource, leaf("synthetic-thinking", thinkingClass, { reasoning: { level: "max" } }));
  await expect(generateModelProfileModules([source])).rejects.toThrow(
    "Unsupported default thinking level",
  );
});

it.each([
  [[], undefined],
  [[undefined, undefined], undefined],
  [
    [["realtime", "chat"], undefined, ["chat", "realtime"]],
    ["realtime", "chat"],
  ],
  [[["chat"], ["realtime"]], []],
  [[undefined, [], ["chat"]], []],
] as const)("intersects profile scopes %j", (layers, expected) => {
  expect(intersectProfileScopes(layers)).toEqual(expected);
});

const familySource = "extensions/openai/model-profiles/layered-family.yml";
const classSource = "extensions/openai/model-profiles/gpt-6-astra.yml";
const familyProfileId = "openclaw/layered-family";
const classProfileName = "openai-gpt-6-astra";
const classProfileId = "openclaw/" + classProfileName;
const openaiClass = "openclaw:openai-gpt-6-astra";
const openaiModels = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"] as const;

function putLayeredInventory() {
  files.delete(new URL(baseSource, root).href);
  const family = {
    ...resource("layered-family"),
    extends: "openclaw/base",
    appliesTo: { providers: ["openai"], runtimes: ["embedded"], tasks: ["chat"] },
    spec: { common: common({ tools: { parallelCalls: false } }) },
  };
  const bound = {
    ...resource(classProfileName),
    extends: familyProfileId,
    appliesTo: { classes: [openaiClass], modelIds: openaiModels.map((exact) => ({ exact })) },
    spec: { common: common({ generation: { verbosity: "low" } }) },
  };
  put(familySource, family);
  put(classSource, bound);
  const recipe = [
    ["FAMILY", familySource],
    ["OPENAI_GPT6_ASTRA", classSource, { selector: { classId: openaiClass } }],
  ] as const satisfies readonly ProfileSource[];
  return { family, bound, recipe };
}

async function compileGeneratedModule(source: string) {
  const { code } = await transform(source, { loader: "ts", format: "esm" });
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

it("serializes catalog Astra profile defaults and reports the active wire in status", async () => {
  const { recipe } = putLayeredInventory();
  const [wireModelId, canonicalModelId] = openaiModels;
  const exactSource = "extensions/openai/model-profiles/astra-exact-demo.yml";
  const exactProfileName = "astra-exact-demo";
  put(exactSource, {
    ...resource(exactProfileName),
    extends: "openclaw/base",
    appliesTo: {
      providers: ["openai"],
      runtimes: ["embedded"],
      tasks: ["chat"],
      modelIds: [{ exact: wireModelId }],
    },
    spec: { common: common({ tools: { parallelCalls: true }, generation: { verbosity: "high" } }) },
  });
  const exact = [
    "OPENAI",
    exactSource,
    { selector: { canonicalModelId }, route: { provider: "openai", wireModelId } },
  ] as const satisfies ProfileSource;
  const outputs = await generateModelProfileModules([...recipe, exact], {
    compileHostRegistry: true,
  });
  const publicIds = outputs.get("src/agents/model-profiles/public-ids.generated.ts");
  expect(publicIds).toContain(JSON.stringify(classProfileId));
  expect(publicIds).not.toContain(JSON.stringify(familyProfileId));
  const inventory = await compileGeneratedModule(
    expectDefined(
      outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts"),
      "bindings",
    ),
  );
  vi.resetModules();
  vi.doMock(
    "../../src/agents/model-profiles/plugin-bindings.generated.js",
    async (importOriginal) => {
      type Inventory =
        typeof import("../../src/agents/model-profiles/plugin-bindings.generated.js");
      const shipped = await importOriginal<Inventory>();
      const layered = (await import(/* @vite-ignore */ inventory)) as {
        readonly PLUGIN_MODEL_PROFILE_ANCESTORS: readonly AgentProfileV2Resource[];
        readonly PLUGIN_MODEL_PROFILE_BINDINGS: readonly (readonly [
          AgentProfileV2Resource,
          AgentProfileV2BindingSelector,
        ])[];
      };
      return {
        ...shipped,
        PLUGIN_MODEL_PROFILE_ANCESTORS: layered.PLUGIN_MODEL_PROFILE_ANCESTORS,
        PLUGIN_MODEL_PROFILE_BINDINGS: shipped.PLUGIN_MODEL_PROFILE_BINDINGS.flatMap((entry) =>
          entry[0].metadata.name === classProfileName
            ? layered.PLUGIN_MODEL_PROFILE_BINDINGS
            : [entry],
        ),
      };
    },
  );
  try {
    const { resolveBuiltInModelProfile } =
      await import("../../src/agents/model-profiles/built-in.js");
    const { applyExtraParamsToAgent, resolveExtraParams } =
      await import("../../src/agents/embedded-agent-runner/extra-params.js");
    const { attachModelProviderRuntimePluginHandle } =
      await import("../../src/plugins/provider-hook-runtime.js");
    const { buildProviderStreamFamilyHooks } =
      await import("../../src/plugin-sdk/provider-stream-family.js");
    const { createAssistantMessageEventStream } = await import("../../src/plugin-sdk/llm.js");
    const { buildModelProfileReport } =
      await import("../../src/agents/system-prompt-profile-report.js");
    const hook = buildProviderStreamFamilyHooks("openai-responses-defaults");
    const policy = await loadBundledPluginFacade<ProviderModelProfilePolicy>({
      pluginId: "openai",
      artifactBasename: "provider-policy-api",
    });
    const context = { providerId: "openai", runtime: "embedded", task: "chat" } as const;
    const selectionScopes = ["agent", "defaults"] as const;
    for (const id of openaiModels) {
      const route = { ...context, canonicalModelId: id, wireModelId: id };
      const prepared = resolveBuiltInModelProfile(route, undefined, policy);
      expect(prepared.resolved.profileId).toBe(classProfileId);
      expect(prepared.resolved.selection.source).toBe("class");
      expect(
        prepared.resolved.origins["/behavior/chat/defaults/tools/parallelCalls"]?.profileId,
      ).toBe(familyProfileId);
      expect(buildModelProfileReport(prepared).ancestry.map(({ profileId }) => profileId)).toEqual([
        "openclaw/base",
        "[redacted]",
        classProfileId,
      ]);
      const namedProfiles = selectionScopes.map((scope) => {
        const explicit = resolveBuiltInModelProfile(route, { [scope]: classProfileId }, policy);
        expect(explicit.resolved.profileId).toBe(classProfileId);
        expect(explicit.resolved.selection.source).toBe(`${scope}-explicit`);
        expect(() =>
          resolveBuiltInModelProfile(route, { [scope]: familyProfileId }, policy),
        ).toThrow("Unknown profile: " + familyProfileId);
        return explicit;
      });
      const model = attachModelProviderRuntimePluginHandle(
        makeProviderModelFixture<"openai-responses">({
          api: "openai-responses",
          provider: "openai",
          id,
          baseUrl: "https://api.openai.com/v1",
        }),
        {
          provider: "openai",
          modelId: id,
          plugin: { id: "openai", label: "OpenAI", auth: [], ...hook },
        },
      );
      for (const profile of [prepared, ...namedProfiles]) {
        const effective = resolveExtraParams({
          cfg: undefined,
          provider: "openai",
          modelId: id,
          modelProfile: profile,
          profilePolicy: policy,
        });
        const payloads: unknown[] = [];
        const stream: StreamFn = async (candidate, messages, options) => {
          if (candidate.api !== "openai-responses") {
            throw new Error("Expected OpenAI Responses request");
          }
          const payload = buildOpenAIResponsesParams(model, messages, options);
          const patched = await options?.onPayload?.(payload, candidate);
          const { body } = await prepareModelRequestBody(options)(patched ?? payload);
          payloads.push(JSON.parse(new TextDecoder().decode(body)));
          return createAssistantMessageEventStream();
        };
        const agent = { streamFn: stream };
        applyExtraParamsToAgent(
          agent,
          undefined,
          "openai",
          id,
          undefined,
          undefined,
          undefined,
          undefined,
          model,
          undefined,
          undefined,
          { preparedExtraParams: effective },
        );
        await agent.streamFn(model, { messages: [] });
        expect(payloads, `${id} / ${profile.resolved.selection.source}`).toEqual([
          expect.objectContaining({
            model: id,
            parallel_tool_calls: false,
            text: expect.objectContaining({ verbosity: "low" }),
          }),
        ]);
      }
    }

    const { buildStatusText } = await import("../../src/status/status-text.js");
    const { withOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");
    const { createModelRuntimeChoiceOwnerFixture } =
      await import("../../src/agents/model-runtime-choice.test-support.js");
    const preparedCatalog = await import("../../src/agents/prepared-model-catalog.js");
    const candidateProfiles = await import("../../src/agents/model-profile-selection.js");
    const builtInProfiles = await import("../../src/agents/model-profiles/built-in.js");
    const providerPolicySurface = await import("../../src/plugins/provider-policy-surface.js");
    const transcriptUsage = await import("../../src/gateway/session-transcript-usage.js");
    await withOpenClawTestState({ label: "status-layered-astra" }, async () => {
      const logical: { provider: string; id: string; name: string } = {
        provider: "openai",
        id: openaiModels[2],
        name: "Astra",
      };
      const sol = { provider: logical.provider, id: "gpt-6.1-sol", name: "Sol" };
      const differentWire = { ...logical, id: sol.id };
      let useWireAlias = false;
      const readProviderPolicy = providerPolicySurface.resolveDirectBundledProviderPolicySurface;
      using directPolicy = vi.spyOn(
        providerPolicySurface,
        "resolveDirectBundledProviderPolicySurface",
      );
      directPolicy.mockImplementation((providerId) => {
        const surface = readProviderPolicy(providerId);
        return providerId === "openai"
          ? {
              ...surface,
              normalizeModelCatalogId: (params) =>
                useWireAlias && params.modelId === differentWire.id
                  ? logical.id
                  : (surface?.normalizeModelCatalogId?.(params) ?? null),
            }
          : surface;
      });
      using catalogOwner = vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot");
      using prepareProfile = vi.spyOn(candidateProfiles, "prepareCandidateModelProfile");
      const renderStatus = (
        row: { provider: string; id: string; name: string; nativeRuntime?: string },
        {
          scope,
          includeTranscriptUsage = false,
          selected = logical,
          textVerbosity,
        }: {
          scope?: (typeof selectionScopes)[number];
          includeTranscriptUsage?: boolean;
          selected?: typeof logical;
          textVerbosity?: "high";
        } = {},
      ) => {
        useWireAlias = row === differentWire;
        const cfg: OpenClawConfig = {
          agents: {
            ...(scope === "agent" && { entries: { main: { modelProfile: classProfileId } } }),
            defaults: {
              ...(scope === "defaults" && { modelProfile: classProfileId }),
              ...(textVerbosity && {
                models: { [selected.provider + "/" + selected.id]: { params: { textVerbosity } } },
              }),
            },
          },
        };
        catalogOwner.mockReturnValue(
          createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
            modelCatalog: { entries: [selected], routeVariants: [row] },
          }),
        );
        return buildStatusText({
          cfg,
          sessionKey: "agent:main:main",
          statusChannel: "mobilechat",
          provider: selected.provider,
          model: selected.id,
          resolvedHarness: "openclaw",
          resolvedVerboseLevel: "off",
          resolvedReasoningLevel: "off",
          resolveDefaultThinkingLevel: async () => undefined,
          defaultGroupActivation: () => "mention",
          isGroup: false,
          modelAuthOverride: "api-key",
          activeModelAuthOverride: "api-key",
          ...(includeTranscriptUsage
            ? { sessionEntry: { sessionId: "astra-status", updatedAt: 0 } }
            : {}),
          includeTranscriptUsage,
          pluginHealthLineOverride: "Plugins: test",
        });
      };
      const wrongRuntime = { ...logical, nativeRuntime: "codex" };
      expect(await renderStatus(logical)).toContain("text low");
      expect(await renderStatus(differentWire)).not.toContain("text low");
      expect(await renderStatus(wrongRuntime)).not.toContain("text low");
      expect(prepareProfile).not.toHaveBeenCalled();

      using readUsage = vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync");
      using lookup = vi.spyOn(builtInProfiles, "resolveBuiltInModelProfile");
      const finalModel = openaiModels[1];
      const transcript = { modelProvider: logical.provider, inputTokens: 10, outputTokens: 2 };
      for (const scope of selectionScopes) {
        expect(await renderStatus(wrongRuntime, { scope })).not.toContain("text low");
        expect(prepareProfile).toHaveBeenLastCalledWith(
          expect.objectContaining({ wireModelId: undefined }),
        );
        expect(await renderStatus(wrongRuntime, { scope, textVerbosity: "high" })).toContain(
          "text high",
        );
        readUsage.mockResolvedValue({ ...transcript, model: finalModel });
        expect(await renderStatus(logical, { scope, includeTranscriptUsage: true })).not.toContain(
          "text low",
        );
        expect(lookup).toHaveBeenCalledWith(
          expect.objectContaining({ canonicalModelId: finalModel, wireModelId: undefined }),
          expect.objectContaining({ [scope]: classProfileId }),
          expect.anything(),
        );
        await expect(renderStatus(differentWire, { scope })).rejects.toMatchObject({
          message: "Explicit profile does not apply",
          issues: [classProfileId + ":mismatch:wireModelId"],
        });

        const wrongClass = {
          message: "Explicit profile does not apply",
          issues: [classProfileId + ":mismatch:classes"],
        };
        await expect(
          renderStatus({ ...sol, nativeRuntime: "codex" }, { scope, selected: sol }),
        ).rejects.toMatchObject(wrongClass);
        readUsage.mockResolvedValue({ ...transcript, model: sol.id });
        await expect(
          renderStatus(logical, { scope, includeTranscriptUsage: true }),
        ).rejects.toMatchObject(wrongClass);
        expect(lookup).toHaveBeenCalledWith(
          expect.objectContaining({ canonicalModelId: sol.id, wireModelId: undefined }),
          expect.objectContaining({ [scope]: classProfileId }),
          expect.anything(),
        );
      }

      const stale = candidateProfiles.prepareCandidateModelProfile({
        provider: logical.provider,
        modelId: logical.id,
        wireModelId: logical.id,
        runtime: "openclaw",
        policy,
      });
      using reasoningProfile = vi
        .spyOn(builtInProfiles, "hasBuiltInReasoningDefault")
        .mockReturnValue(true);
      prepareProfile.mockClear();
      prepareProfile.mockReturnValue(stale);
      expect(await renderStatus(differentWire)).not.toContain("text low");
      expect(prepareProfile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ wireModelId: differentWire.id }),
      );
      expect(await renderStatus(wrongRuntime)).not.toContain("text low");
      expect(prepareProfile).toHaveBeenCalledTimes(1);
      expect(reasoningProfile).toHaveBeenCalledWith("openai", "embedded");
    });

    const crossRoute = { ...context, canonicalModelId, wireModelId };
    const exactWinner = resolveBuiltInModelProfile(crossRoute, undefined, policy).resolved;
    expect(exactWinner.profileId).toBe("openclaw/" + exactProfileName);
    expect(exactWinner.selection.source).toBe("model");
    expect(exactWinner.common?.behavior?.chat?.defaults).toEqual({
      tools: { parallelCalls: true },
      generation: { verbosity: "high" },
    });
    expect(
      resolveBuiltInModelProfile(crossRoute, { agent: classProfileId }, policy).resolved.profileId,
    ).toBe(classProfileId);

    const unlisted = { ...context, canonicalModelId: openaiModels[0], wireModelId: "gpt-6.1-sol" };
    expect(resolveBuiltInModelProfile(unlisted, undefined, policy).resolved.profileId).toBe(
      "openclaw/base",
    );
    const wrongClass = {
      ...context,
      canonicalModelId: "gpt-6.1-sol",
      wireModelId: openaiModels[0],
    };
    expect(resolveBuiltInModelProfile(wrongClass, undefined, policy).resolved.profileId).toBe(
      "openclaw/openai-gpt-6-sol",
    );
    for (const route of [unlisted, wrongClass]) {
      for (const scope of selectionScopes) {
        expect(() =>
          resolveBuiltInModelProfile(route, { [scope]: classProfileId }, policy),
        ).toThrow("Explicit profile does not apply");
        expect(() =>
          resolveBuiltInModelProfile(route, { [scope]: familyProfileId }, policy),
        ).toThrow("Unknown profile: " + familyProfileId);
      }
    }
    const admitted = {
      ...context,
      canonicalModelId: openaiModels[0],
      wireModelId: openaiModels[0],
    };
    expect(
      resolveBuiltInModelProfile(admitted, { agent: "auto", defaults: familyProfileId }, policy)
        .resolved.profileId,
    ).toBe(classProfileId);
    expect(
      resolveBuiltInModelProfile(
        admitted,
        { agent: "openclaw/base", defaults: classProfileId },
        policy,
      ).resolved.selection.source,
    ).toBe("agent-explicit");
    expect(
      resolveBuiltInModelProfile(
        { ...admitted, runtime: "muse" },
        { defaults: classProfileId },
        policy,
      ).resolved.profileId,
    ).toBe("openclaw/base");
  } finally {
    vi.doUnmock("../../src/agents/model-profiles/plugin-bindings.generated.js");
    vi.resetModules();
  }
});

it.each([
  [{ modelIds: [{ exact: openaiModels[0] }] }, "requires Astra class and exact wire applicability"],
  [{ classes: [openaiClass] }, "requires Astra class and exact wire applicability"],
  [
    { classes: [openaiClass, "openclaw:openai"], modelIds: [{ exact: openaiModels[0] }] },
    "requires Astra class and exact wire applicability",
  ],
  [
    { classes: [openaiClass], modelIds: [{ prefix: "gpt-6" }] },
    "Layered Astra must declare exactly the catalog wire models",
  ],
  [
    { classes: [openaiClass], modelIds: openaiModels.slice(0, 2).map((exact) => ({ exact })) },
    "Layered Astra must declare exactly the catalog wire models",
  ],
  [
    {
      classes: [openaiClass],
      modelIds: [...openaiModels, "gpt-6.1-sol"].map((exact) => ({ exact })),
    },
    "Layered Astra must declare exactly the catalog wire models",
  ],
])("rejects unproved layered class applicability: %j", async (appliesTo, message) => {
  const { bound, recipe } = putLayeredInventory();
  put(classSource, { ...bound, appliesTo });
  await expect(generateModelProfileModules(recipe, { compileHostRegistry: true })).rejects.toThrow(
    message,
  );
});

it.each([[openaiModels.slice(0, 2)], [openaiModels]] as const)(
  "rejects wire applicability on a private layered Astra parent: %j",
  async (wireModelIds) => {
    const { family, recipe } = putLayeredInventory();
    put(familySource, {
      ...family,
      appliesTo: {
        ...family.appliesTo,
        modelIds: wireModelIds.map((exact) => ({ exact })),
      },
    });
    await expect(
      generateModelProfileModules(recipe, { compileHostRegistry: true }),
    ).rejects.toThrow("Layered Astra wire applicability belongs on the selectable profile");
  },
);

it("rejects additional same-class bindings only when replacing Astra with a layered class", async () => {
  const { family, bound, recipe } = putLayeredInventory();
  const alternativePath = "extensions/openai/model-profiles/astra-alternative.yml";
  const alternative = [
    "ALTERNATIVE",
    alternativePath,
    recipe[1][2],
  ] as const satisfies ProfileSource;
  const alternativeProfile = {
    ...family,
    ...resource("astra-alternative"),
    appliesTo: {
      ...family.appliesTo,
      classes: [openaiClass],
      sizeClasses: ["small"],
      modelIds: [{ exact: openaiModels[0] }],
    },
    spec: { common: common({ reasoning: { level: "medium" } }) },
  };
  put(alternativePath, alternativeProfile);
  const originalParent = [
    "OPENAI",
    "extensions/openai/model-profiles/openai.yml",
    { selector: { classId: "openclaw:openai" } },
  ] as const satisfies ProfileSource;
  const options = { compileHostRegistry: true };
  const duplicateMessage = "Layered Astra requires exactly one emitted Astra class binding";

  await expect(generateModelProfileModules([...recipe, alternative], options)).rejects.toThrow(
    duplicateMessage,
  );

  put(alternativePath, {
    ...alternativeProfile,
    appliesTo: {
      ...family.appliesTo,
      classes: [openaiClass],
      modelIds: [{ exact: "gpt-6.1-sol" }],
    },
  });
  await expect(generateModelProfileModules([...recipe, alternative], options)).rejects.toThrow(
    duplicateMessage,
  );

  const replacementPath = "extensions/openai/model-profiles/astra-replacement.yml";
  const replacement = [
    "REPLACEMENT",
    replacementPath,
    recipe[1][2],
  ] as const satisfies ProfileSource;
  put(replacementPath, bound);
  files.delete(new URL(classSource, root).href);
  await expect(
    generateModelProfileModules([recipe[0], originalParent, recipe[1], replacement], options),
  ).rejects.toThrow("Duplicate profile: " + classProfileId);
  const outputs = await generateModelProfileModules(
    [originalParent, recipe[1], alternative],
    options,
  );
  const module = await compileGeneratedModule(
    expectDefined(
      outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts"),
      "bindings",
    ),
  );
  const compiled = (await import(/* @vite-ignore */ module)) as {
    PLUGIN_MODEL_PROFILE_BINDINGS: readonly (readonly [
      AgentProfileV2Resource,
      AgentProfileV2BindingSelector,
    ])[];
  };
  expect(compiled.PLUGIN_MODEL_PROFILE_BINDINGS.map(([profile]) => profile.metadata.name)).toEqual([
    "openai",
    classProfileName,
    "astra-alternative",
  ]);
});

it("rejects a generated binding symbol already used by its private ancestor", async () => {
  const { recipe } = putLayeredInventory();
  const collidingAncestor = [recipe[1][0], recipe[0][1]] as const satisfies ProfileSource;
  await expect(
    generateModelProfileModules([collidingAncestor, recipe[1]], { compileHostRegistry: true }),
  ).rejects.toThrow(
    "Duplicate generated host model profile symbol OPENAI_GPT6_ASTRA_MODEL_PROFILE",
  );
});

it("rejects a sole layered replacement that renames the public Astra ID", async () => {
  const { bound, recipe } = putLayeredInventory();
  put(classSource, { ...bound, ...resource("astra-replacement") });
  await expect(generateModelProfileModules(recipe, { compileHostRegistry: true })).rejects.toThrow(
    `Layered Astra must retain public profile ID ${classProfileId}: openclaw/astra-replacement`,
  );
});

it("rejects orphan ancestors and parents outside the host inventory", async () => {
  const { recipe } = putLayeredInventory();
  await expect(
    generateModelProfileModules([recipe[0]], { compileHostRegistry: true }),
  ).rejects.toThrow("Unbound model profile must be an ancestor of a registered profile");
  const preSelection = [
    "FAMILY",
    familySource,
    { provider: "openai", classId: cacheClass, fallback: "cacheRetention", pluginOnly: true },
  ] as const satisfies ProfileSource;
  await expect(
    generateModelProfileModules([preSelection, recipe[1]], { compileHostRegistry: true }),
  ).rejects.toThrow("extends a resource unavailable to the host: openclaw/layered-family");
});

it("does not extend layered ancestry to exact or unsupported class selectors", async () => {
  const { recipe } = putLayeredInventory();
  const exact = {
    selector: { canonicalModelId: openaiModels[0] },
    route: { provider: "openai", wireModelId: openaiModels[0] },
  } as const;
  for (const binding of [exact, { selector: { classId: cacheClass } }]) {
    await expect(
      generateModelProfileModules([recipe[0], [recipe[1][0], recipe[1][1], binding]], {
        compileHostRegistry: true,
      }),
    ).rejects.toThrow("Layered chat profile requires a supported class selector");
  }
  const ambiguous = [recipe[1][0], recipe[1][1], { ...recipe[1][2], route: exact.route }];
  await expect(
    Reflect.apply(generateModelProfileModules, undefined, [
      [recipe[0], ambiguous],
      { compileHostRegistry: true },
    ]),
  ).rejects.toThrow("Class profile selectors cannot declare an exact model route");
});

it.each([
  { prompt: { sectionReplacements: { execution_bias: { text: "fixture" } } } },
  { defaults: { cache: { retention: "short" } } },
  { defaults: { reasoning: { level: "medium" } } },
  { defaults: { generation: { maxOutputTokens: 256 } } },
])("rejects unsupported behavior in shared ancestry: %j", async (chat) => {
  const { family, recipe } = putLayeredInventory();
  const defaults = {
    ...family.spec.common.behavior.chat.defaults,
    ...("defaults" in chat ? chat.defaults : {}),
  };
  put(familySource, { ...family, spec: { common: { behavior: { chat: { ...chat, defaults } } } } });
  await expect(generateModelProfileModules(recipe, { compileHostRegistry: true })).rejects.toThrow(
    "Unsupported layered class behavior: openclaw/layered-family",
  );
});

it("keeps an unassociated chat profile host-only", async () => {
  const outputs = await generateModelProfileModules([["FAST", cacheSource]]);
  expect(outputs.has("src/agents/model-profiles/synthetic-cache.generated.ts")).toBe(true);
  expect(outputs.has("extensions/synthetic/model-profiles/cache.generated.ts")).toBe(false);
});

it.each([
  [baseSource, { defaults: { context: { budgetTokens: 1000 } } }],
  ["src/agents/model-profiles/gpt-5.yml", { defaults: { tools: { parallelCalls: false } } }],
  ["extensions/openai/model-profiles/gpt-5.yml", { compaction: { mode: "off" } }],
  [
    "extensions/openai/model-profiles/openai.yml",
    {
      defaults: {
        generation: { verbosity: "low", temperature: 0 },
        tools: { parallelCalls: true },
      },
    },
  ],
  [
    "extensions/deepseek/model-profiles/v4-pro.yml",
    { defaults: { reasoning: { level: "high", budgetTokens: 64 } } },
  ],
  [
    "extensions/qwen/model-profiles/qwen-4-max.yml",
    { defaults: { reasoning: { level: "high" }, tools: { choice: "auto" } } },
    "Unsupported profile fallback or non-leaf origin",
  ],
] as const)(
  "rejects unconsumed built-in chat behavior in %s",
  async (source, fields, error?: string) => {
    files.clear();
    const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
    const chat = { ...profile.spec.common?.behavior?.chat, ...fields };
    put(source, { ...profile, spec: { ...profile.spec, common: { behavior: { chat } } } });
    await expect(generateModelProfileModules()).rejects.toThrow(
      `${error ?? "Unsupported built-in chat behavior or ancestry"}: openclaw/${profile.metadata.name}`,
    );
  },
);

it("omits source citations from the compiled profile inventory", async () => {
  files.clear();
  const outputs = await generateModelProfileModules();
  for (const [file, text] of outputs) {
    if (file.endsWith(".generated.ts")) {
      expect(text, file).not.toMatch(/"sources":|github\.com\/openclaw\/openclaw\/blob\//);
    }
  }
});

it("requires compact Tool Search defaults on the built-in base", async () => {
  files.clear();
  const base = parseAgentProfileV2Yaml(readFileSync(new URL(baseSource, root), "utf8"));
  put(baseSource, { ...base, spec: baseSpec });
  await expect(generateModelProfileModules()).rejects.toThrow(
    "Missing compact Tool Search defaults",
  );
});

it("rejects compact presets that would be ignored on a built-in leaf", async () => {
  files.clear();
  const source = "extensions/openai/model-profiles/gpt-5.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  const base = parseAgentProfileV2Yaml(readFileSync(new URL(baseSource, root), "utf8"));
  put(source, { ...profile, spec: { ...profile.spec, "openclaw.ai": base.spec["openclaw.ai"] } });
  await expect(generateModelProfileModules()).rejects.toThrow(
    "Only openclaw/base can declare compact Tool Search defaults",
  );
});

it("requires the OpenAI GPT child to inherit the shared prompt", async () => {
  files.clear();
  const source = "extensions/openai/model-profiles/gpt-5.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  put(source, { ...profile, extends: "openclaw/base" });
  await expect(generateModelProfileModules()).rejects.toThrow(
    "Unsupported built-in chat behavior or ancestry: openclaw/openai-gpt-5",
  );
});

it("preserves authored false and an alternate verbosity on the OpenAI child", async () => {
  files.clear();
  const source = "extensions/openai/model-profiles/gpt-5.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  const defaults = { tools: { parallelCalls: false }, generation: { verbosity: "high" } };
  const updated = { ...profile, spec: { common: common(defaults) } };
  put(source, updated);
  const outputs = await generateModelProfileModules();
  expect(outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts")).toContain(
    runtimeJson(parseAgentProfileV2Yaml(JSON.stringify(updated))),
  );
});

function setBuiltinLevel(plugin: string, leafName: string, level: string) {
  const source = `extensions/${plugin}/model-profiles/${leafName}.yml`;
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  const updated = {
    ...profile,
    spec: { ...profile.spec, common: common({ reasoning: { level } }) },
  };
  put(source, updated);
  return updated;
}

it.each([
  ["google", "gemini-4-argon", "high"],
  ["google", "gemini-3-5-flash", "off"],
  ["google", "gemini-3-6-flash", "high"],
  ["minimax", "m3", "max"],
  ["mistral", "api-reasoning", "medium"],
  ["ollama", "cloud-thinking", "minimal"],
  ["qwen", "qwen-4-max", "adaptive"],
  ["qwen", "token-plan-qwen-4-max", "adaptive"],
  ["qwen", "token-plan-thinking-only", "medium"],
  ["vllm", "nemotron-3-super", "high"],
  ["zai", "glm-binary", "high"],
  ["zai", "glm-5-2", "medium"],
  ["zai", "glm-5-3", "medium"],
  ["meta", "muse-wonder-1.0", "adaptive"],
  ["meta", "muse-spark-1.3", "off"],
  ["meta", "muse-spark-standard", "max"],
  ["meta", "embedded-spark-standard", "max"],
  ["meta", "embedded-max-capable", "adaptive"],
])("rejects %s/%s when the provider would discard %s", async (plugin, name, level) => {
  files.clear();
  setBuiltinLevel(plugin, name, level);
  await expect(generateModelProfileModules()).rejects.toThrow(
    "Unsupported default thinking level for",
  );
});

it("keeps alternate supported levels and defaults normalized by the provider", async () => {
  files.clear();
  const binary = setBuiltinLevel("vllm", "nemotron-3-super", "low");
  const muse = setBuiltinLevel("meta", "muse-spark-1.3", "minimal");
  const flash = setBuiltinLevel("qwen", "qwen-3-8-flash", "high");
  const outputs = await generateModelProfileModules();
  const hostProfiles = outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts");
  expect(hostProfiles).toContain(runtimeJson(binary));
  expect(hostProfiles).toContain(runtimeJson(muse));
  expect(hostProfiles).toContain(runtimeJson(flash));
});

it.each([
  { providerId: "meta", slug: "embedded-max-capable", ids: ["muse-spark-1.3", "muse-wonder-1.0"] },
  {
    providerId: "meta",
    slug: "embedded-spark-standard",
    ids: [
      "muse-spark-1.3-contributor",
      "muse-spark-1.2",
      "muse-spark-1.2-contributor",
      "muse-spark-1.1",
    ],
  },
  {
    providerId: "mistral",
    slug: "api-reasoning",
    ids: ["zai-glm-5-4", "deepseek-v4-1-flash-1017"],
  },
  {
    providerId: "ollama",
    slug: "cloud-thinking",
    ids: [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k3",
      "deepseek-v4-pro",
      "deepseek-v4-pro:0813",
      "gemma4",
      "gemma4:31b",
      "glm-5.2",
      "gpt-oss:120b",
      "gpt-oss:20b",
      "minimax-m2.7",
      "minimax-m3",
      "nemotron-3-nano:30b",
      "nemotron-3-super",
      "nemotron-3-ultra",
    ],
  },
  { providerId: "qwen", slug: "qwen-3-8-max", ids: ["qwen3.8-max"] },
  { providerId: "qwen", slug: "qwen-3-8-flash", ids: ["qwen3.8-flash"] },
  { providerId: "qwen", slug: "token-plan-qwen-3-8-max", ids: ["qwen3.8-max"] },
  { providerId: "qwen", slug: "token-plan-qwen-3-8-flash", ids: ["qwen3.8-flash"] },
  { providerId: "qwen", slug: "qwen-4-max", ids: ["qwen4-max"] },
  { providerId: "qwen", slug: "token-plan-qwen-4-max", ids: ["qwen4-max"] },
  { providerId: "xiaomi", slug: "mimo-2-6-pro", ids: ["mimo-v2.6-pro"] },
  { providerId: "xiaomi", slug: "mimo-2-6-pro-ultraspeed", ids: ["mimo-v2.6-pro-ultraspeed"] },
  { providerId: "xiaomi", slug: "mimo-2-6-flash", ids: ["mimo-v2.6-flash"] },
  { providerId: "xiaomi", slug: "mimo-2-5", ids: ["mimo-v2.5"] },
  { providerId: "xiaomi", slug: "mimo-2-5-pro", ids: ["mimo-v2.5-pro"] },
  { providerId: "zai", slug: "glm-binary", ids: ["glm-5-turbo", "glm-5v-turbo", "glm-5.1"] },
  { providerId: "zai", slug: "glm-5-2", ids: ["glm-5.2"] },
  {
    providerId: "zai",
    slug: "glm-5-3",
    ids: ["glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"],
  },
])(
  "projects the same changed level to the $slug host and exact fallback models",
  async ({ providerId, slug, ids }) => {
    files.clear();
    const original = await generateModelProfileModules();
    const updated = setBuiltinLevel(providerId, slug, "low");
    const host = "src/agents/model-profiles/plugin-bindings.generated.ts";
    const plugin = `extensions/${providerId}/model-profiles/${slug}.generated.ts`;
    const outputs = await generateModelProfileModules();
    expect(
      [...outputs.keys()].filter((path) => outputs.get(path) !== original.get(path)).toSorted(),
    ).toEqual([plugin, host]);
    expect(outputs.get(host)).toContain(runtimeJson(updated));
    const fallback = expectDefined(outputs.get(plugin), "plugin fallback");
    for (const model of ids) {
      expect(fallback).toContain(`["${model}", "low"]`);
    }
  },
);

it("requires a scoped leaf from the owning plugin", async () => {
  put(cacheSource, { ...cacheLeaf, appliesTo: undefined });
  await expect(generateModelProfileModules([cache])).rejects.toThrow("profile fallback");
  const outside = "src/agents/model-profiles/cache.yml";
  put(outside, cacheLeaf);
  await expect(generateModelProfileModules([[cache[0], outside, cache[2]]])).rejects.toThrow(
    "profile fallback",
  );
});

it.each([
  { providers: undefined },
  { providers: ["other"] },
  { providers: [provider, "other"] },
  { runtimes: undefined },
  { runtimes: ["native"] },
  { runtimes: ["embedded", "native"] },
  { tasks: undefined },
  { tasks: ["speech-synthesis"] },
  { tasks: ["chat", "realtime"] },
  { classes: undefined },
  { classes: [thinkingClass] },
  { classes: [cacheClass, thinkingClass] },
  { modelIds: [{ exact: "one-model" }] },
])("rejects a class scope that disagrees with its fallback consumer (%j)", async (changes) => {
  put(cacheSource, { ...cacheLeaf, appliesTo: { ...cacheLeaf.appliesTo, ...changes } });
  await expect(generateModelProfileModules([cache])).rejects.toThrow("profile fallback");
});

it.each([
  { id: provider },
  { providers: undefined },
  { providers: ["other"] },
  { providers: provider },
])("rejects a plugin that does not own the provider (%j)", async (changes) => {
  put(manifestSource, { ...manifest, ...changes });
  await expect(generateModelProfileModules([thinking])).rejects.toThrow("profile fallback");
});

it.each([
  { field: "cache retention", source: cache, profile: cacheLeaf },
  { field: "thinking level", source: thinking, profile: thinkingLeaf },
])("requires the leaf itself to declare $field", async ({ source, profile }) => {
  put(source[1], { ...profile, spec: { common: common({}) } });
  await expect(generateModelProfileModules([source])).rejects.toThrow("profile fallback");
  put(baseSource, { ...resource("base"), spec: { ...baseSpec, common: profile.spec.common } });
  await expect(generateModelProfileModules([source])).rejects.toThrow("profile fallback");
});

it.each([
  { cache: { retention: "short" }, reasoning: { level: "high" } },
  { cache: { retention: "short" }, generation: { temperature: 0 } },
  { reasoning: { level: "high" } },
])("rejects extraneous or substituted chat defaults (%j)", async (defaults) => {
  put(cacheSource, leaf("synthetic-cache", cacheClass, defaults));
  await expect(generateModelProfileModules([cache])).rejects.toThrow("profile fallback");
});

it.each([
  { common: { behavior: { ...cacheLeaf.spec.common.behavior, synthesis: { voice: "ember" } } } },
  { ...cacheLeaf.spec, "example.org": { schemaVersion: 1 } },
])("rejects unrelated behavior or owner sections (%j)", async (spec) => {
  put(cacheSource, { ...cacheLeaf, spec });
  await expect(generateModelProfileModules([cache])).rejects.toThrow("profile fallback");
});

it("rejects an unconsumed reasoning budget", async () => {
  put(
    thinkingSource,
    leaf("synthetic-thinking", thinkingClass, { reasoning: { level: "high", budgetTokens: 64 } }),
  );
  await expect(generateModelProfileModules([thinking])).rejects.toThrow("profile fallback");
});

it("validates both scalar values with the canonical schema", async () => {
  put(cacheSource, leaf("synthetic-cache", cacheClass, { cache: { retention: "forever" } }));
  put(thinkingSource, leaf("synthetic-thinking", thinkingClass, { reasoning: { level: "turbo" } }));
  await expect(generateModelProfileModules([cache])).rejects.toThrow();
  await expect(generateModelProfileModules([thinking])).rejects.toThrow();
});

it("requires direct inheritance even when an intermediate profile resolves", async () => {
  put(cacheSource, { ...cacheLeaf, extends: undefined });
  await expect(generateModelProfileModules([cache])).rejects.toThrow("profile fallback");
  const parent = "extensions/synthetic/model-profiles/parent.yml";
  put(parent, { ...resource("parent"), extends: "openclaw/base", spec: { common: common({}) } });
  put(cacheSource, { ...cacheLeaf, extends: "openclaw/parent" });
  await expect(generateModelProfileModules([["PARENT", parent], cache])).rejects.toThrow(
    "profile fallback",
  );
});

it("rejects a fallback that would overwrite another host profile", async () => {
  put(thinkingSource, {
    ...thinkingLeaf,
    metadata: { namespace: "other", name: "synthetic-cache" },
  });
  await expect(generateModelProfileModules([cache, thinking])).rejects.toThrow();
});

it("publishes a defaults-named fallback beside a manifest binding", async () => {
  const scalar = "extensions/synthetic/model-profiles/defaults.yml";
  put(scalar, cacheLeaf);
  put("extensions/synthetic/package.json", { openclaw: { extensions: ["./index.ts"] } });
  const plugin = { ...manifest, providerCatalogEntry: "./catalog.ts" };
  put(manifestSource, {
    ...plugin,
    modelCatalog: { providers: { [provider]: { models: [{ id: "example" }] } } },
  });
  const outputs = await generateModelProfileModules([
    [cache[0], scalar, cache[2]],
    ["DEEP", thinkingSource, { provider, model: "example" }],
  ]);
  const fallback = "extensions/synthetic/model-profiles/defaults.generated.ts";
  const table = "src/plugins/provider-manifest-defaults.generated.ts";
  expect([...outputs.keys()].toSorted()).toEqual([
    fallback,
    manifestSource,
    "src/agents/model-profiles/base.generated.ts",
    "src/agents/model-profiles/synthetic-cache.generated.ts",
    "src/agents/model-profiles/synthetic-thinking.generated.ts",
    table,
  ]);
  expect(outputs.get(fallback)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const FAST_CACHE_RETENTION = "short" as const;
`,
  );
  expect(JSON.parse(expectDefined(outputs.get(manifestSource), "synthetic manifest"))).toEqual({
    ...plugin,
    modelCatalog: {
      providers: {
        [provider]: {
          models: [{ id: "example", compat: { defaultThinkingLevel: "high" } }],
        },
      },
    },
  });
  expect(outputs.get(table)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "openclaw/synthetic-thinking",
    pluginId: "synthetic",
    providerCatalogEntry: "./catalog.ts",
    packagedProviderCatalogEntry: "./dist/catalog.js",
    provider: "synthetic-chat",
    model: "example",
    defaultThinkingLevel: "high",
  },
] as const;
`,
  );
});
