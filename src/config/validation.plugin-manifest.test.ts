import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, expect, it } from "vitest";
import { loadPluginManifestRegistryCore } from "../plugins/manifest-registry.js";
import { mkdirSafeDir, usePluginTempDir } from "../plugins/test-helpers/fs-fixtures.js";
import { validateConfigObjectWithPluginsAsync } from "./validation.js";

const makeTempDir = usePluginTempDir(afterEach, "openclaw-bundle-validation");

async function validateWithInvalidManifest(
  enabled: boolean,
  options: {
    manifest?: string;
    native?: boolean;
    loadPath?: boolean;
    channels?: Record<string, unknown>;
  } = {},
) {
  const root = makeTempDir();
  const env = { HOME: root, OPENCLAW_STATE_DIR: root, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" };
  const installPath = path.join(root, "extensions", "managed-bundle");
  const manifestPath = path.join(
    installPath,
    options.native ? "openclaw.plugin.json" : path.join(".cursor-plugin", "plugin.json"),
  );
  mkdirSafeDir(path.dirname(manifestPath));
  fs.writeFileSync(manifestPath, options.manifest ?? "");
  if (options.native) {
    fs.writeFileSync(
      path.join(installPath, "package.json"),
      JSON.stringify({ name: "vault-tools", openclaw: { extensions: ["./index.js"] } }),
    );
    fs.writeFileSync(path.join(installPath, "index.js"), "export default {};\n");
  }

  const result = await validateConfigObjectWithPluginsAsync(
    {
      plugins: {
        allow: ["notes"],
        entries: { notes: { enabled, config: { vault: "demo" } } },
        ...(options.loadPath ? { load: { paths: [installPath] } } : {}),
      },
      channels: options.channels,
    },
    {
      env,
      loadPluginMetadataSnapshotAsync: async (config) => ({
        manifestRegistry: loadPluginManifestRegistryCore({
          config,
          env,
          installRecords: {
            notes: {
              source: "clawhub",
              clawhubFamily: options.native ? "code-plugin" : "bundle-plugin",
              installPath,
            },
          },
        }),
        installedPluginRecordIds: new Set(["notes"]),
      }),
    },
  );
  return { result, manifestPath };
}

it.each([
  ["empty", true, {}],
  ["empty and disabled", false, {}],
  ["empty and also in plugins.load.paths", true, { loadPath: true }],
  ["not an object", true, { manifest: "[]" }],
  ["empty in a native plugin", true, { native: true }],
  ["empty in a disabled native plugin", false, { native: true }],
] as const)(
  "warns about an installed plugin manifest that is %s and keeps its settings",
  async (_case, enabled, options) => {
    const { result, manifestPath } = await validateWithInvalidManifest(enabled, options);
    if (!result.ok) {
      assert.fail(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
    }
    expect(result.config.plugins).toMatchObject({
      allow: ["notes"],
      entries: { notes: { enabled, config: { vault: "demo" } } },
    });
    const warnings = result.warnings.map(({ message }) => message);
    expect(
      warnings.some(
        (message) => message.includes("plugin notes:") && message.includes(manifestPath),
      ),
      warnings.join("\n"),
    ).toBe(true);
    expect(warnings.join("\n")).not.toMatch(/stale|not found/);
  },
);

it("still rejects an unrelated unknown channel when an installed plugin manifest is empty", async () => {
  const { result } = await validateWithInvalidManifest(true, {
    channels: { "missing-channel": { enabled: true } },
  });
  expect(result).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([
      { path: "channels.missing-channel", message: "unknown channel id: missing-channel" },
    ]),
  });
});

it("keeps the settings of a damaged channel plugin and asks for its repair", async () => {
  const channels = { notes: { enabled: true } };
  const { result } = await validateWithInvalidManifest(true, { native: true, channels });
  assert(result.ok);
  expect(result.config.channels).toMatchObject(channels);
  expect(result.warnings).toContainEqual(
    expect.objectContaining({
      path: "channels.notes",
      message: expect.stringContaining("settings kept; repair the plugin"),
    }),
  );
});

it("does not stop startup for invalid backup resources in a disabled plugin", async () => {
  const { result } = await validateWithInvalidManifest(false, {
    native: true,
    manifest: JSON.stringify({ id: "notes", configSchema: {}, backupResources: {} }),
  });
  expect(result.ok).toBe(true);
});
