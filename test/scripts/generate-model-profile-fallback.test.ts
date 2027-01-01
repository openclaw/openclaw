import { readFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { transform } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  generateModelProfileModules,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";
import type { ProviderModelProfilePolicy } from "../../src/agents/model-profile.types.js";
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

it("rejects new plugin-only scalar associations", async () => {
  await expect(
    generateModelProfileModules([[cache[0], cacheSource, { ...cache[2], pluginOnly: true }]]),
  ).rejects.toThrow("Read the resolved model profile instead");
});

it("keeps an unassociated chat profile host-only", async () => {
  const outputs = await generateModelProfileModules([["FAST", cacheSource]]);
  expect(outputs.has("src/agents/model-profiles/synthetic-cache.generated.ts")).toBe(true);
  expect(outputs.has("extensions/synthetic/model-profiles/cache.generated.ts")).toBe(false);
});

it.each([
  [baseSource, { defaults: { context: { budgetTokens: 1000 } } }],
  [
    "extensions/openai/model-profiles/openai.yml",
    { defaults: { generation: { maxOutputTokens: 4096 } } },
  ],
  [
    "extensions/openai/model-profiles/openai.yml",
    { prompt: { runtimeInstructions: { file: { path: "prompts/turn.md" } } } },
  ],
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

it.each([{ generation: { verbosity: "low" } }, { tools: { parallelCalls: false } }])(
  "rejects request defaults that the Google binding cannot apply (%j)",
  async (fields) => {
    files.clear();
    const source = "extensions/google/model-profiles/gemini-3-5-flash.yml";
    const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
    put(source, {
      ...profile,
      spec: { common: common({ reasoning: { level: "medium" }, ...fields }) },
    });
    await expect(generateModelProfileModules()).rejects.toThrow(
      `Unsupported built-in chat request defaults: openclaw/${profile.metadata.name}`,
    );
  },
);

it("rejects cache retention that the native Muse route cannot apply", async () => {
  files.clear();
  const source = "extensions/meta/model-profiles/muse-spark-1.3.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  put(source, {
    ...profile,
    spec: { common: common({ reasoning: { level: "high" }, cache: { retention: "long" } }) },
  });
  await expect(generateModelProfileModules()).rejects.toThrow(
    `Unsupported built-in chat cache retention: openclaw/${profile.metadata.name}`,
  );
});

it("resolves Gemini exact-model thinking through an ancestor scoped to the wire model", async () => {
  files.clear();
  const source = "extensions/google/model-profiles/gemini-3-5-flash.yml";
  const ancestor = "extensions/google/model-profiles/gemini-family-fixture.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  put(ancestor, {
    ...resource("gemini-family-fixture"),
    extends: "openclaw/base",
    appliesTo: { ...profile.appliesTo, modelIds: [{ exact: "gemini-3.5-flash" }] },
    spec: profile.spec,
  });
  put(source, { ...profile, extends: "openclaw/gemini-family-fixture", spec: {} });
  const outputs = await generateModelProfileModules(
    [
      ["FAMILY", ancestor],
      [
        "GOOGLE_GEMINI_35_FLASH",
        source,
        {
          provider: "google",
          canonicalModelId: "gemini-3.5-flash",
          defaultThinkingLevels: ["medium"],
        },
      ],
    ],
    { compileHostRegistry: true },
  );
  expect(outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts")).toContain(
    'canonicalModelId: "gemini-3.5-flash"',
  );
});

it.each(["opus-5", "opus-5-6"])(
  "requires the Anthropic %s leaf to inherit its reasoning profile",
  async (model) => {
    files.clear();
    const source = `extensions/anthropic/model-profiles/${model}.yml`;
    const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
    put(source, { ...profile, extends: "openclaw/base" });
    await expect(generateModelProfileModules()).rejects.toThrow(
      `Invalid inheritance-only chat profile: ${profile.metadata.name}`,
    );
  },
);

