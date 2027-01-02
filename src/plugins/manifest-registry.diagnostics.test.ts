import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginCandidate } from "./discovery.js";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import { loadPluginManifest } from "./manifest.js";
import { pluginCacheExistsSync } from "./plugin-cache-files.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { mkdirSafeDir } from "./test-helpers/fs-fixtures.js";

vi.unmock("../version.js");

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function candidate(
  origin: PluginCandidate["origin"],
  manifest: Record<string, unknown>,
  id = "external-chat",
): PluginCandidate {
  const rootDir = tempDirs.make("openclaw-manifest-diagnostics-");
  mkdirSafeDir(rootDir);
  fs.writeFileSync(
    path.join(rootDir, "openclaw.plugin.json"),
    JSON.stringify({ id, configSchema: { type: "object" }, ...manifest }),
    "utf-8",
  );
  return { idHint: id, rootDir, origin, source: path.join(rootDir, "index.ts") };
}

function expectNoRegistryDiagnosticContains(
  registry: ReturnType<typeof loadPluginManifestRegistryCore>,
  fragment: string,
) {
  expect(registry.diagnostics.map((diag) => diag.message).join("\n")).not.toContain(fragment);
}

describe("loadPluginManifestRegistry compatibility diagnostics", () => {
  it("reports only selected plugin compatibility diagnostics", () => {
    const manifest = { channels: ["external-chat"] };
    const global = candidate("global", { ...manifest, uiCapabilities: "page" });
    const config = candidate("config", {
      ...manifest,
      uiCapabilities: [],
      channelConfigs: { "external-chat": { schema: { type: "object" } } },
    });

    const registry = loadPluginManifestRegistryCore({
      candidates: [global, config],
      diagnostics: [global.rootDir, config.rootDir, global.rootDir].map((source) => ({
        level: "warn" as const,
        pluginId: "external-chat",
        source,
        message: "extension entry unreadable (I/O error): ./index.js",
      })),
    });

    expect(registry.plugins.map((plugin) => plugin.rootDir)).toEqual([config.rootDir]);
    expectNoRegistryDiagnosticContains(registry, "invalid plugin manifest uiCapabilities");
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({ level: "info", code: "explicit-config-plugin-selection" }),
    );
    const sources = (fragment: string) =>
      registry.diagnostics
        .filter((diagnostic) => diagnostic.message.includes(fragment))
        .map((diagnostic) => diagnostic.source);
    expect(sources("extension entry unreadable")).toEqual([global.rootDir, config.rootDir]);
    expect(sources("without channelConfigs metadata")).toEqual([]);
  });

  it("suppresses missing channel config diagnostics for inactive external channel plugins", () => {
    const inactive = candidate("global", { channels: ["external-chat"] });

    for (const plugins of [
      { entries: { "external-chat": { enabled: false } } },
      { allow: ["other-plugin"] },
    ]) {
      const registry = loadPluginManifestRegistryCore({
        config: { plugins },
        candidates: [inactive],
      });
      expectNoRegistryDiagnosticContains(registry, "without channelConfigs metadata");
    }
  });
});

it.each(["missing", "cached-missing", "malformed"] as const)(
  "keeps deterministic %s manifests distinct from inspection failures",
  (kind) => {
    const root = tempDirs.make("openclaw-manifest-absence-");
    const manifestPath = path.join(root, "openclaw.plugin.json");
    if (kind === "malformed") {
      fs.writeFileSync(manifestPath, "{");
    }
    withPluginCache(createPluginCache(), () => {
      if (kind === "cached-missing") {
        expect(pluginCacheExistsSync(manifestPath)).toBe(false);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = loadPluginManifest(root);
        expect(result.ok).toBe(false);
        expect(result).not.toHaveProperty("diagnosticCode", "plugin-manifest-inspection-failed");
      }
    });
  },
);

it.skipIf(process.platform === "win32").each(["hardlink", "loop"] as const)(
  "retains typed %s manifest inspection failures through registry projection",
  (kind) => {
    const plugin = candidate("config", {});
    const manifestPath = path.join(plugin.rootDir, "openclaw.plugin.json");
    if (kind === "hardlink") {
      fs.linkSync(manifestPath, path.join(plugin.rootDir, "other.json"));
    } else {
      fs.unlinkSync(manifestPath);
      fs.symlinkSync("openclaw.plugin.json", manifestPath);
    }
    withPluginCache(createPluginCache(), () => {
      expect(loadPluginManifest(plugin.rootDir)).toMatchObject({
        ok: false,
        diagnosticCode: "plugin-manifest-inspection-failed",
      });
      expect(loadPluginManifestRegistryCore({ candidates: [plugin] }).diagnostics).toContainEqual(
        expect.objectContaining({ code: "plugin-manifest-inspection-failed" }),
      );
    });
  },
);

const authChoice = (provider: string, method = "api-key") => ({
  provider,
  method,
  choiceId: `${provider}-${method}`,
});

