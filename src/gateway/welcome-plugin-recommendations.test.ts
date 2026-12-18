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
const plugin = (
  title: string,
  category: string | undefined,
  downloads?: number,
  overrides: Partial<OfficialExternalPluginCatalogEntry> = {},
): OfficialExternalPluginCatalogEntry => ({
  ...installableEntry(`@openclaw/${title.toLowerCase().replaceAll(" ", "-")}`),
  publisher: { id: "openclaw", trust: "official" },
  title,
  ...(category ? { categories: [category] } : {}),
  ...(downloads === undefined ? {} : { downloads }),
  ...overrides,
});
const notion = plugin("Notion", "productivity", 4885);
const linear = plugin("Linear", "productivity", 814);
const granola = plugin("Granola", "productivity", 414);
const feed = [
  granola,
  plugin("Slack", "channels", 90_000),
  plugin("Discord", "channels", 80_000),
  plugin("WhatsApp", "channels", 70_000),
  plugin("Signal", "channels", 60_000),
  plugin("FaceTime", "voice", 50_000),
  plugin("Zoom", "voice", 40_000),
  plugin("Postman", "developer-tools", 30_000),
  plugin("GitHub", "developer-tools", 20_000),
  plugin("Figma", "productivity", 10_000, { publisher: { id: "figma", trust: "verified" } }),
  plugin("Google", "productivity", 9000),
  plugin("Google Drive", "documents-files", 300),
  linear,
  notion,
  plugin("Todoist", "productivity", 200),
  plugin("Dropbox", "documents-files", 200),
  plugin("Calendly", "scheduling", 100),
  plugin("Gmail", "inbox-collaboration", 50),
];
const workApps = [
  "Notion",
  "Linear",
  "Granola",
  "Slack",
  "Discord",
  "WhatsApp",
  "Signal",
  "Postman",
  "Figma",
  "FaceTime",
  "zoom.us",
  "GitHub Desktop",
  "Notion Calendar",
  "Google Chrome",
];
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
function apps(...labels: string[]) {
  return vi.spyOn(installedApps, "scanInstalledApps").mockResolvedValue({
    status: "ok",
    apps: labels.map((label) => ({
      label,
      bundleId: "example.unrelated",
      path: `/Applications/${label}.app`,
      system: false,
    })),
  });
}
const names = async () => (await build()).map((card) => card.name);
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
  { installed: ["Slack", "GitHub Desktop", "Google Chrome"], names: [] },
  { installed: ["Slack", "Granola", "Granola"], names: ["Granola"] },
  { installed: workApps, names: ["Notion", "Linear", "Granola"] },
])(
  "sends the same anonymous feed request for $names and stores no app inventory or artwork",
  async ({ installed, names: shown }) => {
    const requests = catalog(feed);
    apps(...installed);
    const cards = await build();
    expect(requests).toEqual([["GET", feedUrl, [], ""]]);
    expect(cards).toEqual(
      shown.map((name) => ({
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
it("matches app names to plugin titles by whole leading words", async () => {
  catalog(feed);
  for (const [installed, expected] of [
    [["Notion Calendar"], ["Notion"]],
    [["zoom.us", "FaceTime", "Postman", "Figma", "GitHub Desktop"], []],
    [["Google Chrome"], []],
    [["Google Drive"], ["Google Drive"]],
    [
      ["Dropbox", "Todoist", "Calendly", "Gmail"],
      ["Dropbox", "Todoist", "Calendly"],
    ],
    [["Notional", "Line", "Granola Bar Finder"], ["Granola"]],
  ] as const) {
    apps(...installed);
    expect(await names(), installed.join(", ")).toEqual(expected);
  }
});
it("shows the three most downloaded matches, with ties in title order", async () => {
  catalog(feed);
  apps("Calendly", "Dropbox", "Todoist", "Granola", "Gmail");
  expect(await names()).toEqual(["Granola", "Dropbox", "Todoist"]);
});
it("uses the published category array and ranks measured zero ahead of unknown downloads", async () => {
  catalog([
    plugin("Agenda", "scheduling"),
    plugin("Notes", undefined, 0, { categories: ["other", "productivity"] }),
    plugin("Inbox", undefined, 99, { categories: [] }),
  ]);
  apps("Agenda", "Notes", "Inbox");
  expect(await names()).toEqual(["Notes", "Agenda"]);
});

it("offers no cards from a feed without categories", async () => {
  apps(...workApps);
  catalog(feed.map(({ categories: _categories, ...entry }) => entry));
  expect(await names()).toEqual([]);
});
it("excludes unavailable, ambiguous, non-plugin and third-party candidates", async () => {
  apps("Granola", "Notion", "Linear");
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
  apps("Notion");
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
  const scan = apps("Notion");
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
  apps("Notion");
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
