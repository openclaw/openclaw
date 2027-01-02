import { readFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { transform } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateModelProfileModules,
  type ProfileRegistration,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";
import { intersectProfileScopes } from "../../scripts/lib/model-profile-scope.mjs";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../../src/plugins/provider-manifest-defaults.generated.js";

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

const anthropicBootstrap = [
  "ANTHROPIC_CLAUDE_BOOTSTRAP",
  "extensions/anthropic/model-profiles/claude-5.yml",
  { consumer: "anthropic-claude-bootstrap" },
] as const satisfies ProfileSource;
const anthropicBootstrapClass = "openclaw:anthropic-claude-bootstrap";
const anthropicManifestSource = "extensions/anthropic/openclaw.plugin.json";
const bootstrapDefaults = {
  cache: { retention: "none" },
  generation: { maxOutputTokens: 32_000 },
  reasoning: { level: "medium" },
};
const anthropicCacheTarget = "extensions/anthropic/model-profiles/api-key-cache.generated.ts";
const anthropicCapacityTarget =
  "extensions/anthropic/model-profiles/modern-output-limit.generated.ts";

function bootstrapProfile(defaults: Record<string, unknown>) {
  const profile = leaf("anthropic-claude-5", anthropicBootstrapClass, defaults);
  return { ...profile, appliesTo: { ...profile.appliesTo, providers: ["anthropic"] } };
}

it("projects both authored bootstrap defaults into their own consumer modules", async () => {
  put(anthropicBootstrap[1], bootstrapProfile(bootstrapDefaults));
  const outputs = await generateModelProfileModules([anthropicBootstrap]);
  expect([...outputs.keys()].toSorted()).toEqual(
    [
      anthropicCacheTarget,
      anthropicCapacityTarget,
      "src/agents/model-profiles/base.generated.ts",
      "src/plugins/provider-manifest-defaults.generated.ts",
    ].toSorted(),
  );
  for (const [target, expected] of [
    [
      anthropicCacheTarget,
      { ANTHROPIC_API_KEY_PROFILE_DEFAULTS: { cache: { retention: "none" } } },
    ],
    [
      anthropicCapacityTarget,
      { ANTHROPIC_MODERN_PROFILE_DEFAULTS: { generation: { maxOutputTokens: 32_000 } } },
    ],
  ] as const) {
    const { code } = await transform(expectDefined(outputs.get(target), target), {
      loader: "ts",
      format: "esm",
    });
    const specifier = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
    const compiled = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    expect({ ...compiled }).toEqual(expected);
  }
});

it.each([
  { generation: bootstrapDefaults.generation, reasoning: bootstrapDefaults.reasoning },
  { cache: bootstrapDefaults.cache, reasoning: bootstrapDefaults.reasoning },
  { cache: bootstrapDefaults.cache, generation: bootstrapDefaults.generation },
  { ...bootstrapDefaults, generation: { maxOutputTokens: 32_000, temperature: 1 } },
  { ...bootstrapDefaults, tools: { parallelCalls: false } },
])("rejects incomplete or unprojected Anthropic bootstrap defaults: %j", async (defaults) => {
  put(anthropicBootstrap[1], bootstrapProfile(defaults));
  await expect(generateModelProfileModules([anthropicBootstrap])).rejects.toThrow(
    "Unsupported profile fallback or non-leaf origin",
  );
});

it("projects only the authored reasoning into the existing selectable Anthropic routes", async () => {
  const route = { reasoningProfile: "anthropic-claude-5" } as const;
  const selectedRoutes = [
    ["ANTHROPIC_SONNET_55", route],
    ["ANTHROPIC_OPUS_SONNET_5", route],
    ["ANTHROPIC_MYTHOS_5", route],
  ] as const satisfies ProfileRegistration[];

  await expect(generateModelProfileModules(selectedRoutes)).rejects.toThrow(
    "Anthropic family reasoning requires the Claude 5 bootstrap recipe",
  );
  put(anthropicBootstrap[1], bootstrapProfile(bootstrapDefaults));
  const outputs = await generateModelProfileModules([...selectedRoutes, anthropicBootstrap]);
  for (const name of ["anthropic-sonnet-5-5", "anthropic-opus-sonnet-5", "anthropic-mythos-5"]) {
    const target = "src/agents/model-profiles/" + name + ".generated.ts";
    const output = expectDefined(outputs.get(target), target);
    const serialized = output.match(/JSON\.parse\(\s*'([^']+)'/u)?.[1];
    const profile = parseAgentProfileV2Yaml(expectDefined(serialized, target));
    expect(profile.extends).toBe("openclaw/base");
    expect(profile.spec.common?.behavior?.chat?.defaults).toEqual({
      reasoning: { level: "medium" },
    });
  }
  expect(expectDefined(outputs.get(anthropicCacheTarget), anthropicCacheTarget)).not.toContain(
    "reasoning",
  );
  expect(
    expectDefined(outputs.get(anthropicCapacityTarget), anthropicCapacityTarget),
  ).not.toContain("reasoning");
});

it("requires one Anthropic-owned direct recipe with its exact scope", async () => {
  const profile = bootstrapProfile(bootstrapDefaults);
  const duplicate = "extensions/anthropic/model-profiles/duplicate-bootstrap.yml";
  put(anthropicBootstrap[1], profile);
  put(duplicate, { ...profile, ...resource("duplicate-bootstrap") });
  await expect(
    generateModelProfileModules([
      anthropicBootstrap,
      ["DUPLICATE_BOOTSTRAP", duplicate, anthropicBootstrap[2]],
    ]),
  ).rejects.toThrow("Duplicate pre-selection profile consumer");

  put(cacheSource, profile);
  put(manifestSource, { id: "synthetic", providers: ["anthropic"] });
  await expect(
    generateModelProfileModules([["FOREIGN_BOOTSTRAP", cacheSource, anthropicBootstrap[2]]]),
  ).rejects.toThrow("Invalid compiler-only Anthropic bootstrap profile registration");

  put(anthropicManifestSource, { id: "synthetic", providers: ["anthropic"] });
  await expect(generateModelProfileModules([anthropicBootstrap])).rejects.toThrow(
    "Invalid plugin profile fallback owner",
  );
  files.delete(new URL(anthropicManifestSource, root).href);

  put(anthropicBootstrap[1], {
    ...profile,
    appliesTo: { ...profile.appliesTo, runtimes: ["embedded", "codex"] },
  });
  await expect(generateModelProfileModules([anthropicBootstrap])).rejects.toThrow(
    "Invalid profile fallback applicability",
  );

  put(anthropicBootstrap[1], { ...profile, extends: "openclaw/synthetic-cache" });
  put(cacheSource, { ...cacheLeaf, appliesTo: undefined });
  await expect(
    generateModelProfileModules([anthropicBootstrap, ["FOREIGN_PARENT", cacheSource]]),
  ).rejects.toThrow("Unsupported profile fallback ancestry or owner");
});

it("keeps the Anthropic bootstrap recipe out of the actual host registry", async () => {
  const profile = bootstrapProfile(bootstrapDefaults);
  put(anthropicBootstrap[1], profile);
  for (const binding of [undefined, { selector: { classId: anthropicBootstrapClass } }] as const) {
    await expect(
      generateModelProfileModules([[anthropicBootstrap[0], anthropicBootstrap[1], binding]]),
    ).rejects.toThrow("Invalid compiler-only Anthropic bootstrap profile registration");
  }
  const withBinding = { ...anthropicBootstrap[2], selector: { classId: anthropicBootstrapClass } };
  await expect(
    generateModelProfileModules([[anthropicBootstrap[0], anthropicBootstrap[1], withBinding]]),
  ).rejects.toThrow("Invalid compiler-only Anthropic bootstrap profile registration");
  put(thinkingSource, { ...thinkingLeaf, extends: "openclaw/anthropic-claude-5" });
  await expect(generateModelProfileModules([anthropicBootstrap, thinking])).rejects.toThrow(
    "Model profiles cannot inherit the compiler-only Anthropic bootstrap profile",
  );

  files.delete(new URL(baseSource, root).href);
  const outputs = await generateModelProfileModules();
  for (const target of [
    "src/agents/model-profiles/plugin-bindings.generated.ts",
    "src/agents/model-profiles/public-ids.generated.ts",
  ]) {
    expect(expectDefined(outputs.get(target), target)).not.toContain("anthropic-claude-5");
  }
});

it("rejects a collision on the existing bootstrap consumer output", async () => {
  put(anthropicBootstrap[1], bootstrapProfile(bootstrapDefaults));
  const collidingSource = anthropicCacheTarget.replace(/\.generated\.ts$/u, ".yml");
  const collidingProfile = leaf("anthropic-collision", "openclaw:anthropic-collision", {
    cache: { retention: "long" },
  });
  put(collidingSource, {
    ...collidingProfile,
    appliesTo: { ...collidingProfile.appliesTo, providers: ["anthropic"] },
  });
  const collision = [
    "ANTHROPIC_COLLISION",
    collidingSource,
    { provider: "anthropic", classId: "openclaw:anthropic-collision", fallback: "cacheRetention" },
  ] as const satisfies ProfileSource;
  for (const sources of [
    [collision, anthropicBootstrap],
    [anthropicBootstrap, collision],
  ]) {
    await expect(generateModelProfileModules(sources)).rejects.toThrow(
      "Duplicate model profile output " + anthropicCacheTarget,
    );
  }
});

it("keeps the standalone Mantle transport effort outside the host registry", async () => {
  const path = "extensions/amazon-bedrock-mantle/model-profiles/claude-effort.yml";
  const source = [
    "MANTLE_CLAUDE",
    path,
    { consumer: "mantle-claude-transport" },
  ] as const satisfies ProfileSource;
  const profile = leaf("mantle-claude-effort", "openclaw:mantle-claude-effort", {
    reasoning: { level: "medium" },
  });
  const appliesTo = { ...profile.appliesTo, providers: ["amazon-bedrock-mantle"] };
  put(path, { ...profile, appliesTo });
  const outputs = await generateModelProfileModules([source]);
  expect(outputs.get(path.replace(/\.yml$/u, ".generated.ts"))).toContain(
    'export const MANTLE_CLAUDE_DEFAULT_THINKING_LEVEL = "medium" as const;',
  );
  expect(outputs.has("src/agents/model-profiles/mantle-claude-effort.generated.ts")).toBe(false);
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );

  put(path, { ...profile, appliesTo, spec: { common: common({ reasoning: { level: "max" } }) } });
  await expect(generateModelProfileModules([source])).rejects.toThrow(
    "Unsupported default thinking level",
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
    "extensions/deepseek/model-profiles/v4-flash.yml",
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

it.each([
  ["deepseek", "deepseek-v4-flash", "Invalid named catalog profile binding"],
  ["openrouter", "deepseek-v4-pro", "Invalid named catalog profile binding"],
  ["deepseek", "deepseek-v4-pro-preview", "Invalid profile-to-manifest default association"],
])(
  "rejects an invalid named catalog profile for %s/%s",
  async (catalogProvider, model, message) => {
    await expect(
      generateModelProfileModules([
        [
          "DEEPSEEK_NAMED",
          { profileFile: "extensions/deepseek/model-profiles/v4-flash.yml", pluginId: "deepseek" },
          { provider: catalogProvider, model, scope: "catalog" },
        ],
      ]),
    ).rejects.toThrow(message);
  },
);

const zaiCatalogAlias = [
  "ZAI_GLM_54",
  {
    profileFile: "extensions/zai/model-profiles/glm-5-3.yml",
    pluginId: "zai",
    profileName: "zai-glm-5-4",
  },
  { provider: "zai", model: "glm-5.4", scope: "catalog" },
] as const satisfies ProfileRegistration;

it.each(["", "zai/glm-5-4", " zai-glm-5-4 ", 5.4, "zai-glm-5-3"])(
  "rejects an invalid explicit catalog profile name %j",
  async (profileName) => {
    const [stem, source, binding] = zaiCatalogAlias;
    const invalid = [stem, { ...source, profileName }, binding];
    await expect(
      Reflect.apply(generateModelProfileModules, undefined, [[invalid]]),
    ).rejects.toThrow();
  },
);

it.each(["padded model", "shadow provider key", "foreign owner"])(
  "rejects an explicit-name catalog alias with a %s",
  async (variant) => {
    const path = "extensions/zai/openclaw.plugin.json";
    const zaiManifest = JSON.parse(readFileSync(new URL(path, root), "utf8"));
    const catalogs = zaiManifest.modelCatalog.providers;
    switch (variant) {
      case "padded model":
        catalogs.zai.models.push({ id: " glm-5.4 " });
        break;
      case "shadow provider key":
        catalogs[" ZAI "] = catalogs.zai;
        break;
      case "foreign owner":
        zaiManifest.id = "foreign-zai";
        break;
    }
    put(path, zaiManifest);
    await expect(generateModelProfileModules([zaiCatalogAlias])).rejects.toThrow(
      "Invalid profile-to-manifest default association",
    );
  },
);

it("requires the named catalog profile's manifest to belong to its source plugin", async () => {
  const recipe = [
    "DEEPSEEK_NAMED",
    { profileFile: "extensions/deepseek/model-profiles/v4-flash.yml", pluginId: "deepseek" },
    { provider: "deepseek", model: "deepseek-v4-pro", scope: "catalog" },
  ] as const satisfies ProfileRegistration;
  await expect(generateModelProfileModules([recipe])).resolves.toBeInstanceOf(Map);
  const source = "extensions/deepseek/openclaw.plugin.json";
  const sourceManifest = JSON.parse(readFileSync(new URL(source, root), "utf8"));
  put(source, { ...sourceManifest, id: "other-plugin" });
  await expect(generateModelProfileModules([recipe])).rejects.toThrow(
    "Invalid profile-to-manifest default association",
  );
});

const kimiCatalogAlias = [
  "KIMI_K3_1_PRO",
  {
    profileFile: "extensions/kimi-coding/model-profiles/k3-2-flash.yml",
    pluginId: "kimi",
    profileName: "kimi-k3-1-pro",
  },
  { provider: "kimi", model: ["k3.1-pro", "k3.1-pro-highspeed"], scope: "catalog" },
] as const satisfies ProfileRegistration;

it("materializes an ordered named catalog binding using the manifest's historical owner", async () => {
  const outputs = await generateModelProfileModules([kimiCatalogAlias]);
  const manifestPath = "extensions/kimi-coding/openclaw.plugin.json";
  expect(outputs.get(manifestPath)).toBe(readFileSync(new URL(manifestPath, root), "utf8"));
  const table = expectDefined(
    outputs.get("src/plugins/provider-manifest-defaults.generated.ts"),
    "generated Kimi catalog defaults",
  );
  const { code } = await transform(table, { loader: "ts", format: "esm" });
  const specifier = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
  const compiled = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
  expect(compiled.PROVIDER_MANIFEST_MODEL_DEFAULTS).toStrictEqual(
    ["k3.1-pro", "k3.1-pro-highspeed"].map((model) => ({
      profileId: "openclaw/kimi-k3-1-pro",
      pluginId: "kimi",
      provider: "kimi",
      model,
      scope: "catalog",
      defaultThinkingLevel: "high",
    })),
  );
});

it.each([
  { kind: "empty model list", model: [], message: "Invalid named catalog profile binding" },
  {
    kind: "duplicate model ID",
    model: ["k3.1-pro", "k3.1-pro"],
    message: "Duplicate manifest default",
  },
  {
    kind: "unregistered model",
    model: ["k3.1-pro", "k3.1-unregistered"],
    message: "Invalid profile-to-manifest default association",
  },
  {
    kind: "noncatalog alias provider",
    provider: "kimi-code",
    message: "Invalid profile-to-manifest default association",
  },
  {
    kind: "physical directory as owner",
    pluginId: "kimi-coding",
    message: "Invalid profile-to-manifest default association",
  },
])("rejects a named catalog binding with $kind", async (testCase) => {
  const [stem, input, binding] = kimiCatalogAlias;
  const recipe = [
    stem,
    { ...input, pluginId: testCase.pluginId ?? input.pluginId },
    {
      ...binding,
      provider: testCase.provider ?? binding.provider,
      model: testCase.model ?? binding.model,
    },
  ];
  await expect(Reflect.apply(generateModelProfileModules, undefined, [[recipe]])).rejects.toThrow(
    testCase.message,
  );
});

it("rejects a named catalog list without an explicit public name", async () => {
  const [stem, { profileFile, pluginId }, binding] = kimiCatalogAlias;
  const recipe = [stem, { profileFile, pluginId }, binding];
  await expect(Reflect.apply(generateModelProfileModules, undefined, [[recipe]])).rejects.toThrow(
    "Invalid named catalog profile binding",
  );
});

it("rejects a shared catalog recipe whose manifest no longer declares every scoped provider", async () => {
  const source = "extensions/kimi-coding/openclaw.plugin.json";
  const kimiManifest = JSON.parse(readFileSync(new URL(source, root), "utf8"));
  put(source, { ...kimiManifest, providers: ["kimi", "kimi-code"] });
  await expect(generateModelProfileModules([kimiCatalogAlias])).rejects.toThrow(
    "Invalid profile-to-manifest default association",
  );
});

it.each([
  {
    description: "a different provider",
    profileName: "google-gemini-3-8-flash",
    target: { provider: "google-vertex" },
    message: "Invalid named host profile binding",
  },
  {
    description: "multiple models",
    profileName: "google-gemini-3-8-flash",
    target: { canonicalModelId: ["gemini-3.8-flash"] },
    message: "Invalid named host profile binding",
  },
  {
    description: "an ID from another provider",
    profileName: "google-gemini-3-8-flash",
    target: { canonicalModelId: "mistral-large-latest" },
    message: "Named host profile binding must match one catalog row",
  },
  {
    description: "an unregistered Google model",
    profileName: "google-gemini-3-8-flash",
    target: { canonicalModelId: "gemini-unregistered-flash" },
    message: "Named host profile binding must match one catalog row",
  },
  {
    description: "the source profile's own name",
    profileName: "google-gemini-3-5-flash",
    target: {},
    message: "Invalid named host profile binding",
  },
  {
    description: "an unaccepted default level",
    profileName: "google-gemini-3-8-flash",
    target: { defaultThinkingLevels: ["high"] },
    message: "Unsupported default thinking level",
  },
])("rejects a named host profile with $description", async ({ profileName, target, message }) => {
  const recipe = [
    "GOOGLE_GEMINI_3_8_FLASH",
    { profileFile: "extensions/google/model-profiles/gemini-3-5-flash.yml", profileName },
    {
      provider: "google",
      canonicalModelId: "gemini-3.8-flash",
      defaultThinkingLevels: ["medium"],
      ...target,
    },
  ] as const;
  await expect(Reflect.apply(generateModelProfileModules, undefined, [[recipe]])).rejects.toThrow(
    message,
  );
});

it("requires a named host profile's catalog model to be unique", async () => {
  const recipe = [
    "GOOGLE_GEMINI_3_8_FLASH",
    {
      profileFile: "extensions/google/model-profiles/gemini-3-5-flash.yml",
      profileName: "google-gemini-3-8-flash",
    },
    { provider: "google", canonicalModelId: "gemini-3.8-flash", defaultThinkingLevels: ["medium"] },
  ] as const satisfies ProfileRegistration;
  await expect(generateModelProfileModules([recipe])).resolves.toBeInstanceOf(Map);
  const source = "extensions/google/openclaw.plugin.json";
  const googleManifest = JSON.parse(readFileSync(new URL(source, root), "utf8"));
  const models = googleManifest.modelCatalog.providers.google.models;
  const flash = models.find((row: { id: string }) => row.id === "gemini-3.8-flash");
  models.push(expectDefined(flash, "Google Gemini 3.8 Flash catalog row"));
  put(source, googleManifest);
  await expect(generateModelProfileModules([recipe])).rejects.toThrow(
    "Named host profile binding must match one catalog row: google/gemini-3.8-flash",
  );
});

const qwenMaxFallback = [
  "QWEN_38_MAX",
  {
    profileFile: "extensions/qwen/model-profiles/qwen-3-8-flash.yml",
    profileName: "qwen-3-8-max",
    outputBasename: "qwen-3-8-max",
  },
  {
    provider: "qwen",
    canonicalModelId: "qwen3.8-max",
    defaultThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    fallback: "defaultThinkingLevel",
  },
] as const satisfies ProfileRegistration;

it.each([
  { description: "relative path", outputBasename: "../qwen-3-8-max" },
  { description: "absolute path", outputBasename: "/qwen-3-8-max" },
  { description: "generated suffix", outputBasename: "qwen-3-8-max.generated.ts" },
  {
    description: "noncanonical source basename",
    profileFile: "extensions/qwen/model-profiles/qwen flash.yml",
  },
  {
    description: "unsupported fallback",
    fallback: "cacheRetention",
    message: "Invalid named host profile binding",
  },
  {
    description: "other provider in the same plugin",
    provider: "qwen-token-plan",
    message: "Invalid named host profile binding",
  },
])("rejects a named host fallback with $description", async (options) => {
  const [stem, input, binding] = qwenMaxFallback;
  const recipe = [
    stem,
    {
      ...input,
      profileFile: options.profileFile ?? input.profileFile,
      outputBasename: options.outputBasename ?? input.outputBasename,
    },
    {
      ...binding,
      provider: options.provider ?? binding.provider,
      fallback: options.fallback ?? binding.fallback,
    },
  ];
  await expect(Reflect.apply(generateModelProfileModules, undefined, [[recipe]])).rejects.toThrow(
    options.message ?? "Invalid named host profile fallback path",
  );
});

it("keeps a named host fallback beside its source and rejects a duplicate destination", async () => {
  const [, input, binding] = qwenMaxFallback;
  const target = "extensions/qwen/model-profiles/qwen-3-8-max.generated.ts";
  const outputs = await generateModelProfileModules([qwenMaxFallback]);
  expect(outputs.get(target)).toBe(readFileSync(new URL(target, root), "utf8"));

  await expect(
    generateModelProfileModules([
      qwenMaxFallback,
      [
        "QWEN_DUPLICATE_FALLBACK",
        { ...input, profileName: "qwen-3-8-duplicate" },
        { ...binding, canonicalModelId: "qwen3.8-flash" },
      ],
    ]),
  ).rejects.toThrow("Duplicate model profile output " + target);
});

it.each(["padded model ID", "shadow provider key"] as const)(
  "rejects an ambiguous named host catalog with a %s",
  async (variant) => {
    const source = "extensions/qwen/openclaw.plugin.json";
    const qwenManifest = JSON.parse(readFileSync(new URL(source, root), "utf8"));
    const catalogs = qwenManifest.modelCatalog.providers;
    const cloud = catalogs.qwen;
    if (variant === "padded model ID") {
      const max = cloud.models.find((row: { id: string }) => row.id === "qwen3.8-max");
      cloud.models.push({ ...expectDefined(max, "Qwen 3.8 Max catalog row"), id: " qwen3.8-max " });
    } else {
      catalogs[" QWEN "] = cloud;
    }
    put(source, qwenManifest);
    await expect(generateModelProfileModules([qwenMaxFallback])).rejects.toThrow(
      "Named host profile binding must match one catalog row: qwen/qwen3.8-max",
    );
  },
);

const mimoFlashFallback = [
  "XIAOMI_MIMO_2_6_FLASH",
  {
    profileFile: "extensions/xiaomi/model-profiles/mimo-2-6-pro.yml",
    profileName: "xiaomi-mimo-2-6-flash",
    outputBasename: "mimo-2-6-flash",
  },
  {
    provider: ["xiaomi", "xiaomi-token-plan"],
    canonicalModelId: "mimo-v2.6-flash",
    defaultThinkingLevels: ["high"],
    fallback: "defaultThinkingLevel",
  },
] as const satisfies ProfileRegistration;

it.each([
  ["missing a provider", ["xiaomi"]],
  ["reordered providers", ["xiaomi-token-plan", "xiaomi"]],
  ["duplicate provider", ["xiaomi", "xiaomi", "xiaomi-token-plan"]],
  ["foreign provider", ["xiaomi", "other"]],
] as const)("rejects a named fallback with %s", async (_reason, providerIds) => {
  const [stem, source, binding] = mimoFlashFallback;
  await expect(
    generateModelProfileModules([[stem, source, { ...binding, provider: providerIds }]]),
  ).rejects.toThrow("Invalid named host profile binding");
});

it("keeps provider arrays exclusive to named by-model fallbacks", async () => {
  const [stem, input, binding] = mimoFlashFallback;
  const source = { profileFile: input.profileFile, profileName: input.profileName };
  const namedHost = {
    provider: binding.provider,
    canonicalModelId: binding.canonicalModelId,
    defaultThinkingLevels: binding.defaultThinkingLevels,
  };
  await expect(
    Reflect.apply(generateModelProfileModules, undefined, [[[stem, source, namedHost]]]),
  ).rejects.toThrow("Invalid named host profile binding");
});

it.each([
  ["missing declaration", "Invalid plugin profile fallback owner"],
  ["shadow declaration", "Invalid plugin profile fallback owner"],
  ["missing exact row", "must match one catalog row: xiaomi-token-plan/mimo-v2.6-flash"],
  ["padded duplicate row", "must match one catalog row: xiaomi-token-plan/mimo-v2.6-flash"],
  ["shadow catalog key", "must match one catalog row: xiaomi-token-plan/mimo-v2.6-flash"],
] as const)("checks the secondary named fallback provider for a %s", async (variant, message) => {
  const source = "extensions/xiaomi/openclaw.plugin.json";
  const xiaomiManifest = JSON.parse(readFileSync(new URL(source, root), "utf8"));
  const catalogs = xiaomiManifest.modelCatalog.providers;
  const tokenPlan = catalogs["xiaomi-token-plan"];
  const id = mimoFlashFallback[2].canonicalModelId;
  switch (variant) {
    case "missing declaration":
      xiaomiManifest.providers = ["xiaomi"];
      break;
    case "shadow declaration":
      xiaomiManifest.providers.push(" XIAOMI-TOKEN-PLAN ");
      break;
    case "missing exact row":
      tokenPlan.models = tokenPlan.models.filter((row: { id: string }) => row.id !== id);
      break;
    case "padded duplicate row":
      tokenPlan.models.push({ id: " " + id + " " });
      break;
    case "shadow catalog key":
      catalogs[" XIAOMI-TOKEN-PLAN "] = tokenPlan;
      break;
  }
  put(source, xiaomiManifest);
  await expect(generateModelProfileModules([mimoFlashFallback])).rejects.toThrow(message);
});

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
  ["google", "gemini-3-5-flash", "high"],
  ["minimax", "m3", "max"],
  ["mistral", "api-reasoning", "medium"],
  ["ollama", "cloud-thinking", "minimal"],
  ["qwen", "qwen-4-max", "adaptive"],
  ["qwen", "token-plan-qwen-4-max", "adaptive"],
  ["qwen", "token-plan-thinking-only", "medium"],
  ["vllm", "nemotron-3-super", "high"],
  ["zai", "glm-binary", "high"],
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

it.each([
  ["large-4", "low", ["mistral-large-4", "mistral-5", "mistral-zai-glm-5-3"], 13],
  ["medium-3-5", "high", ["mistral-medium-3-5", "mistral-small-4"], 3],
] as const)(
  "updates the ordered catalog aliases when the Mistral %s recipe changes",
  async (slug, level, profileNames, rowCount) => {
    files.clear();
    const updated = setBuiltinLevel("mistral", slug, level);
    const outputs = await generateModelProfileModules();
    const hostPath = "src/agents/model-profiles/plugin-bindings.generated.ts";
    for (const name of profileNames) {
      expect(outputs.get(hostPath)).toContain(
        runtimeJson({ ...updated, metadata: { ...updated.metadata, name } }),
      );
    }

    const profileIds = new Set<string>(profileNames.map((name) => `openclaw/${name}`));
    const affected = new Set<string>();
    const expectedDefaults = structuredClone(PROVIDER_MANIFEST_MODEL_DEFAULTS);
    for (const entry of expectedDefaults) {
      if (entry.provider !== "mistral" || !profileIds.has(entry.profileId)) {
        continue;
      }
      affected.add(entry.model);
      Object.assign(entry, { defaultThinkingLevel: level });
    }
    expect(affected.size).toBe(rowCount);

    const tablePath = "src/plugins/provider-manifest-defaults.generated.ts";
    const { code } = await transform(expectDefined(outputs.get(tablePath), tablePath), {
      loader: "ts",
      format: "esm",
    });
    const specifier = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
    const compiled = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    expect(compiled.PROVIDER_MANIFEST_MODEL_DEFAULTS).toStrictEqual(expectedDefaults);

    const manifestPath = "extensions/mistral/openclaw.plugin.json";
    const expectedManifest = JSON.parse(readFileSync(new URL(manifestPath, root), "utf8"));
    for (const row of expectedManifest.modelCatalog.providers.mistral.models) {
      if (affected.has(row.id)) {
        row.compat = { ...row.compat, defaultThinkingLevel: level };
      }
    }
    expect(JSON.parse(expectDefined(outputs.get(manifestPath), manifestPath))).toStrictEqual(
      expectedManifest,
    );
  },
);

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
  {
    providerId: "qwen",
    slug: "qwen-3-8-flash",
    ids: ["qwen3.8-flash"],
    derived: [{ slug: "qwen-3-8-max", profileName: "qwen-3-8-max", ids: ["qwen3.8-max"] }],
  },
  {
    providerId: "qwen",
    slug: "token-plan-qwen-3-8-flash",
    ids: ["qwen3.8-flash"],
    derived: [
      {
        slug: "token-plan-qwen-3-8-max",
        profileName: "qwen-token-plan-qwen-3-8-max",
        ids: ["qwen3.8-max"],
      },
    ],
  },
  { providerId: "qwen", slug: "qwen-4-max", ids: ["qwen4-max"] },
  { providerId: "qwen", slug: "token-plan-qwen-4-max", ids: ["qwen4-max"] },
  {
    providerId: "xiaomi",
    slug: "mimo-2-6-pro",
    ids: ["mimo-v2.6-pro"],
    derived: [
      { slug: "mimo-2-6-flash", profileName: "xiaomi-mimo-2-6-flash", ids: ["mimo-v2.6-flash"] },
      { slug: "mimo-2-5", profileName: "xiaomi-mimo-2-5", ids: ["mimo-v2.5"] },
      { slug: "mimo-2-5-pro", profileName: "xiaomi-mimo-2-5-pro", ids: ["mimo-v2.5-pro"] },
    ],
  },
  { providerId: "xiaomi", slug: "mimo-2-6-pro-ultraspeed", ids: ["mimo-v2.6-pro-ultraspeed"] },
  {
    providerId: "zai",
    slug: "glm-binary",
    ids: ["glm-5-turbo", "glm-5v-turbo", "glm-5.1"],
    derived: [{ slug: "glm-5-2", profileName: "zai-glm-5-2", ids: ["glm-5.2"] }],
  },
  {
    providerId: "zai",
    slug: "glm-5-3",
    ids: ["glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"],
    catalog: { modelId: "glm-5.4", profileName: "zai-glm-5-4" },
  },
])(
  "projects the same changed level to the $slug host and exact fallback models",
  async ({ providerId, slug, ids, derived = [], catalog }) => {
    files.clear();
    const original = await generateModelProfileModules();
    const updated = setBuiltinLevel(providerId, slug, "low");
    const host = "src/agents/model-profiles/plugin-bindings.generated.ts";
    const fallbacks = [{ slug, profileName: updated.metadata.name, ids }, ...derived];
    const outputs = await generateModelProfileModules();
    const changedPaths = [host];
    for (const { slug: outputSlug, profileName, ids: modelIds } of fallbacks) {
      const plugin = `extensions/${providerId}/model-profiles/${outputSlug}.generated.ts`;
      changedPaths.push(plugin);
      expect(outputs.get(host)).toContain(
        runtimeJson({ ...updated, metadata: { ...updated.metadata, name: profileName } }),
      );
      const fallback = expectDefined(outputs.get(plugin), "plugin fallback");
      for (const model of modelIds) {
        expect(fallback).toContain(`["${model}", "low"]`);
      }
    }
    if (catalog) {
      const { modelId, profileName } = catalog;
      const manifestPath = `extensions/${providerId}/openclaw.plugin.json`;
      const defaultsPath = "src/plugins/provider-manifest-defaults.generated.ts";
      changedPaths.push(manifestPath, defaultsPath);
      expect(outputs.get(host)).toContain(
        runtimeJson({ ...updated, metadata: { ...updated.metadata, name: profileName } }),
      );
      const expectedManifest = JSON.parse(expectDefined(original.get(manifestPath), manifestPath));
      const models = expectedManifest.modelCatalog.providers[providerId].models;
      const row = expectDefined(
        models.find(({ id }: { id: string }) => id === modelId),
        modelId,
      );
      row.compat = { ...row.compat, defaultThinkingLevel: "low" };
      expect(JSON.parse(expectDefined(outputs.get(manifestPath), manifestPath))).toEqual(
        expectedManifest,
      );

      const before = expectDefined(original.get(defaultsPath), defaultsPath);
      const expected = before.replace(
        /(profileId: "openclaw\/zai-glm-5-4",[\s\S]*?model: "glm-5\.4",\s*scope: "catalog",\s*defaultThinkingLevel: )"max"/u,
        '$1"low"',
      );
      expect(expected).not.toBe(before);
      expect(outputs.get(defaultsPath)).toBe(expected);
    }
    expect(
      [...outputs.keys()].filter((path) => outputs.get(path) !== original.get(path)).toSorted(),
    ).toEqual(changedPaths.toSorted());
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

describe("the emitted Astra binding", () => {
  const astraClass = "openclaw:openai-gpt-6-astra";
  const family = "extensions/openai/model-profiles/openai.yml";
  const astraRoute = {
    profileName: "openai-gpt-6-astra",
    parentProfileId: "openclaw/openai",
    classId: astraClass,
  } as const;
  const astraWires = ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"];
  const inventory = [
    ["OPENAI", family, { selector: { classId: "openclaw:openai" } }],
    ["OPENAI_GPT6_ASTRA", astraRoute],
    [
      "OPENAI_GPT6_SOL",
      {
        profileName: "openai-gpt-6-sol",
        parentProfileId: "openclaw/openai",
        classId: "openclaw:openai-gpt-6-sol",
      },
    ],
  ] as const satisfies readonly ProfileRegistration[];
  const host = { compileHostRegistry: true };
  const sharedFamily = parseAgentProfileV2Yaml(readFileSync(new URL(family, root), "utf8"));

  beforeEach(() => {
    files.delete(new URL(baseSource, root).href);
  });

  const astraId = "openclaw/openai-gpt-6-astra";
  const layerPath = "extensions/openai/model-profiles/astra-test-layer.yml";
  const layerId = "openclaw/astra-test-layer";
  const layer = {
    ...resource("astra-test-layer"),
    extends: "openclaw/openai",
    spec: { common: common({ generation: { verbosity: "medium" } }) },
  };
  function putAstraLayer(wireModelIds = astraWires) {
    put(layerPath, layer);
    return [
      inventory[0],
      [inventory[1][0], { ...astraRoute, parentProfileId: layerId, wireModelIds }],
      inventory[2],
    ] as const satisfies readonly ProfileRegistration[];
  }

  it("loads inherited Astra verbosity from the emitted private profile through the built-in registry", async () => {
    const baselineIds = await generateModelProfileModules(inventory, host);
    const layered = putAstraLayer();
    const outputs = await generateModelProfileModules(
      [...layered, ["ASTRA_TEST_LAYER", layerPath]],
      host,
    );
    const idsTarget = "src/agents/model-profiles/public-ids.generated.ts";
    expect(outputs.get(idsTarget)).toBe(expectDefined(baselineIds.get(idsTarget), "public IDs"));

    const generated = expectDefined(
      outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts"),
      "compiled Astra bindings",
    );
    const { code } = await transform(generated, { loader: "ts", format: "esm" });
    const specifier = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
    const bindings: typeof import("../../src/agents/model-profiles/plugin-bindings.generated.js") =
      await import(specifier);
    vi.doMock(
      "../../src/agents/model-profiles/plugin-bindings.generated.js",
      async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import("../../src/agents/model-profiles/plugin-bindings.generated.js")
          >();
        return {
          ...actual,
          PLUGIN_MODEL_PROFILE_ANCESTORS: bindings.PLUGIN_MODEL_PROFILE_ANCESTORS,
          PLUGIN_MODEL_PROFILE_BINDINGS: bindings.PLUGIN_MODEL_PROFILE_BINDINGS,
        };
      },
    );
    try {
      const { resolvePreparedBuiltInProfile: resolve } =
        await import("../../src/agents/model-profiles/built-in-registry.js");
      const { buildModelProfileReport } =
        await import("../../src/agents/system-prompt-profile-report.js");
      for (const runtime of ["embedded", "codex"] as const) {
        const context = {
          task: "chat" as const,
          runtime,
          providerId: "openai",
          canonicalModelId: "gpt-6.2-astra",
          wireModelId: "gpt-6.2-astra",
          classes: [astraClass],
        };
        for (const [selection, source] of [
          [{ defaults: astraId }, "defaults-explicit"],
          [{ agent: astraId, defaults: layerId }, "agent-explicit"],
          [{ agent: "auto", defaults: layerId }, "class"],
        ] as const) {
          expect(resolve(context, selection).resolved).toMatchObject({
            profileId: astraId,
            selection: { source },
            common: {
              behavior: {
                chat: {
                  defaults: {
                    generation: { verbosity: "medium" },
                    tools: { parallelCalls: true },
                  },
                },
              },
            },
          });
        }
        const report = buildModelProfileReport(resolve(context, { agent: astraId }));
        expect(report.profileId).toBe(astraId);
        expect(JSON.stringify(report)).not.toContain(layerId);
        for (const selection of [{ agent: layerId }, { defaults: layerId }]) {
          expect(() => resolve(context, selection)).toThrow("Unknown profile: " + layerId);
        }
        for (const [ineligible, issue] of [
          [{ providerId: "clawrouter" }, "mismatch:providerId"],
          [{ wireModelId: "other-wire" }, "mismatch:wireModelId"],
          [{ classes: ["openclaw:openai"] }, "mismatch:classes"],
        ] as const) {
          expect(() => resolve({ ...context, ...ineligible }, { agent: astraId })).toThrow(
            expect.objectContaining({ issues: [astraId + ":" + issue] }),
          );
        }
        expect(
          resolve({
            ...context,
            wireModelId: "gpt-6.2-sol",
            canonicalModelId: "gpt-6.2-sol",
            classes: ["openclaw:openai-gpt-6-sol"],
          }).resolved.common?.behavior?.chat?.defaults,
        ).toMatchObject({
          generation: { verbosity: "low" },
          tools: { parallelCalls: true },
        });
      }
    } finally {
      vi.doUnmock("../../src/agents/model-profiles/plugin-bindings.generated.js");
      vi.resetModules();
    }
  });

  it.each([
    {
      description: "route scope",
      override: { appliesTo: { runtimes: ["embedded"] } },
      message: "private, unscoped ancestry",
    },
    {
      description: "no defaults",
      override: { spec: {} },
      message: "Astra ancestor must override verbosity",
    },
    {
      description: "unsupported tools",
      override: { spec: { common: common({ tools: { parallelCalls: false } }) } },
      message: "Astra ancestor must override verbosity",
    },
  ])("rejects an Astra ancestor with $description", async ({ override, message }) => {
    const layered = putAstraLayer();
    put(layerPath, { ...layer, ...override });
    await expect(
      generateModelProfileModules([...layered, ["ASTRA_TEST_LAYER", layerPath]], host),
    ).rejects.toThrow(message);
  });

  it("rejects an Astra ancestor bound as a separate profile", async () => {
    const layered = putAstraLayer();
    await expect(
      generateModelProfileModules(
        [
          ...layered,
          ["ASTRA_TEST_LAYER", layerPath, { selector: { classId: "openclaw:astra-test-layer" } }],
        ],
        host,
      ),
    ).rejects.toThrow("private, unscoped ancestry");
  });

  it.each([
    ["GPT5", "private, unscoped ancestry"],
    ["SMALL", "private, unscoped ancestry"],
    ["OPENAI", "Duplicate built-in model profile export stem"],
  ])(
    "rejects an Astra ancestor using occupied host export stem %s",
    async (exportStem, message) => {
      const layered = putAstraLayer();
      await expect(
        generateModelProfileModules([...layered, [exportStem, layerPath]], host),
      ).rejects.toThrow(message);
    },
  );

  it("rejects an authored exact Astra wire filter missing a catalog model", async () => {
    const layered = putAstraLayer(["gpt-6.2-astra"]);
    await expect(
      generateModelProfileModules([...layered, ["ASTRA_TEST_LAYER", layerPath]], host),
    ).rejects.toThrow("Astra wire predicates must cover the exact catalog models");
  });

  it("rejects an exact wire filter on the typed Sol registration", async () => {
    const [exportStem, route] = inventory[2];
    const invalid = [
      exportStem,
      { ...route, wireModelIds: ["gpt-6-sol"] },
    ] as unknown as ProfileRegistration;
    await expect(
      generateModelProfileModules([inventory[0], inventory[1], invalid], host),
    ).rejects.toThrow("Exact OpenAI route wire filters are only supported for Astra");
  });

  it("rejects a private ancestor shared by Sol", async () => {
    const [familyEntry, astraEntry, [solStem, solRoute]] = putAstraLayer();
    await expect(
      generateModelProfileModules(
        [
          familyEntry,
          astraEntry,
          [solStem, { ...solRoute, parentProfileId: layerId }],
          ["ASTRA_TEST_LAYER", layerPath],
        ],
        host,
      ),
    ).rejects.toThrow("private, unscoped ancestry");
  });

  it("keeps the Astra and Sol class routes with the same shared provider set in either order", async () => {
    put(family, {
      ...sharedFamily,
      appliesTo: { providers: ["clawrouter", "openai"], tasks: ["chat"] },
    });
    const outputs = await generateModelProfileModules(inventory, host);
    expect(outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts")).toContain(
      '[OPENAI_GPT6_SOL_MODEL_PROFILE, { classId: "openclaw:openai-gpt-6-sol" }]',
    );
  });

  it("rejects a complete host inventory without an Astra binding and accepts unrelated partial generation", async () => {
    const unrelated = [inventory[0], inventory[2]];
    await expect(generateModelProfileModules(unrelated, host)).rejects.toThrow(
      "The host inventory must emit exactly one Astra class binding",
    );
    const partial = await generateModelProfileModules(unrelated);
    expect(partial.has("src/agents/model-profiles/openai-gpt-6-sol.generated.ts")).toBe(true);
    expect(partial.has("src/agents/model-profiles/plugin-bindings.generated.ts")).toBe(false);
  });

  it("rejects a foreign provider association that emits a second Astra class binding", async () => {
    const foreignPath = "extensions/synthetic/model-profiles/foreign-astra.yml";
    const foreign = (classId: string): ProfileSource => [
      "FOREIGN",
      foreignPath,
      { provider, classId, defaultThinkingLevels: ["high"] },
    ];
    put(
      foreignPath,
      leaf("foreign-astra", "openclaw:foreign-class", { reasoning: { level: "high" } }),
    );
    const control = await generateModelProfileModules(
      [...inventory, foreign("openclaw:foreign-class")],
      host,
    );
    expect(control.get("src/agents/model-profiles/plugin-bindings.generated.ts")).toContain(
      'FOREIGN_MODEL_PROFILE, { classId: "openclaw:foreign-class" }',
    );
    put(foreignPath, leaf("foreign-astra", astraClass, { reasoning: { level: "high" } }));
    await expect(
      generateModelProfileModules([...inventory, foreign(astraClass)], host),
    ).rejects.toThrow("The host inventory must emit exactly one Astra class binding");
  });

  it("rejects a valid exact embedded selector that would replace Astra in automatic selection", async () => {
    const wireModelId = "gpt-6.2-astra";
    const competingPath = "extensions/openai/model-profiles/astra-competitor.yml";
    put(competingPath, {
      ...leaf("astra-competitor", astraClass, { reasoning: { level: "high" } }),
      appliesTo: {
        providers: ["openai"],
        runtimes: ["embedded"],
        tasks: ["chat"],
        modelIds: [{ exact: wireModelId }],
      },
    });
    const competing: ProfileSource = [
      "COMPETING",
      competingPath,
      { selector: { canonicalModelId: wireModelId }, route: { provider: "openai", wireModelId } },
    ];
    await expect(generateModelProfileModules([...inventory, competing], host)).rejects.toThrow(
      "Astra must remain the automatic class profile for embedded/gpt-6.2-astra; got openclaw/astra-competitor",
    );
  });

  it.each([
    { modelIds: ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"].map((exact) => ({ exact })) },
    { runtimes: ["embedded", "codex"] },
  ])(
    "rejects a shared OpenAI family filter that can narrow sibling routes %#",
    async (restriction) => {
      put(family, { ...sharedFamily, appliesTo: { ...sharedFamily.appliesTo, ...restriction } });
      await expect(generateModelProfileModules(inventory, host)).rejects.toThrow(
        "The shared OpenAI family must retain unscoped OpenAI and ClawRouter chat routes",
      );
    },
  );
});
