import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as installedApps from "../infra/installed-apps.js";
import { recordInstalledPluginIndexInstallOwner } from "../plugins/installed-plugin-index-install-owner.js";
import * as management from "../plugins/management-service.js";
import * as snapshots from "../plugins/official-external-plugin-catalog-snapshot-store.js";
import {
  createInMemoryHostedCatalogSnapshotStore,
  installableEntry,
} from "../plugins/official-external-plugin-catalog.test-support.js";
import type { OfficialExternalPluginCatalogEntry } from "../plugins/official-external-plugin-catalog.types.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { buildWelcomePluginRecommendations } from "./welcome-plugin-recommendations.js";

const client: GatewayClient = {
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    client: { id: "openclaw-macos", mode: "ui", version: "test", platform: "macOS" },
  },
  internal: { isLocalClient: true, authenticatedOperator: true },
};
const build = (overrides: Partial<Parameters<typeof buildWelcomePluginRecommendations>[0]> = {}) =>
  buildWelcomePluginRecommendations({ client, config: {}, localMacCards: true, ...overrides });
const official = (id: string): OfficialExternalPluginCatalogEntry => ({
  ...installableEntry(id),
  publisher: { id: "openclaw", trust: "official" },
  title: "Not a match key",
});
const notion = official("@openclaw/notion");
const granola = official("@openclaw/granola");
const linear = official("@openclaw/linear");
const feed = [linear, official("@openclaw/slack"), notion, granola];
const feedUrl = "https://clawhub.ai/v1/feeds/plugins";
function catalog(entries: readonly OfficialExternalPluginCatalogEntry[]) {
  const requests: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      requests.push([
        request.method,
        request.url,
        [...request.headers.entries()],
        await request.text(),
      ]);
      return Response.json({
        schemaVersion: 1,
        id: "clawhub-official",
        generatedAt: "2026-12-08T00:00:00Z",
        sequence: 1,
        entries,
      });
    }),
  );
  return requests;
}
function apps(...bundleIds: string[]) {
  return vi.spyOn(installedApps, "scanInstalledApps").mockResolvedValue({
    status: "ok",
    apps: bundleIds.map((bundleId) => ({
      bundleId,
      label: "Notion",
      path: "/synthetic/private-name.app",
      system: false,
    })),
  });
}
beforeEach(() => {
  mockProcessPlatform("darwin");
  vi.spyOn(
    snapshots,
    "createSqliteHostedOfficialExternalPluginCatalogSnapshotStore",
  ).mockReturnValue(createInMemoryHostedCatalogSnapshotStore());
  vi.spyOn(management, "resolveManagedPluginMetadata").mockReturnValue(
    createPluginMetadataSnapshotFixture(),
  );
  apps();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
it.each([
  { bundles: ["com.tinyspeck.slackmacgap", "Notion", "Com.Linear"], names: [] },
  {
    bundles: ["com.tinyspeck.slackmacgap", "com.granola.app", "com.granola.app"],
    names: ["Granola"],
  },
  {
    bundles: ["com.linear", "notion.id", "com.granola.app", "notion.id"],
    names: ["Granola", "Notion", "Linear"],
  },
])(
  "sends the same anonymous feed request for $names and stores no app inventory or artwork",
  async ({ bundles, names }) => {
    const requests = catalog(feed);
    apps(...bundles);
    const cards = await build();
    expect(requests).toEqual([["GET", feedUrl, [], ""]]);
    expect(cards).toEqual(
      names.map((name) => ({
        type: "clawhub",
        kind: "plugin",
        name,
        id: "ch_" + Buffer.from("@openclaw/" + name.toLowerCase()).toString("base64url"),
        official: true,
        installed: false,
        loadOn: "interaction",
      })),
    );
  },
);
it("excludes unavailable, ambiguous, non-plugin, channel and third-party candidates", async () => {
  apps("com.granola.app", "notion.id", "com.linear");
  for (const entries of [
    [
      granola,
      granola,
      { ...notion, state: "withdrawn" },
      { ...linear, publisher: { id: "other", trust: "official" } },
    ],
    [
      { ...granola, kind: "channel" },
      { ...notion, type: "skill" },
      {
        ...linear,
        install: { candidates: [{ sourceRef: "public-clawhub", package: "@other/linear" }] },
      },
    ],
    [
      granola,
      { ...granola, id: "@other/conflict" },
      { ...notion, publisher: { id: "openclaw", trust: "community" } },
      { ...linear, install: { candidates: [] } },
    ],
  ]) {
    catalog(entries);
    expect(await build()).toEqual([]);
  }
});
it("joins the installed package to its local runtime ID without listing enrichment", async () => {
  apps("notion.id");
  const requests = catalog(feed);
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "local-runtime-id", origin: "global" }],
  });
  const [row] = metadata.index.plugins;
  metadata.index = {
    ...metadata.index,
    plugins: [
      recordInstalledPluginIndexInstallOwner({ ...row!, packageName: "@openclaw/notion" }, "owner"),
    ],
    installRecords: {
      owner: {
        source: "clawhub",
        clawhubChannel: "official",
        clawhubUrl: "https://clawhub.ai",
        clawhubPackage: "@openclaw/notion",
      },
    },
  };
  vi.mocked(management.resolveManagedPluginMetadata).mockReturnValue(metadata);
  expect(await build()).toMatchObject([
    { name: "Notion", installed: true, pluginId: "local-runtime-id" },
  ]);
  metadata.index = { ...metadata.index, installRecords: {} };
  expect(await build()).toEqual([]);
  expect(requests).toEqual([
    ["GET", feedUrl, [], ""],
    ["GET", feedUrl, [], ""],
  ]);
});
it("refuses unsupported surfaces, remote setup, network ingress and alternate registries before inventory", async () => {
  const scan = apps("notion.id");
  const requests = catalog(feed);
  for (const options of [
    { localMacCards: undefined },
    { localMacCards: false },
    { client: null },
    { client: { ...client, internal: { authenticatedOperator: true as const } } },
    { client: { ...client, internal: { isLocalClient: true as const } } },
    {
      client: {
        ...client,
        connect: {
          ...client.connect,
          client: { ...client.connect.client, id: "openclaw-control-ui" as const },
        },
      },
    },
  ]) {
    expect(await build(options)).toEqual([]);
  }
  mockProcessPlatform("linux");
  expect(await build()).toEqual([]);
  mockProcessPlatform("darwin");
  vi.stubEnv("OPENCLAW_CLAWHUB_URL", "https://other.example");
  expect(await build()).toEqual([]);
  expect(scan).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});
it("falls back before a stalled feed finishes, without publishing any later cards", async () => {
  apps("notion.id");
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => response.promise);
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers();
  const cards = build();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(2500);
  expect(await cards).toEqual([]);
  response.resolve(Response.json({}));
  expect(management.resolveManagedPluginMetadata).not.toHaveBeenCalled();
});
