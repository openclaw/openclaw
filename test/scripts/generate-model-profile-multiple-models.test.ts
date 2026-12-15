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

it("preserves exact manifest bytes when every associated row is already current", async () => {
  fixture();
  const original = files.get(new URL(manifestPath, root).href);
  const outputs = await generateModelProfileModules([
    [group[0], group[1], { provider: "fixture", model: ["current"] }],
    other,
  ]);
  expect(outputs.get(manifestPath)).toBe(original);
});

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
    provider: "fixture",
    model: "first",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "fixture/other",
    pluginId: "fixture",
    providerCatalogEntry: "./catalog.ts",
    provider: "partner",
    model: "first",
    defaultThinkingLevel: "medium",
  },
] as const;
`,
  );
});
