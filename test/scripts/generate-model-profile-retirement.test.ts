import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";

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
const table = "src/plugins/provider-manifest-defaults.generated.ts";
const manifest = "extensions/deepseek/openclaw.plugin.json";
const active = {
  profileId: "openclaw/deepseek-v4-flash",
  pluginId: "deepseek",
  providerCatalogEntry: "./provider-discovery.ts",
  provider: "deepseek",
  model: "deepseek-v4-flash",
  defaultThinkingLevel: "high",
};
const prior = { ...active, model: "former-model" };

function publish(bindings: (typeof active)[], level?: string) {
  const path = new URL(manifest, root);
  const original = JSON.parse(readFileSync(path, "utf8"));
  original.modelCatalog.providers.deepseek.models.push(
    { id: prior.model, compat: { defaultThinkingLevel: level } },
    { id: "independently-authored", compat: { defaultThinkingLevel: "high" } },
  );
  const bytes = JSON.stringify(original);
  files.set(path.href, bytes);
  files.set(
    new URL(table, root).href,
    `export const PROVIDER_MANIFEST_MODEL_DEFAULTS = ${JSON.stringify(bindings)} as const;\n`,
  );
  return bytes;
}

it.each([
  { change: "removed", bindings: [{ ...prior, profileId: "openclaw/removed" }] },
  { change: "retargeted", bindings: [prior] },
  { change: "partially retired", bindings: [active, prior] },
])(
  "rejects a $change binding until its stale manifest scalar is resolved",
  async ({ bindings }) => {
    publish(bindings, "high");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(generateModelProfileModules()).rejects.toThrow(
        /Obsolete profile default in .*deepseek.*openclaw\.plugin\.json for deepseek\/former-model/,
      );
    }
  },
);

it.each([undefined, "low"])(
  "preserves authored defaults after a retired value changes to %s",
  async (level) => {
    const bytes = publish([active, prior], level);
    const outputs = await generateModelProfileModules();
    expect(outputs.get(manifest)).toBe(bytes);
    expect(outputs.get(table)).not.toContain(prior.model);
    expect(outputs.get(table)).toContain(active.model);
  },
);

it("allows another profile to take over the same manifest row", async () => {
  const bytes = publish([{ ...active, profileId: "openclaw/previous" }]);
  const outputs = await generateModelProfileModules();
  expect(outputs.get(manifest)).toBe(bytes);
  expect(outputs.get(table)).toContain(active.profileId);
  expect(outputs.get(table)).not.toContain("openclaw/previous");
});

it("finds the retired owner by plugin ID even when its directory and provider differ", async () => {
  const owner = new URL("extensions/kimi-coding/openclaw.plugin.json", root);
  const plugin = JSON.parse(readFileSync(owner, "utf8"));
  plugin.modelCatalog.providers.alternate = {
    models: [{ id: prior.model, compat: { defaultThinkingLevel: "high" } }],
  };
  files.set(owner.href, JSON.stringify(plugin));
  publish([{ ...prior, pluginId: plugin.id, provider: "alternate" }], "low");
  await expect(generateModelProfileModules()).rejects.toThrow(
    /kimi-coding.*alternate\/former-model/,
  );
});

it("rejects a stale scalar even when another provider in the same plugin still owns the model", async () => {
  const path = new URL(manifest, root);
  const plugin = JSON.parse(publish([active, { ...active, provider: "retired" }]));
  plugin.modelCatalog.providers.retired = {
    models: [{ id: active.model, compat: { defaultThinkingLevel: active.defaultThinkingLevel } }],
  };
  files.set(path.href, JSON.stringify(plugin));
  await expect(generateModelProfileModules()).rejects.toThrow(
    /Obsolete profile default in .*deepseek.*openclaw\.plugin\.json for retired\/deepseek-v4-flash/,
  );
});
