import { readFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { transform } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateModelProfileModules,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";
import { intersectProfileScopes } from "../../scripts/lib/model-profile-scope.mjs";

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

const astraHostSources = [
  [
    "OPENAI",
    "extensions/openai/model-profiles/openai.yml",
    { selector: { classId: "openclaw:openai" } },
  ],
  [
    "OPENAI_GPT6_ASTRA",
    "extensions/openai/model-profiles/gpt-6-astra.yml",
    { selector: { classId: "openclaw:openai-gpt-6-astra" } },
  ],
  [
    "OPENAI_GPT6_SOL",
    "extensions/openai/model-profiles/gpt-6-sol.yml",
    { selector: { classId: "openclaw:openai-gpt-6-sol" } },
  ],
] as const satisfies readonly ProfileSource[];

const anthropicConfigProfile = [
  "ANTHROPIC_API_KEY",
  "extensions/anthropic/model-profiles/api-key-cache.yml",
  { consumer: "anthropic-api-key-config" },
] as const satisfies ProfileSource;
const anthropicCatalogProfile = [
  "ANTHROPIC_MODERN",
  "extensions/anthropic/model-profiles/modern-output-limit.yml",
  { consumer: "anthropic-modern-catalog" },
] as const satisfies ProfileSource;

it("projects inherited Anthropic request and catalog defaults in the full host compiler", async () => {
  files.delete(new URL(baseSource, root).href);
  const options = { compileHostRegistry: true };
  const baseline = await generateModelProfileModules(astraHostSources, options);
  const parentPath = "extensions/anthropic/model-profiles/shared-fixture.yml";
  const sharedDefaults = {
    cache: { retention: "none" },
    generation: { maxOutputTokens: 32_000, temperature: 0.5 },
    tools: { parallelCalls: false },
  };
  put(parentPath, {
    ...resource("anthropic-shared"),
    extends: "openclaw/base",
    appliesTo: { providers: ["anthropic"], runtimes: ["embedded"], tasks: ["chat"] },
    spec: {
      common: {
        behavior: {
          chat: { defaults: sharedDefaults, prompt: { instructions: { text: "fixture only" } } },
        },
      },
    },
  });
  const providers = ["anthropic"];
  put(anthropicConfigProfile[1], {
    ...leaf("anthropic-config", "openclaw:anthropic-api-key-config", {}),
    extends: "openclaw/anthropic-shared",
    appliesTo: {
      providers,
      runtimes: ["embedded"],
      tasks: ["chat"],
      classes: ["openclaw:anthropic-api-key-config"],
    },
    spec: {},
  });
  put(anthropicCatalogProfile[1], {
    ...leaf("anthropic-catalog", "openclaw:anthropic-modern-output-limit", {
      generation: { maxOutputTokens: 48_000 },
    }),
    extends: "openclaw/anthropic-shared",
    appliesTo: {
      providers,
      runtimes: ["embedded"],
      tasks: ["chat"],
      classes: ["openclaw:anthropic-modern-output-limit"],
    },
  });

  const sources = [
    ...astraHostSources,
    ["ANTHROPIC_SHARED", parentPath],
    anthropicConfigProfile,
    anthropicCatalogProfile,
  ] as const satisfies readonly ProfileSource[];
  const outputs = await generateModelProfileModules(sources, options);
  expect([...outputs.keys()].filter((path) => !baseline.has(path)).toSorted()).toEqual([
    "extensions/anthropic/model-profiles/api-key-cache.generated.ts",
    "extensions/anthropic/model-profiles/modern-output-limit.generated.ts",
  ]);
  for (const [path, content] of baseline) {
    expect(outputs.get(path), path).toBe(content);
  }
  for (const [recipe, maxOutputTokens] of [
    [anthropicConfigProfile, 32_000],
    [anthropicCatalogProfile, 48_000],
  ] as const) {
    const target = recipe[1].replace(/\.yml$/u, ".generated.ts");
    const { code } = await transform(expectDefined(outputs.get(target), target), {
      loader: "ts",
      format: "esm",
    });
    const specifier = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
    const compiled = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    expect({ ...compiled }).toEqual({
      [recipe[0] + "_PROFILE_DEFAULTS"]: {
        cache: { retention: "none" },
        generation: { maxOutputTokens },
      },
    });
  }

  const selectablePath = "extensions/anthropic/model-profiles/selectable-fixture.yml";
  const selectableClass = "openclaw:anthropic-selectable-fixture";
  put(selectablePath, {
    ...leaf("anthropic-selectable", selectableClass, { reasoning: { level: "medium" } }),
    extends: "openclaw/anthropic-shared",
    appliesTo: { providers: ["anthropic"], tasks: ["chat"], classes: [selectableClass] },
  });
  await expect(
    generateModelProfileModules(
      [
        ...sources,
        ["ANTHROPIC_SELECTABLE", selectablePath, { selector: { classId: selectableClass } }],
      ],
      options,
    ),
  ).rejects.toThrow("Anthropic pre-selection ancestry is private to bootstrap consumers");

  const foreignParent = "extensions/synthetic/model-profiles/shared-fixture.yml";
  put(
    foreignParent,
    JSON.parse(expectDefined(files.get(new URL(parentPath, root).href), parentPath)),
  );
  await expect(
    generateModelProfileModules(
      [
        ...astraHostSources,
        ["ANTHROPIC_SHARED", foreignParent],
        anthropicConfigProfile,
        anthropicCatalogProfile,
      ],
      options,
    ),
  ).rejects.toThrow("Anthropic pre-selection ancestor must belong to the Anthropic plugin");
});

it("checks Anthropic ownership before retaining a bound parent in the host registry", async () => {
  files.delete(new URL(baseSource, root).href);
  put(manifestSource, { id: "synthetic", providers: ["anthropic"] });
  const classId = "openclaw:anthropic-api-key-config";
  const parent = leaf("anthropic-bound", classId, { cache: { retention: "none" } });
  parent.appliesTo.providers = ["anthropic"];
  const ownedParent = "extensions/anthropic/model-profiles/bound-fixture.yml";
  put(ownedParent, parent);
  put(cacheSource, parent);
  put(anthropicConfigProfile[1], {
    ...parent,
    metadata: { ...parent.metadata, name: "anthropic-config" },
    extends: "openclaw/anthropic-bound",
    spec: {},
  });
  const generate = (source: string) =>
    generateModelProfileModules(
      [
        ...astraHostSources,
        ["ANTHROPIC_BOUND", source, { provider: "anthropic", classId, fallback: "cacheRetention" }],
        anthropicConfigProfile,
      ],
      { compileHostRegistry: true },
    );

  const outputs = await generate(ownedParent);
  expect(outputs.get("extensions/anthropic/model-profiles/api-key-cache.generated.ts")).toContain(
    'retention: "none"',
  );
  expect(outputs.get("src/agents/model-profiles/public-ids.generated.ts")).toContain(
    "openclaw/anthropic-bound",
  );
  await expect(generate(cacheSource)).rejects.toThrow(
    "Anthropic pre-selection ancestor must belong to the Anthropic plugin: openclaw/anthropic-bound",
  );
});

it("checks Anthropic ownership before skipping standalone host ancestors", async () => {
  files.delete(new URL(baseSource, root).href);
  const config = leaf("anthropic-config", "openclaw:anthropic-api-key-config", {
    cache: { retention: "short" },
  });
  config.appliesTo.providers = ["anthropic"];
  put(anthropicConfigProfile[1], { ...config, extends: "openclaw/gpt-5" });
  await expect(
    generateModelProfileModules(
      [
        ...astraHostSources,
        ["GPT5", "src/agents/model-profiles/gpt-5.yml"],
        anthropicConfigProfile,
      ],
      { compileHostRegistry: true },
    ),
  ).rejects.toThrow(
    "Anthropic pre-selection ancestor must belong to the Anthropic plugin: openclaw/gpt-5",
  );
});

it.each([
  [
    anthropicConfigProfile,
    "openclaw:anthropic-api-key-config",
    { generation: { maxOutputTokens: 32_000 } },
  ],
  [
    anthropicCatalogProfile,
    "openclaw:anthropic-modern-output-limit",
    { cache: { retention: "short" } },
  ],
] as const)("requires the resolved default needed by %j", async (recipe, classId, defaults) => {
  const profile = leaf("anthropic-fixture", classId, defaults);
  put(recipe[1], { ...profile, appliesTo: { ...profile.appliesTo, providers: ["anthropic"] } });
  await expect(generateModelProfileModules([recipe])).rejects.toThrow("Missing profile default");
});

it("requires a single owner source for a pre-selection consumer", async () => {
  const profile = leaf("anthropic-config", "openclaw:anthropic-api-key-config", {
    cache: { retention: "short" },
  });
  const owned = {
    ...profile,
    appliesTo: { ...profile.appliesTo, providers: ["anthropic"] },
  };
  const duplicatePath = "extensions/anthropic/model-profiles/second-config.yml";
  put(anthropicConfigProfile[1], owned);
  put(duplicatePath, { ...owned, ...resource("second-config") });
  await expect(
    generateModelProfileModules([
      anthropicConfigProfile,
      ["SECOND_CONFIG", duplicatePath, anthropicConfigProfile[2]],
    ]),
  ).rejects.toThrow("Duplicate pre-selection profile consumer");

  put(manifestSource, { id: "synthetic", providers: ["anthropic"] });
  put(cacheSource, owned);
  await expect(
    generateModelProfileModules([["FOREIGN_CONFIG", cacheSource, anthropicConfigProfile[2]]]),
  ).rejects.toThrow("Invalid plugin profile fallback owner");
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
  const inventory = astraHostSources;
  const family = inventory[0][1];
  const astraClass = inventory[1][2].selector.classId;
  const host = { compileHostRegistry: true };
  const sharedFamily = parseAgentProfileV2Yaml(readFileSync(new URL(family, root), "utf8"));

  beforeEach(() => {
    files.delete(new URL(baseSource, root).href);
  });

  const astraId = "openclaw/openai-gpt-6-astra";
  const astraPath = inventory[1][1];
  const layerPath = "extensions/openai/model-profiles/astra-test-layer.yml";
  const layerId = "openclaw/astra-test-layer";
  const layer = {
    ...resource("astra-test-layer"),
    extends: "openclaw/openai",
    spec: { common: common({ generation: { verbosity: "medium" } }) },
  };
  const authored = parseAgentProfileV2Yaml(readFileSync(new URL(astraPath, root), "utf8"));

  function putAstraLayer() {
    put(astraPath, {
      ...authored,
      extends: layerId,
      appliesTo: {
        ...authored.appliesTo,
        modelIds: ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"].map((exact) => ({ exact })),
      },
    });
    put(layerPath, layer);
  }

  it("loads inherited Astra verbosity from the emitted private profile through the built-in registry", async () => {
    const baselineIds = await generateModelProfileModules(inventory, host);
    putAstraLayer();
    const outputs = await generateModelProfileModules(
      [...inventory, ["ASTRA_TEST_LAYER", layerPath]],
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
        expect(() =>
          resolve({ ...context, wireModelId: "other-wire" }, { agent: astraId }),
        ).toThrow("Explicit profile does not apply");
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
    putAstraLayer();
    put(layerPath, { ...layer, ...override });
    await expect(
      generateModelProfileModules([...inventory, ["ASTRA_TEST_LAYER", layerPath]], host),
    ).rejects.toThrow(message);
  });

  it("rejects an Astra ancestor bound as a separate profile", async () => {
    putAstraLayer();
    await expect(
      generateModelProfileModules(
        [
          ...inventory,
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
      putAstraLayer();
      await expect(
        generateModelProfileModules([...inventory, [exportStem, layerPath]], host),
      ).rejects.toThrow(message);
    },
  );

  it("rejects an authored exact Astra wire filter missing a catalog model", async () => {
    putAstraLayer();
    put(astraPath, {
      ...authored,
      extends: layerId,
      appliesTo: { ...authored.appliesTo, modelIds: [{ exact: "gpt-6.2-astra" }] },
    });
    await expect(
      generateModelProfileModules([...inventory, ["ASTRA_TEST_LAYER", layerPath]], host),
    ).rejects.toThrow("Astra wire predicates must cover the exact catalog models");
  });

  it("rejects a private ancestor shared by Sol", async () => {
    putAstraLayer();
    const solPath = inventory[2][1];
    const sol = parseAgentProfileV2Yaml(readFileSync(new URL(solPath, root), "utf8"));
    put(solPath, { ...sol, extends: layerId });
    await expect(
      generateModelProfileModules([...inventory, ["ASTRA_TEST_LAYER", layerPath]], host),
    ).rejects.toThrow("private, unscoped ancestry");
  });

  it("keeps the Astra and Sol class routes with the same shared provider set in either order", async () => {
    put(family, {
      ...sharedFamily,
      appliesTo: { providers: ["clawrouter", "openai"], tasks: ["chat"] },
    });
    const outputs = await generateModelProfileModules(inventory, host);
    expect(outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts")).toContain(
      "OPENAI_GPT6_SOL_MODEL_PROFILE",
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
