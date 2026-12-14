import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index.js";
import { createInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";

const readPersistedInstalledPluginIndexMock = vi.fn();
const installPluginFromNpmSpecMock = vi.fn();

vi.mock("./installed-plugin-index-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./installed-plugin-index-store.js")>()),
  readPersistedInstalledPluginIndex: () => readPersistedInstalledPluginIndexMock(),
}));

vi.mock("./manifest-registry-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./manifest-registry-installed.js")>()),
  loadPluginManifestRegistryForInstalledIndex: () => ({ plugins: [], diagnostics: [] }),
}));

vi.mock("./bundled-sources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bundled-sources.js")>()),
  resolveBundledPluginSources: () => new Map(),
}));

vi.mock("./capability-consent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./capability-consent.js")>()),
  prepareManagedPluginArtifactConsentHandler: async () => ({
    onPluginArtifactAccept: async () => {},
    onBeforePluginArtifactCommit: async () => {},
    applyAcceptedSurface: <T extends PluginInstallRecord>(_pluginId: string, record: T): T =>
      record,
  }),
}));

vi.mock("./install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./install.js")>()),
  installPluginFromNpmSpec: (...args: unknown[]) => installPluginFromNpmSpecMock(...args),
}));

vi.mock("../state/claw-package-lifecycle-lease.js", () => ({
  withClawPackageLifecycleLease: async (_artifact: unknown, operation: () => Promise<unknown>) =>
    await operation(),
}));

const { listPersistedBundledPluginLocationBridges } = await import("./location-bridges.js");
const { syncPluginsForUpdateChannel } = await import("./update.js");

function bundledProviderRecord(pluginId: string): InstalledPluginIndexRecord {
  return {
    ...expectDefined(createInstalledPluginIndex().plugins[0], "fixture record"),
    pluginId,
    manifestPath: `/old/dist/extensions/${pluginId}/openclaw.plugin.json`,
    rootDir: `/old/dist/extensions/${pluginId}`,
    origin: "bundled",
    enabled: true,
    enabledByDefault: true,
    packageInstall: {
      npm: {
        spec: `@example/${pluginId}`,
        packageName: `@example/${pluginId}`,
        selectorKind: "none",
        exactVersion: false,
        pinState: "floating-without-integrity",
      },
      warnings: [],
    },
  };
}

describe("update relocation of formerly bundled plugins", () => {
  beforeEach(() => {
    installPluginFromNpmSpecMock.mockReset();
    installPluginFromNpmSpecMock.mockImplementation(async ({ spec }: { spec: string }) => {
      const pluginId = spec.replace("@example/", "");
      return {
        ok: true,
        pluginId,
        targetDir: `/tmp/openclaw-plugins/${pluginId}`,
        version: "2.0.0",
        extensions: ["index.js"],
      };
    });
  });

  it("installs configured plugins but not ones that were only enabled by default", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      createInstalledPluginIndex({
        plugins: [bundledProviderRecord("unused-provider"), bundledProviderRecord("used-provider")],
      }),
    );
    const bridges = await listPersistedBundledPluginLocationBridges({});

    const result = await syncPluginsForUpdateChannel({
      channel: "stable",
      config: { plugins: { entries: { "used-provider": { enabled: true } } } },
      externalizedBundledPluginBridges: bridges,
    });

    expect(installPluginFromNpmSpecMock.mock.calls.map(([options]) => options.spec)).toEqual([
      "@example/used-provider",
    ]);
    expect(result.summary.switchedToNpm).toEqual(["used-provider"]);
    expect(Object.keys(result.config.plugins?.installs ?? {})).toEqual(["used-provider"]);
  });
});