it.each([
  {
    name: "drops non-HTTPS provider auth presentation URLs",
    choices: [
      "http://example.com/icon.svg",
      "javascript:alert(1)",
      `https://example.com/${"a".repeat(2048)}`,
    ].map((url, index) =>
      Object.assign(authChoice(`unsafe-${index}`), { icon: url, website: url, docsUrl: url }),
    ),
    expected: [authChoice("unsafe-0"), authChoice("unsafe-1"), authChoice("unsafe-2")],
  },
  ...[["not-a-platform"], "darwin"].map((platforms) => ({
    name: `preserves unavailable platform restriction ${JSON.stringify(platforms)}`,
    choices: [{ ...authChoice("native", "local"), platforms }],
    expected: [{ ...authChoice("native", "local"), platforms: [] }],
  })),
])("$name", ({ choices, expected }) => {
  const registry = loadPluginManifestRegistryCore({
    candidates: [candidate("bundled", { providerAuthChoices: choices }, "auth")],
  });
  expect(registry.plugins[0]?.providerAuthChoices).toEqual(expected);
});

describe("standalone plugin file startup intent", () => {
  const enabled = { entries: { "tool-policy": { enabled: true } } };

  it.each([
    { name: "enabled, manifest declares no activation", plugins: enabled, reported: true },
    {
      name: "allowlisted, manifest declares no activation",
      plugins: { allow: ["tool-policy"] },
      reported: true,
    },
    {
      name: "allowlisted only by a legacy ID, which does not enable the plugin",
      plugins: { allow: ["old-tool-policy"] },
      legacyPluginIds: ["old-tool-policy"],
      reported: false,
    },
    {
      name: "denied by a built-in alias, which the loader maps to the plugin",
      id: "minimax",
      plugins: { allow: ["minimax"], deny: ["minimax-portal"] },
      reported: false,
    },
    {
      name: "enabled, activation declares only another trigger",
      plugins: enabled,
      activation: { onCommands: ["policy-check"] },
      reported: true,
    },
    {
      name: "enabled, onStartup false",
      plugins: enabled,
      activation: { onStartup: false },
      reported: false,
    },
    {
      name: "entry disabled",
      plugins: { entries: { "tool-policy": { enabled: false } } },
      reported: false,
    },
    { name: "listed in load.paths only", plugins: {}, reported: false },
    {
      name: "enabled, its channel is switched off",
      plugins: enabled,
      channels: ["policy-chat"],
      reported: false,
    },
    {
      name: "enabled, its enabled channel already starts it",
      plugins: enabled,
      channels: ["other-chat"],
      reported: false,
    },
    {
      name: "enabled, manifest declares hooks",
      plugins: enabled,
      activation: { onCapabilities: ["hook"] },
      reported: false,
    },
    {
      name: "enabled, its entry sets a hook policy",
      plugins: {
        entries: { "tool-policy": { enabled: true, hooks: { allowConversationAccess: true } } },
      },
      reported: false,
    },
    ...[
      { tools: ["policy_check"] },
      { trustedToolPolicies: ["policy"] },
      { agentToolResultMiddleware: ["openclaw"] },
    ].map((contracts) => ({
      name: `enabled, manifest declares ${Object.keys(contracts)[0]}`,
      plugins: enabled,
      contracts,
      reported: false,
    })),
    {
      name: "enabled, load.paths lists its directory",
      plugins: enabled,
      directory: true,
      reported: false,
    },
    {
      name: "selected memory slot, manifest declares the memory kind",
      plugins: { ...enabled, slots: { memory: "tool-policy" } },
      kind: "memory",
      reported: false,
    },
    {
      name: "memory kind while the memory slot is off",
      plugins: { ...enabled, slots: { memory: "none" } },
      kind: "memory",
      reported: false,
    },
    {
      name: "memory and another kind while the memory slot is off",
      plugins: { ...enabled, slots: { memory: "none" } },
      kind: ["memory", "context-engine"],
      reported: true,
    },
    {
      name: "selected memory slot, manifest declares no kind",
      plugins: { ...enabled, slots: { memory: "tool-policy" } },
      reported: true,
    },
    {
      name: "owner of the selected context engine slot",
      plugins: { ...enabled, slots: { contextEngine: "policy-engine" } },
      kind: "context-engine",
      contextEngineIds: ["policy-engine"],
      reported: false,
    },
  ])("$name: reported $reported", ({ plugins, reported, directory, name: _name, ...manifest }) => {
    const id = manifest.id ?? "tool-policy";
    const file = candidate("config", manifest, id);
    fs.writeFileSync(file.source, "export default { register() {} };", "utf-8");

    const registry = loadPluginManifestRegistryCore({
      config: {
        channels: { "policy-chat": { enabled: false } },
        plugins: { ...plugins, load: { paths: [directory ? file.rootDir : file.source] } },
      },
      candidates: [file],
    });

    expect(registry.diagnostics.filter(({ code }) => code === "implicit-startup-lost")).toEqual(
      reported
        ? [
            expect.objectContaining({
              level: "warn",
              pluginId: id,
              message: expect.stringContaining(
                `Plugin file "${id}" has a manifest without activation.onStartup`,
              ),
              fixHint: expect.stringContaining("activation.onStartup to true to request startup"),
            }),
          ]
        : [],
    );
  });
});
