import { expect, it, vi } from "vitest";
import { makeCatalogEntry } from "../flows/channel-setup.test-helpers.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { channelsListCommand } from "./channels/list.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  resolvePluginMetadataSnapshot: vi.fn(),
  callGateway: vi.fn(),
}));

// mock-isolation: Supply the validated config without reading the operator's config or secrets.
vi.mock("./channels/shared.js", () => ({
  requireValidChannelConfig: async () => ({
    plugins: { entries: { "installed-chat-plugin": { enabled: false } } },
  }),
}));
vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  resolvePluginMetadataSnapshot: mocks.resolvePluginMetadataSnapshot,
  loadPluginMetadataSnapshotForRegistry: mocks.resolvePluginMetadataSnapshot,
}));
vi.mock("../plugins/control-plane-workspace.js", () => ({
  resolvePluginControlPlaneWorkspace: () => ({ workspaceScope: "shared" }),
}));
// mock-isolation: Inventory assertions must not discover or load installed channel plugins.
vi.mock("../channels/plugins/read-only.js", () => ({
  listReadOnlyChannelPluginsForConfigAsync: async () => [],
}));
vi.mock("../plugins/official-external-plugin-repair-hints.js", () => ({
  resolveMissingOfficialExternalChannelPluginRepairHints: () => [],
}));
vi.mock("../gateway/call.js", () => ({ callGateway: mocks.callGateway }));
// mock-isolation: Keep the operator's installed catalog out of the two synthetic inventory rows.
vi.mock("./channel-setup/trusted-catalog.js", () => ({
  listTrustedChannelPluginCatalogEntries: () =>
    ["installed-chat", "missing-chat"].map((id) =>
      makeCatalogEntry(id, id, { pluginId: `${id}-plugin` }),
    ),
}));

it("keeps disabled installed channels distinct from missing ones in JSON", async () => {
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "installed-chat-plugin", channels: ["installed-chat"] }],
  });
  for (const plugin of metadata.index.plugins) {
    plugin.enabled = false;
  }
  mocks.resolvePluginMetadataSnapshot.mockReset().mockReturnValue(metadata);
  const runtime = createTestRuntime();

  await channelsListCommand({ all: true, json: true }, runtime);

  const output = runtime.log.mock.calls[0]?.[0];
  expect(typeof output).toBe("string");
  expect(JSON.parse(String(output))).toEqual({
    chat: {
      "installed-chat": inventoryEntry("installed-chat", true, "available"),
      "missing-chat": inventoryEntry("missing-chat", false, "installable"),
    },
  });
  expect(mocks.callGateway).not.toHaveBeenCalled();
  expect(runtime.error).not.toHaveBeenCalled();
  expect(runtime.exit).not.toHaveBeenCalled();
});

function inventoryEntry(label: string, installed: boolean, origin: string) {
  return { accounts: [], label, installed, origin };
}
