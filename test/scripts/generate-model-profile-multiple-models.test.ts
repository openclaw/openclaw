import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  generateModelProfileModules,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
      files.get(String(args[0])) ?? actual.readFileSync(...args),
  };
});
afterEach(() => files.clear());

const root = new URL("../../", import.meta.url);
const manifestPath = "extensions/fixture/openclaw.plugin.json";
const packageUrl = new URL("extensions/fixture/package.json", root).href;
const groupSource = "extensions/fixture/model-profiles/group.yml";
const otherSource = "extensions/fixture/model-profiles/other.yml";
const tablePath = "src/plugins/provider-manifest-defaults.generated.ts";
const group = ["GROUP", groupSource, { provider: "fixture", model: ["first", "current"] }] as const;
const other = ["OTHER", otherSource, { provider: "fixture", model: "later" }] as const;

function fixture(laterLevel = "medium") {
  const manifest = {
    id: "fixture",
    providers: ["fixture"],
    providerCatalogEntry: "./catalog.ts",
    modelCatalog: {
      providers: {
        fixture: {
          api: "openai-completions",
          models: [
            { id: "first", compat: { defaultThinkingLevel: "low", supportsReasoningEffort: true } },
            { id: "current", compat: { defaultThinkingLevel: "high" } },
            { id: "later", compat: { defaultThinkingLevel: laterLevel } },
            { id: "untouched", name: "Unchanged", compat: { supportsReasoningEffort: false } },
          ],
        },
      },
    },
  };
  for (const [source, name, level] of [
    [groupSource, "group", "high"],
    [otherSource, "other", "medium"],
  ] as const) {
    files.set(
      new URL(source, root).href,
      JSON.stringify({
        apiVersion: "agentprofiles.io/v2",
        kind: "AgentProfile",
        metadata: { namespace: "fixture", name },
        extends: "openclaw/base",
        spec: { common: { behavior: { chat: { defaults: { reasoning: { level } } } } } },
      }),
    );
  }
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest, null, "\t") + "\n\n");
  files.set(packageUrl, JSON.stringify({ openclaw: { extensions: ["./index.ts"] } }));
  return manifest;
}

it.each(["low", "medium"])(
  "accumulates multiple rows and leaves when the later row starts at %s",
  async (laterLevel) => {
    const manifest = fixture(laterLevel);
    const sourceBytes = new Map(files);
    const inventory = [group, other] satisfies readonly ProfileSource[];
    const before = structuredClone(inventory);
    const outputs = await generateModelProfileModules(inventory);
    expect([...outputs.keys()].toSorted()).toEqual([
      manifestPath,
      "src/agents/model-profiles/base.generated.ts",
      "src/agents/model-profiles/group.generated.ts",
      "src/agents/model-profiles/other.generated.ts",
      tablePath,
    ]);
    manifest.modelCatalog.providers.fixture.models[0]!.compat.defaultThinkingLevel = "high";
    manifest.modelCatalog.providers.fixture.models[2]!.compat.defaultThinkingLevel = "medium";
    expect(JSON.parse(outputs.get(manifestPath)!)).toEqual(manifest);
    const table = outputs.get(tablePath)!;
    expect([...table.matchAll(/\bmodel: "([^"]+)"/g)].map((match) => match[1])).toEqual([
      "first",
      "current",
      "later",
    ]);
    expect([...table.matchAll(/\bprofileId: "([^"]+)"/g)].map((match) => match[1])).toEqual([
      "fixture/group",
      "fixture/group",
      "fixture/other",
    ]);
    expect(inventory).toEqual(before);
    expect(files).toEqual(sourceBytes);
  },
);

it("keeps the source catalog path alongside its nested CommonJS package entry", async () => {
  const manifest = { ...fixture(), providerCatalogEntry: "./src/provider.catalog.ts" };
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));
  files.set(
    packageUrl,
    JSON.stringify({
      type: "module",
      openclaw: { extensions: ["./index.ts"], build: { runtimeFormat: "cjs" } },
    }),
  );
  const outputs = await generateModelProfileModules([other]);
  expect(outputs.get(manifestPath)).toBe(JSON.stringify(manifest));
  const table = outputs.get(tablePath);
  expect(table).toContain('providerCatalogEntry: "./src/provider.catalog.ts"');
  expect(table).toContain('packagedProviderCatalogEntry: "./dist/src/provider.catalog.cjs"');
});

