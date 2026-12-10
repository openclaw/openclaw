/** Tests dynamic channel env-var discovery from plugin/channel metadata. */
import { beforeEach, describe, expect, it, vi } from "vitest";

type MockSnapshot = {
  plugins: Array<{
    id: string;
    origin: string;
    packageChannel: {
      id: string;
      configuredState: { env: { anyOf?: string[]; allOf?: string[] } };
    };
  }>;
  manifestRegistry: { plugins: unknown[]; diagnostics: unknown[] };
};

const pluginRegistryMocks = vi.hoisted(() => ({
  loadPluginMetadataSnapshot: vi.fn<(_params?: unknown) => MockSnapshot>(),
  resolvePluginMetadataSnapshot: vi.fn<(params: unknown) => MockSnapshot>(),
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", () => ({
  loadPluginMetadataSnapshot: pluginRegistryMocks.loadPluginMetadataSnapshot,
  resolvePluginMetadataSnapshot: pluginRegistryMocks.resolvePluginMetadataSnapshot,
}));

describe("channel env vars dynamic package metadata", () => {
  beforeEach(() => {
    vi.resetModules();
    pluginRegistryMocks.loadPluginMetadataSnapshot.mockReset();
    pluginRegistryMocks.resolvePluginMetadataSnapshot.mockReset();
  });

  it.each(["__proto__", "constructor", "toString", "prototype"])(
    "preserves declared env vars for channel %s",
    async (id) => {
      const allOf = ["ACME_CHANNEL_REQUIRED_VAR"];
      const anyOf = ["ACME_CHANNEL_ALTERNATE_VAR"];
      pluginRegistryMocks.resolvePluginMetadataSnapshot.mockReturnValue({
        plugins: [
          {
            id: "acme-channel-plugin",
            origin: "global",
            packageChannel: { id, configuredState: { env: { allOf, anyOf } } },
          },
        ],
        manifestRegistry: { plugins: [], diagnostics: [] },
      });
      const mod = await import("./channel-env-vars.js");

      expect(mod.getChannelEnvVars(id)).toEqual([...allOf, ...anyOf]);
      expect(mod.listKnownChannelEnvVarNames()).toEqual([...allOf, ...anyOf]);
    },
  );

  it("reuses published channel metadata without rescanning manifests", async () => {
    pluginRegistryMocks.resolvePluginMetadataSnapshot.mockReturnValue({
      plugins: [
        {
          id: "external-mattermost",
          origin: "global",
          packageChannel: {
            id: "mattermost",
            configuredState: { env: { anyOf: ["MATTERMOST_BOT_TOKEN"] } },
          },
        },
      ],
      manifestRegistry: { plugins: [], diagnostics: [] },
    });
    const mod = await import("./channel-env-vars.js");

    expect(mod.getChannelEnvVars("mattermost")).toEqual(["MATTERMOST_BOT_TOKEN"]);
    expect(mod.listKnownChannelEnvVarNames()).toEqual(["MATTERMOST_BOT_TOKEN"]);
    expect(pluginRegistryMocks.loadPluginMetadataSnapshot).not.toHaveBeenCalled();
    expect(pluginRegistryMocks.resolvePluginMetadataSnapshot).toHaveBeenCalledTimes(2);
    expect(pluginRegistryMocks.resolvePluginMetadataSnapshot).toHaveBeenCalledWith({
      config: undefined,
      env: process.env,
    });
  });
});
