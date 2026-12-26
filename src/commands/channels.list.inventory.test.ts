import { expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCatalogEntry } from "../flows/channel-setup.test-helpers.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { channelsListCommand } from "./channels/list.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  config: {} as OpenClawConfig,
  resolvePluginMetadataSnapshot: vi.fn(),
  callGateway: vi.fn(),
}));

// mock-isolation: Supply the validated config without reading the operator's config or secrets.
vi.mock("./channels/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channels/shared.js")>()),
  requireValidChannelConfig: async () => mocks.config,
}));
vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  resolvePluginMetadataSnapshot: mocks.resolvePluginMetadataSnapshot,
  loadPluginMetadataSnapshotForRegistry: mocks.resolvePluginMetadataSnapshot,
}));
vi.mock("../plugins/control-plane-workspace.js", () => ({
  resolvePluginControlPlaneWorkspace: () => ({ workspaceScope: "shared" }),
}));
// mock-isolation: Read inventory from the supplied manifests, not loaded channel runtimes.
vi.mock("../channels/plugins/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/registry.js")>()),
  listChannelPlugins: () => [],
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
  mocks.config = {
    plugins: { entries: { "installed-chat-plugin": { enabled: false } } },
  };
  mocks.callGateway.mockReset();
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

it.each([
  [{ accounts: { work: { enabled: true }, spare: { enabled: true } } }, ["spare", "work"], false],
  [{ botToken: "saved-root-token", accounts: { work: {} } }, ["work"], true],
  [{ dmPolicy: "disabled" }, [], true],
] as const)(
  "lists disabled saved settings without inferred accounts (%#)",
  async (settings, accountIds, channelRow) => {
    mocks.config = { channels: { "installed-chat": { enabled: false, ...settings } } };
    mocks.resolvePluginMetadataSnapshot.mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "installed-chat-plugin", name: "installed-chat", channels: ["installed-chat"] },
        ],
      }),
    );
    mocks.callGateway.mockResolvedValue({
      channelAccounts: {
        "installed-chat": [
          { accountId: "work", name: "stale-name", enabled: true },
          { accountId: "unsaved", enabled: true },
        ],
      },
    });

    for (const all of [false, true]) {
      for (const json of [false, true]) {
        const runtime = createTestRuntime();
        await channelsListCommand({ all, json }, runtime);
        const output = stripAnsi(String(runtime.log.mock.calls[0]?.[0]));
        if (json) {
          expect(JSON.parse(output).chat["installed-chat"]).toEqual({
            accounts: accountIds,
            label: "installed-chat",
            installed: true,
            origin: "configured",
            enabled: false,
          });
        } else {
          expect(output.split("\n").filter((line) => line.startsWith("- installed-chat"))).toEqual([
            ...(channelRow ? ["- installed-chat: installed, disabled"] : []),
            ...accountIds.map((id) => `- installed-chat ${id}: installed, configured, disabled`),
          ]);
        }
      }
    }
  },
);