it("projects the exact manifest-only row without adding a catalog entry", async () => {
  const manifest = { ...fixture(), providerCatalogEntry: undefined };
  files.delete(packageUrl);
  const rows = manifest.modelCatalog.providers.fixture.models;
  rows.push({ ...expectDefined(rows[0], "first model"), id: "first-preview" });
  rows.push({ ...expectDefined(rows[0], "first model"), id: "First" });
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));
  const outputs = await generateModelProfileModules([
    [group[0], group[1], { provider: "fixture", model: "first" }],
  ]);
  const projected = JSON.parse(expectDefined(outputs.get(manifestPath), "manifest"));
  expect(projected).not.toHaveProperty("providerCatalogEntry");
  expect(projected.modelCatalog.providers.fixture.models).toEqual([
    { id: "first", compat: { defaultThinkingLevel: "high", supportsReasoningEffort: true } },
    ...rows.slice(1),
  ]);
  expect(outputs.get(tablePath)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "fixture/group",
    pluginId: "fixture",
    provider: "fixture",
    model: "first",
    defaultThinkingLevel: "high",
  },
] as const;
`,
  );
});

it.each([
  { providerCatalogEntry: null },
  { providerCatalogEntry: "" },
  { providerCatalogEntry: "  " },
  { providerCatalogEntry: " ./catalog.ts " },
  { providerCatalogEntry: true },
  { providerCatalogEntry: undefined, id: "  " },
  { providerCatalogEntry: undefined, id: " fixture " },
  { id: " fixture " },
  { providerCatalogEntry: undefined, providers: "fixture" },
  { providerCatalogEntry: undefined, providers: ["other"] },
])("rejects an invalid catalog owner or declaration %j", async (overrides) => {
  const manifest = { ...fixture(), ...overrides };
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));
  await expect(generateModelProfileModules([group])).rejects.toThrow(
    "Invalid profile-to-manifest default association: " + groupSource,
  );
});

it.each([
  [" fixture ", "first"],
  ["fixture", " first "],
])(
  "rejects a padded provider or model even when the raw row matches %j/%j",
  async (provider, model) => {
    const manifest = fixture();
    const catalog = { models: [{ id: model }] };
    files.set(
      new URL(manifestPath, root).href,
      JSON.stringify({
        ...manifest,
        providers: [provider],
        modelCatalog: { providers: { [provider]: catalog } },
      }),
    );
    await expect(
      generateModelProfileModules([[group[0], group[1], { provider, model }]]),
    ).rejects.toThrow("Invalid profile-to-manifest default association: " + groupSource);
  },
);

it("rejects a manifest model which falls outside the profile ancestry's route", async () => {
  fixture();
  const groupUrl = new URL(groupSource, root).href;
  const parentSource = "extensions/fixture/model-profiles/parent.yml";
  const profile = JSON.parse(expectDefined(files.get(groupUrl), "fixture profile"));
  files.set(
    new URL(parentSource, root).href,
    JSON.stringify({
      ...profile,
      metadata: { namespace: "fixture", name: "parent" },
      appliesTo: {
        providers: ["fixture"],
        runtimes: ["embedded"],
        tasks: ["chat"],
        modelIds: [{ exact: "first" }],
      },
      spec: {},
    }),
  );
  files.set(groupUrl, JSON.stringify({ ...profile, extends: "fixture/parent" }));
  const parent = ["PARENT", parentSource] as const;
  await expect(
    generateModelProfileModules([
      parent,
      [group[0], group[1], { provider: "fixture", model: "first" }],
    ]),
  ).resolves.toBeInstanceOf(Map);
  await expect(generateModelProfileModules([parent, group])).rejects.toMatchObject({
    issues: ["fixture/parent:mismatch:wireModelId"],
  });
});

it("preserves exact manifest bytes when every associated row is already current", async () => {
  fixture();
  const original = files.get(new URL(manifestPath, root).href);
  const outputs = await generateModelProfileModules([
    [group[0], group[1], { provider: "fixture", model: ["current"] }],
    other,
  ]);
  expect(outputs.get(manifestPath)).toBe(original);
});

it.each([undefined, "./catalog.ts"])(
  "rejects default targets that change identity during catalog normalization with entry %s",
  async (providerCatalogEntry) => {
    const row = { models: [{ id: "first" }] };
    for (const [provider, providers, normalized] of [
      ["Fixture", { Fixture: row }, ["first"]],
      ["fixture", { fixture: row, " Fixture ": { models: [{ id: "other" }] } }, ["other"]],
      [
        "fixture",
        { fixture: { models: [{ id: "first" }, { id: " first " }] } },
        ["first", "first"],
      ],
    ] as const) {
      const manifest = {
        ...fixture(),
        providers: [provider],
        providerCatalogEntry,
        modelCatalog: { providers },
      };
      const catalog = normalizeModelCatalog(manifest.modelCatalog, {
        ownedProviders: new Set(manifest.providers),
      });
      expect(catalog?.providers?.fixture?.models.map((model) => model.id)).toEqual(normalized);
      files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));
      await expect(
        generateModelProfileModules([[group[0], group[1], { provider, model: "first" }]]),
      ).rejects.toThrow("Invalid profile-to-manifest default association: " + groupSource);
    }
  },
);

it.each([
  { provider: "fixture", model: [] },
  { provider: "fixture", model: ["first", "unknown"] },
  { provider: "unknown", model: ["first"] },
])("rejects an invalid multi-model association: %j", async (association) => {
  fixture();
  await expect(generateModelProfileModules([[group[0], group[1], association]])).rejects.toThrow(
    "Invalid profile-to-manifest default association: " + groupSource,
  );
});

it.each([
  {
    name: "within one leaf",
    inventory: [[group[0], group[1], { provider: "fixture", model: ["first", "first"] }]],
  },
  {
    name: "across leaves",
    inventory: [group, [other[0], other[1], { provider: "fixture", model: ["first"] }]],
  },
] satisfies readonly { name: string; inventory: readonly ProfileSource[] }[])(
  "rejects repeated model ownership $name",
  async ({ inventory }) => {
    fixture();
    await expect(generateModelProfileModules(inventory)).rejects.toThrow(
      "Duplicate manifest default for first in " + manifestPath,
    );
  },
);

it("rejects a selected model with duplicate manifest rows", async () => {
  const manifest = fixture();
  const rows = manifest.modelCatalog.providers.fixture.models;
  rows.push(rows[0]!);
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));
  await expect(generateModelProfileModules([group])).rejects.toThrow(
    "Invalid profile-to-manifest default association: " + groupSource,
  );
});

it("keeps separate defaults for one model ID on two providers in the same plugin", async () => {
  const manifest = fixture();
  const partner = structuredClone(manifest.modelCatalog.providers.fixture);
  manifest.providers.push("partner");
  Object.assign(manifest.modelCatalog.providers, { partner });
  files.set(new URL(manifestPath, root).href, JSON.stringify(manifest));

  const outputs = await generateModelProfileModules([
    [group[0], groupSource, { provider: "fixture", model: "first" }],
    [other[0], otherSource, { provider: "partner", model: "first" }],
  ]);
  const first = expectDefined(manifest.modelCatalog.providers.fixture.models[0], "fixture row");
  first.compat.defaultThinkingLevel = "high";
  expectDefined(partner.models[0], "partner row").compat.defaultThinkingLevel = "medium";
  expect(JSON.parse(expectDefined(outputs.get(manifestPath), "manifest"))).toStrictEqual(manifest);

  expect(outputs.get(tablePath)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "fixture/group",
    pluginId: "fixture",
    providerCatalogEntry: "./catalog.ts",
    packagedProviderCatalogEntry: "./dist/catalog.js",
    provider: "fixture",
    model: "first",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "fixture/other",
    pluginId: "fixture",
    providerCatalogEntry: "./catalog.ts",
    packagedProviderCatalogEntry: "./dist/catalog.js",
    provider: "partner",
    model: "first",
    defaultThinkingLevel: "medium",
  },
] as const;
`,
  );
});