it.each([true, false])(
  "uses the Grok catalog route to resolve an ancestor (matching=%s)",
  async (matching) => {
    files.clear();
    const source = "extensions/xai/model-profiles/grok-4-3.yml";
    const familySource = "extensions/xai/model-profiles/grok-family-fixture.yml";
    const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
    put(familySource, {
      ...resource("grok-family-fixture"),
      extends: "openclaw/base",
      appliesTo: {
        providers: ["xai"],
        runtimes: ["embedded"],
        tasks: ["chat"],
        modelIds: [{ exact: matching ? "grok-4.3" : "grok-4.5" }],
      },
      spec: { common: common({ reasoning: { level: "medium" } }) },
    });
    put(source, { ...profile, extends: "openclaw/grok-family-fixture", spec: {} });
    const generate = generateModelProfileModules(
      [
        ["FAMILY", familySource],
        ["XAI_GROK_43", source, { provider: "xai", model: "grok-4.3", scope: "catalog" }],
      ],
      { compileHostRegistry: true },
    );
    if (!matching) {
      await expect(generate).rejects.toThrow("Explicit profile does not apply");
      return;
    }
    const outputs = await generate;
    const manifest = JSON.parse(
      expectDefined(outputs.get("extensions/xai/openclaw.plugin.json"), "generated XAI manifest"),
    );
    expect(manifest.modelCatalog.providers.xai.models).toContainEqual(
      expect.objectContaining({
        id: "grok-4.3",
        compat: expect.objectContaining({ defaultThinkingLevel: "medium" }),
      }),
    );
    expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
      'defaultThinkingLevel: "medium"',
    );
  },
);

it("rejects inherited request defaults on a new unsupported route", async () => {
  files.clear();
  put(thinkingSource, {
    ...resource("unsupported-route"),
    extends: "openclaw/openai",
    appliesTo: { providers: ["clawrouter"], tasks: ["chat"], runtimes: ["embedded"] },
    spec: { common: common({ reasoning: { level: "medium" } }) },
  });
  await expect(
    generateModelProfileModules(
      [
        [
          "OPENAI",
          "extensions/openai/model-profiles/openai.yml",
          { selector: { classId: "openclaw:openai" } },
        ],
        ["MODEL", thinkingSource, { selector: { canonicalModelId: "unsupported-route" } }],
      ],
      { compileHostRegistry: true },
    ),
  ).rejects.toThrow("Unsupported built-in chat request defaults: openclaw/unsupported-route");
});

it("rejects unsupported owner settings before initializing the host registry", async () => {
  files.clear();
  const source = "extensions/google/model-profiles/gemini-3-5-flash.yml";
  const profile = parseAgentProfileV2Yaml(readFileSync(new URL(source, root), "utf8"));
  put(source, {
    ...profile,
    spec: {
      ...profile.spec,
      "openclaw.ai": {
        schemaVersion: 1,
        embedded: { chat: { defaults: { tools: { toolSearch: { maxSearch: 2 } } } } },
      },
    },
  });
  await expect(generateModelProfileModules()).rejects.toThrow(
    "Unsupported built-in chat behavior or ancestry:",
  );
});

