import { beforeEach, expect, it, vi } from "vitest";
import type { InstalledPluginIndex } from "../plugins/installed-plugin-index.js";

const readPersistedInstalledPluginIndexMock = vi.fn();
const loadPluginManifestRegistryForInstalledIndexMock = vi.fn();

vi.mock("../plugins/installed-plugin-index-store.js", () => ({
  readPersistedInstalledPluginIndex: (...args: unknown[]) =>
    readPersistedInstalledPluginIndexMock(...args),
}));

vi.mock("../plugins/manifest-registry-installed.js", () => ({
  loadPluginManifestRegistryForInstalledIndex: (...args: unknown[]) =>
    loadPluginManifestRegistryForInstalledIndexMock(...args),
}));

const { listPersistedBundledPluginLocationBridges, listPersistedBundledPluginRecoveryLocations } =
  await import("../plugins/location-bridges.js");

type BridgeRecord = Pick<
  InstalledPluginIndex["plugins"][number],
  "pluginId" | "rootDir" | "origin" | "enabled" | "packageInstall" | "format"
>;

function makeIndex(pluginId: string, overrides: Partial<BridgeRecord> = {}) {
  const record: BridgeRecord = {
    pluginId,
    rootDir: `/app/dist/extensions/${pluginId}`,
    origin: "bundled",
    enabled: true,
    ...overrides,
  };
  return { plugins: [record] };
}

beforeEach(() => {
  readPersistedInstalledPluginIndexMock.mockReset();
  loadPluginManifestRegistryForInstalledIndexMock.mockReset();
});

it("skips manifest resolution when the index contains no enabled bundled install source", async () => {
  readPersistedInstalledPluginIndexMock.mockResolvedValue({
    plugins: [
      ...makeIndex("internal-only").plugins,
      ...makeIndex("qqbot", { enabled: false }).plugins,
      ...makeIndex("qqbot", { origin: "global" }).plugins,
    ],
  });

  loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue({ plugins: [] });

  await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([]);
  expect(loadPluginManifestRegistryForInstalledIndexMock).not.toHaveBeenCalled();
});

it.each([
  { channels: ["z-chat", "a-chat"], expected: ["z-chat", "a-chat"] },
  { channels: [], expected: ["qqbot"] },
])(
  "preserves live channel order and the renamed official fallback ($channels)",
  async ({ channels, expected }) => {
    const index = {
      plugins: [
        ...makeIndex("internal-only").plugins,
        ...makeIndex("qqbot", { packageInstall: { warnings: [] } }).plugins,
        ...makeIndex("qqbot", { origin: "config", enabled: false }).plugins,
        ...makeIndex("QQBOT", { origin: "global", enabled: false }).plugins,
        ...makeIndex("previous-bundle-name", { origin: "global", format: "bundle" }).plugins,
      ],
    };
    readPersistedInstalledPluginIndexMock.mockResolvedValue(index);
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue({
      plugins: [{ id: "qqbot", channels }],
    });

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "qqbot",
        pluginId: "openclaw-qqbot",
        npmSpec: "@tencent-connect/openclaw-qqbot@2.0.3",
        expectedIntegrity:
          "sha512-yngu/2cPeZjJfIfHWCXWB2/6KlDHrb9vpOUjKLdQxePLSp6wCn3CFOALcBIVq/9o6jlYz9WTU9idW6nfX1xpFA==",
        channelIds: expected,
      },
    ]);
    expect(loadPluginManifestRegistryForInstalledIndexMock).toHaveBeenCalledWith({
      index,
      workspaceDir: undefined,
      includeDisabled: true,
      pluginIds: ["qqbot", "QQBOT", "previous-bundle-name"],
    });
  },
);

it("includes exact packaged and legacy paths for disabled bundled records", async () => {
  readPersistedInstalledPluginIndexMock.mockResolvedValue(
    makeIndex("diagnostics-otel", { enabled: false }),
  );

  await expect(listPersistedBundledPluginRecoveryLocations({})).resolves.toEqual([
    {
      pluginId: "diagnostics-otel",
      loadPaths: ["/app/dist/extensions/diagnostics-otel", "/app/extensions/diagnostics-otel"],
    },
  ]);
});

it("does not use a relative persisted bundled root as ownership proof", async () => {
  readPersistedInstalledPluginIndexMock.mockResolvedValue(
    makeIndex("diagnostics-otel", {
      rootDir: "extensions/diagnostics-otel",
    }),
  );
  await expect(listPersistedBundledPluginRecoveryLocations({})).resolves.toStrictEqual([]);
});