it("registers generated ancestors and applies a bound model's layered request defaults", async () => {
  files.clear();
  const familySource = "extensions/synthetic/model-profiles/family.yml";
  const routeSource = "extensions/synthetic/model-profiles/route.yml";
  const modelId = "layered-fixture";
  const recipe = [
    ["FAMILY", familySource],
    ["ROUTE", routeSource],
    ["MODEL", thinkingSource, { selector: { canonicalModelId: modelId } }],
  ] as const satisfies readonly ProfileSource[];
  const profile = (
    name: string,
    parent: string,
    defaults: Record<string, unknown>,
    scope: { providers?: string[]; runtimes?: string[] } = {},
  ) => ({
    ...resource(name),
    extends: parent,
    appliesTo: { tasks: ["chat"], ...scope },
    spec: { common: common(defaults) },
  });
  put(familySource, {
    ...profile("synthetic-family", "openclaw/base", { reasoning: { level: "medium" } }),
    metadata: {
      ...resource("synthetic-family").metadata,
      sources: [{ uri: "https://example.com/model-card", revision: "2027-01-01" }],
    },
  });
  put(
    routeSource,
    profile(
      "synthetic-route",
      "openclaw/synthetic-family",
      {
        generation: { verbosity: "low" },
        cache: { retention: "short" },
        tools: { parallelCalls: false },
      },
      { providers: ["openai"], runtimes: ["embedded"] },
    ),
  );
  put(
    thinkingSource,
    profile("synthetic-model", "openclaw/synthetic-route", {
      cache: { retention: "long" },
    }),
  );
  const outputs = await generateModelProfileModules(recipe, { compileHostRegistry: true });
  const generated = expectDefined(
    outputs.get("src/agents/model-profiles/plugin-bindings.generated.ts"),
    "compiled host profile inventory",
  );
  expect(generated).not.toContain("https://example.com/model-card");
  const toModuleUrl = async (source: string) => {
    const { code } = await transform(source, { loader: "ts", format: "esm" });
    return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
  };
  const compiledInventory = await toModuleUrl(generated);
  const compiledPublicIds = await toModuleUrl(
    expectDefined(outputs.get("src/agents/model-profiles/public-ids.generated.ts"), "public IDs"),
  );

  vi.resetModules();
  vi.doMock(
    "../../src/agents/model-profiles/plugin-bindings.generated.js",
    async (importOriginal) => ({
      ...(await importOriginal<
        typeof import("../../src/agents/model-profiles/plugin-bindings.generated.js")
      >()),
      ...(await import(/* @vite-ignore */ compiledInventory)),
    }),
  );
  vi.doMock("../../src/agents/model-profiles/public-ids.generated.js", async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/agents/model-profiles/public-ids.generated.js")
    >()),
    ...(await import(/* @vite-ignore */ compiledPublicIds)),
  }));
  try {
    const { hasBuiltInReasoningDefault, resolveBuiltInModelProfile } =
      await import("../../src/agents/model-profiles/built-in.js");
    const { buildModelProfileReport, readModelProfileReport } =
      await import("../../src/agents/system-prompt-profile-report.js");
    const { resolveExtraParams } =
      await import("../../src/agents/embedded-agent-runner/extra-params.js");
    const policy = await loadBundledPluginFacade<ProviderModelProfilePolicy>({
      pluginId: "openai",
      artifactBasename: "provider-policy-api",
    });
    const context = {
      providerId: "openai",
      canonicalModelId: modelId,
      task: "chat",
      runtime: "embedded",
    } as const;
    const selected = resolveBuiltInModelProfile(context, undefined, policy);
    const ancestry = [
      { profileId: "openclaw/base" },
      { profileId: "openclaw/synthetic-family" },
      { profileId: "openclaw/synthetic-route" },
      { profileId: "openclaw/synthetic-model" },
    ];
    expect(selected.resolved.ancestry.map(({ profileId }) => ({ profileId }))).toEqual(ancestry);
    const report = buildModelProfileReport(selected);
    expect(report.ancestry).toEqual(ancestry);
    expect(report.origins).toContainEqual({
      field: "/behavior/chat/defaults/reasoning/level",
      profileId: "openclaw/synthetic-family",
      kind: "profile",
      inherited: true,
    });
    expect(
      readModelProfileReport({
        source: "run",
        generatedAt: 0,
        systemPrompt: { chars: 0, projectContextChars: 0, nonProjectContextChars: 0 },
        injectedWorkspaceFiles: [],
        skills: { promptChars: 0, entries: [] },
        tools: { listChars: 0, schemaChars: 0, entries: [] },
        modelProfile: report,
      }),
    ).toEqual(report);
    expect(selected.resolved.common?.behavior?.chat?.defaults).toEqual({
      reasoning: { level: "medium" },
      cache: { retention: "long" },
      tools: { parallelCalls: false },
      generation: { verbosity: "low" },
    });
    expect(
      resolveExtraParams({
        cfg: undefined,
        provider: "openai",
        modelId,
        modelProfile: selected,
        profilePolicy: policy,
      }),
    ).toEqual({ parallel_tool_calls: false, text_verbosity: "low" });
    for (const unmatched of [
      { ...context, providerId: "elsewhere" },
      { ...context, runtime: "other-runtime" },
      { ...context, canonicalModelId: "unbound-fixture" },
    ]) {
      expect(resolveBuiltInModelProfile(unmatched).resolved.profileId).toBe("openclaw/base");
    }
    expect(hasBuiltInReasoningDefault("openai", "embedded")).toBe(true);
    expect(hasBuiltInReasoningDefault("elsewhere", "embedded")).toBe(false);
    expect(hasBuiltInReasoningDefault("openai", "other-runtime")).toBe(false);
  } finally {
    vi.doUnmock("../../src/agents/model-profiles/plugin-bindings.generated.js");
    vi.doUnmock("../../src/agents/model-profiles/public-ids.generated.js");
    vi.resetModules();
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
  put(thinkingSource, {
    ...thinkingLeaf,
    appliesTo: { providers: [provider], runtimes: ["embedded"], tasks: ["chat"] },
  });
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
