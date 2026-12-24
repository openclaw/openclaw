import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as clawhubClient from "../infra/clawhub-client.js";
import * as bundleMcp from "./bundle-mcp.js";
import { joinLocalPluginDetail } from "./catalog-discovery.js";
import { parseClawHubReleasePresentation } from "./clawhub-release-presentation.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "./installed-plugin-index-record-reader.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import {
  emptyMetadataSnapshot,
  hostedFeedDiffsEntry,
  metadataSnapshot,
} from "./management-service.test-helpers.js";
import { bindPluginMetadataSnapshotCache, createPluginCache } from "./plugin-cache.js";
import { makeEmptyPluginMetadataOwners } from "./plugin-metadata-empty.test-support.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { createInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";

const mocks = vi.hoisted(() => ({
  metadata: vi.fn(),
  officialCatalog: vi.fn(),
  mcpAuth: vi.fn(),
  remoteDetail: vi.fn(),
}));

vi.mock("../infra/clawhub-plugin-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/clawhub-plugin-catalog.js")>()),
  fetchClawHubPluginDetail: (...args: unknown[]) => mocks.remoteDetail(...args),
}));

vi.mock("../agents/mcp-oauth.js", () => ({
  readMcpOAuthCredentialsStatuses: (...args: unknown[]) => mocks.mcpAuth(...args),
}));

vi.mock("./plugin-metadata-snapshot.js", () => ({
  loadPluginMetadataSnapshot: (...args: unknown[]) => mocks.metadata(...args),
  resolvePluginMetadataSnapshot: (...args: unknown[]) => mocks.metadata(...args),
}));

vi.mock("./official-external-plugin-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./official-external-plugin-catalog.js")>()),
  loadConfiguredHostedOfficialExternalPluginCatalogEntries: (...args: unknown[]) =>
    mocks.officialCatalog(...args),
}));

const { clearManagedPluginCatalogCache } = await import("./management-catalog.js");
const { inspectManagedPlugin, listManagedPlugins } = await import("./management-service.js");

describe("managed plugin inspection", () => {
  const dirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => {
    vi.restoreAllMocks();
    resetConfigRuntimeState();
  });

  beforeEach(() => {
    clearPluginMetadataLifecycleCaches();
    clearManagedPluginCatalogCache();
    mocks.metadata.mockReset();
    mocks.officialCatalog.mockReset();
    mocks.officialCatalog.mockResolvedValue({ source: "hosted", entries: [] });
    mocks.mcpAuth.mockReset();
    mocks.remoteDetail.mockReset();
  });

  it.each(["agent", "claude", "codex", "cursor"] as const)(
    "lists and inspects cached %s bundle presentation without a release lookup",
    async (bundleFormat) => {
      const id = "map-tools";
      const version = "1.0.0";
      const packageName = "@partner/maps";
      const metadata = metadataSnapshot({
        id,
        name: "Local name",
        enabled: false,
        origin: "global",
        packageVersion: version,
        installRecord: {
          source: "clawhub",
          clawhubFamily: "bundle-plugin",
          clawhubPackage: packageName,
          version,
          installPath: "/tmp/" + id,
          clawhubReleasePresentation: {
            packageName,
            version,
            displayName: "Partner Maps",
            shortDescription: "Release summary",
            longDescription: "Release detail",
            recommendedPrompts: ["Plan my route."],
          },
        },
      });
      Object.assign(metadata.plugins[0]!, {
        format: "bundle",
        bundleFormat,
        version,
        recommendedPrompts: ["Local prompt"],
        contracts: { tools: ["local_tool"] },
      });
      mocks.metadata.mockReturnValue(metadata);
      mocks.remoteDetail.mockRejectedValue(new Error("offline"));
      const config = { plugins: { entries: { [id]: { enabled: false } } } };
      const listing = await listManagedPlugins({
        config,
        env: {},
        cachedCatalogOnly: true,
        officialCatalog: { entries: [] },
      });
      const inspection = await inspectManagedPlugin({ config, env: {}, pluginId: id });
      expect(listing.plugins[0]).toMatchObject({
        id,
        name: "Partner Maps",
        description: "Release summary",
        version,
        recommendedPrompts: ["Plan my route."],
      });
      expect(inspection.plugin).toMatchObject({
        id,
        name: "Partner Maps",
        description: "Release detail",
        version,
        enabled: false,
      });
      expect(inspection.overview?.recommendedPrompts).toEqual(
        listing.plugins[0]?.recommendedPrompts,
      );
      expect(inspection.declared.tools).toEqual(["local_tool"]);
      expect(inspection.source).toMatchObject({ kind: "clawhub", packageName });
      expect(mocks.remoteDetail).not.toHaveBeenCalled();
    },
  );

  it("uses the loaded native format instead of a legacy listing family", async () => {
    const id = "maps";
    const metadata = metadataSnapshot({
      id,
      enabled: true,
      origin: "global",
      categories: ["tools"],
      installRecord: {
        source: "clawhub",
        clawhubFamily: "bundle-plugin",
        clawhubPackage: "maps",
        clawhubUrl: "https://clawhub.ai",
        version: "1.2.3",
      },
    });
    Object.assign(metadata.plugins[0]!, { format: "openclaw", version: "1.2.3" });
    mocks.metadata.mockReturnValue(metadata);
    mocks.remoteDetail.mockRejectedValue(new Error("offline"));
    const list = await listManagedPlugins({
      config: {},
      env: {},
      cachedCatalogOnly: true,
      officialCatalog: { entries: [] },
    });
    expect(list.plugins[0]).toMatchObject({ id, clawhubFamily: "code-plugin" });
    expect(list.plugins[0]?.clawhubRelease).toBeUndefined();
  });

  it.each([
    "same",
    "calendar-pin",
    "calendar-row",
    "alias",
    "moving-tag",
    "pinned",
    "unpinned",
    "npm-pack",
    "local-prompts",
    "historical",
    "no-version",
    "no-hint",
  ])(
    "recovers only the digest-matched prompts of a persisted pre-presentation receipt: %s",
    async (scenario) => {
      const stateDir = dirs.make("openclaw-legacy-release-");
      const id = "maps";
      const packageName = scenario === "alias" ? "maps" : "@partner/maps";
      const version =
        scenario === "no-version" || scenario === "no-hint"
          ? undefined
          : scenario === "calendar-pin"
            ? "2026.12"
            : "1.2.3";
      const published =
        scenario === "same" ? "1.2.3" : scenario === "calendar-pin" ? "2026.12" : "1.2.5";
      const selector =
        scenario === "moving-tag"
          ? "@latest"
          : ["pinned", "no-version", "calendar-pin"].includes(scenario)
            ? `@${published}`
            : "";
      const localPrompts = scenario === "local-prompts" ? ["Local fallback."] : undefined;
      const digest = "a".repeat(64);
      const baseUrl = "https://registry.example.test";
      const installRecord = {
        source: "clawhub" as const,
        clawhubUrl: baseUrl,
        clawhubFamily: "bundle-plugin" as const,
        clawhubPackage: packageName,
        ...(version ? { version } : {}),
        artifactKind: scenario === "npm-pack" ? ("npm-pack" as const) : ("legacy-zip" as const),
        integrity: `sha256-${Buffer.from(digest, "hex").toString("base64")}`,
        spec: `clawhub:@partner/maps${selector}`,
        installPath: "/tmp/maps",
      };
      await writePersistedInstalledPluginIndex(
        createInstalledPluginIndex({ installRecords: { [id]: installRecord }, plugins: [] }),
        { stateDir },
      );
      const records = await readPersistedInstalledPluginIndexInstallRecordsAsync({ stateDir });
      expect(records?.[id]).toEqual(installRecord);
      const metadata = metadataSnapshot({
        id,
        enabled: false,
        origin: "global",
        categories: ["tools"],
        installRecord: records![id],
      });
      Object.assign(metadata.plugins[0]!, {
        format: "bundle",
        version,
        recommendedPrompts: localPrompts,
      });
      mocks.metadata.mockReturnValue(metadata);
      const catalog = await vi.importActual<typeof import("../infra/clawhub-plugin-catalog.js")>(
        "../infra/clawhub-plugin-catalog.js",
      );
      mocks.remoteDetail.mockImplementation(catalog.fetchClawHubPluginDetail);
      const response = (returnedVersion: string) => ({
        package: {
          name: packageName,
          family: "bundle-plugin",
          displayName: "Latest name",
          latestVersion: "2.0.0",
        },
        version: {
          version: returnedVersion,
          sha256hash:
            scenario !== "npm-pack" && returnedVersion === published ? digest : "b".repeat(64),
          ...(scenario === "npm-pack"
            ? {
                artifact: {
                  kind: "npm-pack",
                  sha256: returnedVersion === published ? digest : "c".repeat(64),
                },
              }
            : {}),
          pluginManifestSummary: {
            configFields: [],
            bundledSkills: [],
            mcpServers: [],
            presentation: {
              displayName: "Release Maps",
              longDescription: "Verified release description",
            },
            recommendedPrompts: ["Plan an itinerary."],
          },
        },
        versions: {
          items:
            scenario === "historical"
              ? [{ version: "2.0.0" }, { version: published }, { version }]
              : [],
        },
      });
      const history = {
        items:
          scenario === "historical"
            ? [{ version: "2.0.0" }, { version: published }, { version: "1.2.3" }]
            : scenario === "calendar-row"
              ? [{ version: "2026.12" }, { version: published }]
              : [{ version: published }],
        nextCursor: null,
      };
      const request = vi
        .spyOn(clawhubClient, "fetchClawHubJson")
        .mockImplementation(async ({ path }) =>
          path?.endsWith("/versions")
            ? history
            : path?.includes("/versions/")
              ? response(path.split("/").at(-1) ?? "")
              : {
                  package: {
                    name: packageName,
                    tags: { latest: "2.0.0" },
                    stats: { versions: history.items.length },
                  },
                },
        );
      const inspect = () => inspectManagedPlugin({ config: {}, env: {}, pluginId: id });
      const cold = await inspect();
      expect(cold.overview?.recommendedPrompts).toEqual(localPrompts);
      expect(
        request.mock.calls.filter(
          ([params]) => params.path?.includes("/versions") || params.path?.endsWith("/detail"),
        ),
      ).toHaveLength(0);
      const list = await listManagedPlugins({
        config: {},
        env: {},
        cachedCatalogOnly: true,
        officialCatalog: { entries: [] },
      });
      expect(list.plugins[0]).toMatchObject({
        id,
        hasIcon: true,
        ...(version ? { version } : {}),
        clawhubFamily: "bundle-plugin",
      });
      expect(list.plugins[0]?.recommendedPrompts).toEqual(localPrompts);
      expect(list.plugins[0]?.clawhubRelease).toBeUndefined();
      expect(cold.plugin.clawhubRelease).toBeUndefined();
      expect(request.mock.calls.every(([params]) => !params.path?.includes("/versions"))).toBe(
        true,
      );
      const prepare = () =>
        listManagedPlugins({
          config: {},
          env: {},
          cachedCatalogOnly: true,
          officialCatalog: { entries: [] },
          prepareReleaseFor: { origin: "local", identity: id },
        });
      const [first, concurrent] = await Promise.all([prepare(), prepare()]);
      const calls = request.mock.calls.length;
      const refreshed = await listManagedPlugins({
        config: {},
        env: {},
        cachedCatalogOnly: true,
        officialCatalog: { entries: [] },
      });
      expect(refreshed.plugins[0]).toMatchObject({ id, version: published, hasIcon: true });
      const result = await inspect();
      await inspect();
      expect(request).toHaveBeenCalledTimes(calls);
      expect(result.plugin).toMatchObject({
        version: published,
        name: "Release Maps",
        description: "Verified release description",
      });
      expect(result.overview?.recommendedPrompts).toEqual(["Plan an itinerary."]);
      const verified = {
        packageName,
        version: published,
        recommendedPrompts: ["Plan an itinerary."],
      };
      for (const local of [first, concurrent]) {
        const plugin = local.plugins[0];
        if (!plugin) {
          throw new Error("Missing installed mirror row");
        }
        const joined = joinLocalPluginDetail({ plugin, local, inspection: result });
        expect(joined.detail.recommendedPrompts).toEqual(["Plan an itinerary."]);
        expect(plugin).toMatchObject({
          name: "Release Maps",
          version: published,
          clawhubRelease: verified,
        });
      }
      expect(result.plugin.clawhubRelease).toEqual(verified);
      expect(refreshed.plugins[0]?.clawhubRelease).toEqual(verified);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl,
          path: `/api/v1/packages/${encodeURIComponent(packageName)}/versions/${published}`,
          skipAuth: true,
        }),
      );
      request.mockImplementation(async ({ path }) =>
        path?.endsWith("/versions")
          ? history
          : {
              ...response(published),
              version: {
                ...response(published).version,
                sha256hash: scenario === "npm-pack" ? digest : "b".repeat(64),
                artifact: { kind: "npm-pack", sha256: "b".repeat(64) },
              },
            },
      );
      clearManagedPluginCatalogCache();
      await prepare();
      expect((await inspect()).overview?.recommendedPrompts).toEqual(localPrompts);
      expect((await inspect()).plugin.clawhubRelease).toBeUndefined();
      request.mockImplementation(async ({ path }) =>
        path?.endsWith("/versions") ? history : response("2.0.0"),
      );
      clearManagedPluginCatalogCache();
      await prepare();
      expect((await inspect()).overview?.recommendedPrompts).toEqual(localPrompts);
      expect((await inspect()).plugin.clawhubRelease).toBeUndefined();
      expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ stateDir })).toEqual(
        records,
      );
    },
  );

  it.each([
    ["1.2.3", "1.2.3"],
    [undefined, "1.2.3"],
    [undefined, undefined],
  ])(
    "returns the installed version only for runtime callers (bundle manifest: %s, package: %s)",
    async (manifestVersion, packageVersion) => {
      const id = "maps";
      const version = manifestVersion ? "1.2.4" : "1.2.5";
      const metadata = metadataSnapshot({
        id,
        enabled: false,
        origin: "global",
        packageVersion,
        installRecord: {
          source: "clawhub",
          clawhubFamily: "bundle-plugin",
          clawhubPackage: id,
          version,
          installPath: "/tmp/maps",
          clawhubBundleManifestVersion: manifestVersion ?? null,
          clawhubReleasePresentation: {
            packageName: id,
            version,
            displayName: "Published Maps",
          },
        },
      });
      Object.assign(metadata.plugins[0]!, { format: "bundle", version: manifestVersion });
      mocks.metadata.mockReturnValue(metadata);
      const list = (runtimeVersion: boolean) =>
        listManagedPlugins({
          config: {},
          env: {},
          runtimeVersion,
          cachedCatalogOnly: true,
          officialCatalog: { entries: [] },
        });
      expect((await list(false)).plugins[0]).toMatchObject({ id, version, name: "Published Maps" });
      const runtime = (await list(true)).plugins[0];
      expect(runtime).toMatchObject({ id, name: "Published Maps" });
      const installedVersion = manifestVersion ?? packageVersion;
      if (installedVersion) {
        expect(runtime).toMatchObject({ version: installedVersion });
      } else {
        expect(runtime).not.toHaveProperty("version");
      }
      expect(
        (await inspectManagedPlugin({ config: {}, env: {}, pluginId: id })).plugin,
      ).toMatchObject({ id, version, name: "Published Maps" });
    },
  );

  it("merges a partial release with local fields for a versionless bundle", async () => {
    const id = "maps";
    const version = "1.0.0";
    const release = parseClawHubReleasePresentation({
      packageName: id,
      version,
      response: {
        package: { name: id, family: "bundle-plugin", displayName: "Latest name" },
        version: {
          version,
          pluginManifestSummary: {
            presentation: { displayName: "  ", shortDescription: "Pinned summary" },
            recommendedPrompts: [42],
          },
        },
      },
    });
    const metadata = metadataSnapshot({
      id,
      name: "Local name",
      enabled: false,
      origin: "global",
      installRecord: {
        source: "clawhub",
        clawhubFamily: "bundle-plugin",
        clawhubPackage: id,
        version,
        installPath: "/tmp/maps",
        clawhubReleasePresentation: release,
      },
    });
    Object.assign(metadata.plugins[0]!, {
      format: "bundle",
      bundleFormat: "cursor",
      recommendedPrompts: ["Local prompt"],
    });
    mocks.metadata.mockReturnValue(metadata);
    const listing = await listManagedPlugins({
      config: {},
      env: {},
      cachedCatalogOnly: true,
      officialCatalog: { entries: [] },
    });
    const inspection = await inspectManagedPlugin({ config: {}, env: {}, pluginId: id });
    expect(listing.plugins[0]).toMatchObject({
      id,
      name: "Local name",
      description: "Pinned summary",
      version,
      recommendedPrompts: ["Local prompt"],
    });
    expect(inspection.plugin).toMatchObject({
      id,
      name: "Local name",
      description: "Pinned summary",
      version,
    });
    expect(inspection.overview?.recommendedPrompts).toEqual(["Local prompt"]);
    expect(inspection.plugin.clawhubRelease).toEqual({ packageName: id, version });
  });

  it.each([true, false])(
    "inspects an arbitrary selected ClawHub release with manifest available: %s",
    async (manifestAvailable) => {
      mocks.metadata.mockReturnValue(metadataSnapshot({ enabled: true, id: "community-plugin" }));
      mocks.remoteDetail.mockResolvedValue({
        packageName: "community/plugin",
        displayName: "Community Plugin",
        family: "code-plugin",
        runtimeId: "community-plugin",
        isOfficial: false,
        categories: [],
        topics: [],
        configFields: [],
        mcpServers: manifestAvailable ? ["docs"] : [],
        skills: manifestAvailable ? [{ name: "research" }] : [],
        ...(manifestAvailable
          ? { contracts: { tools: ["research_lookup"] }, providers: ["search"] }
          : {}),
        versions: [],
        selectedRelease: { version: "1.2.3" },
        tags: { latest: "2.0.0" },
        downloadability: { status: "downloadable" },
        metadata: {
          manifest: manifestAvailable ? "available" : "missing",
          readme: "available",
          security: "missing",
        },
        readme: "# Community Plugin",
        trust: { disposition: "review-required", reasons: ["Unverified publisher"] },
      });
      const inspection = await inspectManagedPlugin({
        config: {
          plugins: {
            entries: { "community-plugin": { hooks: { allowConversationAccess: true } } },
          },
        },
        env: {},
        clawhub: { packageName: "community/plugin", version: "1.2.3" },
      });

      expect(inspection).toMatchObject({
        plugin: { name: "Community Plugin", version: "1.2.3", installed: false, enabled: false },
        source: { kind: "clawhub", packageName: "community/plugin" },
        declaredSurfaceStatus: manifestAvailable ? "partial" : "unavailable",
        declared: {
          tools: manifestAvailable ? ["research_lookup"] : [],
          mcpServers: manifestAvailable ? ["docs"] : [],
          skills: manifestAvailable ? ["research"] : [],
        },
        grants: { hooks: { allowConversationAccess: { effective: false } } },
        trust: { disposition: "review-required" },
        catalog: {
          detail: {
            packageName: "community/plugin",
            readme: "# Community Plugin",
            selectedRelease: { version: "1.2.3" },
          },
        },
      });
      expect(inspection.reviewToken).toBeUndefined();
      expect(inspection.overview?.capabilities === undefined).toBe(!manifestAvailable);
    },
  );

  it.each(["community-plugin", undefined, "another-plugin"])(
    "joins installed grants only for the selected runtime identity: %s",
    async (runtimeId) => {
      mocks.metadata.mockReturnValue(
        metadataSnapshot({
          enabled: false,
          id: "community-plugin",
          origin: "global",
          installRecord: {
            source: "clawhub",
            clawhubPackage: "community/plugin",
            clawhubUrl: "https://clawhub.ai",
            installPath: "/tmp/community-plugin",
          },
        }),
      );
      mocks.remoteDetail.mockResolvedValue({
        packageName: "community/plugin",
        runtimeId,
        displayName: "Community Plugin",
        family: "code-plugin",
        isOfficial: false,
        categories: [],
        topics: [],
        configFields: [],
        mcpServers: [],
        skills: [],
        versions: [],
        selectedRelease: { version: "2.0.0" },
        tags: {},
        downloadability: { status: "downloadable" },
        metadata: { manifest: "available", readme: "missing", security: "missing" },
        contracts: { tools: ["new_tool"] },
      });
      const inspection = await inspectManagedPlugin({
        config: {
          plugins: {
            entries: { "community-plugin": { hooks: { allowConversationAccess: true } } },
          },
        },
        env: {},
        clawhub: { packageName: "community/plugin", version: "2.0.0" },
      });

      expect(inspection).toMatchObject({
        plugin: { id: "community-plugin", installed: true, version: "2.0.0" },
        declared: { tools: ["new_tool"] },
        grants: {
          hooks: {
            allowConversationAccess:
              runtimeId === "community-plugin"
                ? { effective: true, configured: true }
                : { effective: false },
          },
        },
      });
      expect(inspection.reviewToken).toBeUndefined();
    },
  );

  it("offers Models setup only for an enabled plugin with declared guided sign-in", async () => {
    const pluginId = "cloud-plugin";
    const provider = "cloud-models";
    const snapshot = metadataSnapshot({ enabled: true, id: pluginId });
    const owners = {
      ...makeEmptyPluginMetadataOwners(),
      providers: new Map([[provider, [pluginId]]]),
    };
    const manifest = snapshot.plugins[0]!;
    manifest.providers = [provider];
    mocks.metadata.mockReturnValue({ ...snapshot, owners });
    const inspect = (enabled: boolean) =>
      inspectManagedPlugin({
        config: { plugins: { entries: { [pluginId]: { enabled } } } },
        pluginId,
        env: {},
      });
    expect((await inspect(true)).providerSignIn).toBeUndefined();
    manifest.providerAuthChoices = [
      {
        provider,
        method: "oauth",
        choiceId: "cloud-login",
        choiceLabel: "Sign in to Cloud Models",
        appGuidedAuth: "oauth",
        credentialOnly: true,
      },
    ];
    expect((await inspect(true)).providerSignIn).toBe(true);
    expect((await inspect(false)).providerSignIn).toBeUndefined();
  });

  it("offers installed account sign-in and follows operator configuration changes", async () => {
    const snapshot = metadataSnapshot({ enabled: true });
    snapshot.plugins[0]!.mcpServers = {
      docs: { transport: "streamable-http", url: "https://example.test/mcp", auth: "oauth" },
    };
    mocks.metadata.mockReturnValue(snapshot);
    mocks.mcpAuth.mockResolvedValue([{ state: "unauthenticated" }]);
    const config: OpenClawConfig = {
      plugins: { entries: { workboard: { enabled: true } } },
    };
    setRuntimeConfigSnapshot(config);
    const inspect = () => inspectManagedPlugin({ config, pluginId: "workboard", env: {} });
    const auth = [{ serverName: "docs", state: "unauthenticated" }];
    expect((await inspect()).mcpAuth).toEqual(auth);
    expect(config.mcp).toBeUndefined();
    const row = async () =>
      (await listManagedPlugins({ config, env: {} })).plugins.find(({ id }) => id === "workboard");
    expect((await row())?.mcpAuth).toEqual(auth);

    config.mcp = {
      servers: { docs: { url: "https://override.test/mcp", auth: "oauth" } },
    };
    expect((await inspect()).mcpAuth).toBeUndefined();
    config.mcp.servers!.docs!.url = "https://example.test/mcp";
    expect((await inspect()).mcpAuth).toEqual(auth);
    config.mcp.servers!.docs = { enabled: false };
    expect((await inspect()).mcpAuth).toBeUndefined();
    expect(await row()).not.toHaveProperty("mcpAuth");
    delete config.mcp.servers!.docs;
    expect((await inspect()).mcpAuth).toEqual(auth);
  });

  it("projects only eligible operator MCP connections without credential details", async () => {
    const snapshot = metadataSnapshot({ enabled: true });
    const states = [
      "unauthenticated",
      "pending-authorization",
      "requires-authorization",
      "authorized",
    ] as const;
    const servers = Object.fromEntries(
      states.map((state, i) => [
        `connection-${i}`,
        {
          transport: "streamable-http" as const,
          url: `https://example.test/${state}`,
          auth: "oauth" as const,
        },
      ]),
    );
    const base: McpServerConfig = {
      transport: "streamable-http",
      url: "https://example.test/mcp",
      auth: "oauth",
    };
    const excluded: Record<string, McpServerConfig> = {
      disabled: { ...base, enabled: false },
      disabledOnly: { enabled: false },
      command: { ...base, command: "node" },
      unauthenticated: { ...base, auth: undefined },
      requester: { ...base, oauth: { identity: "per-requester" } },
      profile: { ...base, oauth: { authProfileId: "existing-account" } },
      unrelated: { ...base, url: "https://other.example.test/mcp" },
    };
    snapshot.plugins[0]!.mcpServers = {
      ...servers,
      ...Object.fromEntries(Object.keys(excluded).map((name) => [name, base])),
    };
    mocks.metadata.mockReturnValue(snapshot);
    mocks.mcpAuth.mockResolvedValue(states.map((state) => ({ state, expiresAt: 100 })));

    const inspection = await inspectManagedPlugin({
      config: {
        plugins: { entries: { workboard: { enabled: true } } },
        mcp: { servers: { ...servers, ...excluded } },
      },
      pluginId: "workboard",
      env: {},
    });

    expect(inspection.mcpAuth).toEqual(
      states.map((state, i) => ({ serverName: `connection-${i}`, state })),
    );
    expect(mocks.mcpAuth).toHaveBeenCalledWith(
      states.map((state, i) =>
        expect.objectContaining({
          serverName: `connection-${i}`,
          serverUrl: `https://example.test/${state}`,
          principal: "operator",
        }),
      ),
    );
  });

  it("reuses MCP ownership until config or metadata changes while reading OAuth state live", async () => {
    const server = { url: "https://example.test/mcp", auth: "oauth" as const };
    const snapshot = metadataSnapshot({ enabled: true });
    snapshot.plugins[0]!.mcpServers = { docs: server };
    const other = { ...snapshot.plugins[0]!, id: "other" };
    const metadata = {
      ...snapshot,
      manifestRegistry: { plugins: [...snapshot.plugins, other], diagnostics: [] },
    };
    bindPluginMetadataSnapshotCache(metadata, createPluginCache());
    mocks.metadata.mockReturnValue(metadata);
    const config: OpenClawConfig = {
      plugins: { entries: { workboard: { enabled: true }, other: { enabled: false } } },
      mcp: { servers: { docs: server } },
    };
    setRuntimeConfigSnapshot(config);
    const inspect = (currentConfig = config) =>
      inspectManagedPlugin({ config: currentConfig, pluginId: "workboard", env: {} });
    const load = vi.spyOn(bundleMcp, "loadEnabledBundleMcpConfig");
    mocks.mcpAuth.mockResolvedValue([{ state: "unauthenticated" }]);
    expect((await inspect()).mcpAuth).toEqual([{ serverName: "docs", state: "unauthenticated" }]);
    mocks.mcpAuth.mockResolvedValue([{ state: "authorized" }]);
    expect((await inspect()).mcpAuth).toEqual([{ serverName: "docs", state: "authorized" }]);
    expect(load).toHaveBeenCalledOnce();
    expect(mocks.mcpAuth).toHaveBeenCalledTimes(2);

    const shadowedConfig = {
      ...config,
      plugins: { entries: { workboard: { enabled: true }, other: { enabled: true } } },
    };
    expect((await inspect(shadowedConfig)).mcpAuth).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    expect((await inspect()).mcpAuth).toEqual([{ serverName: "docs", state: "authorized" }]);
    expect(load).toHaveBeenCalledTimes(2);

    const replacement = {
      ...metadata,
      manifestRegistry: { plugins: [other], diagnostics: [] },
    };
    bindPluginMetadataSnapshotCache(replacement, createPluginCache());
    mocks.metadata.mockReturnValue(replacement);
    expect((await inspect(shadowedConfig)).mcpAuth).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(3);
    mocks.metadata.mockReturnValue(metadata);
    expect((await inspect()).mcpAuth).toEqual([{ serverName: "docs", state: "authorized" }]);
    expect(load).toHaveBeenCalledTimes(3);

    config.plugins!.entries!.other!.enabled = true;
    setRuntimeConfigSnapshot(config);
    const shadowed = await inspect();
    expect(shadowed.plugin.enabled).toBe(true);
    expect(shadowed.mcpAuth).toBeUndefined();
    config.plugins!.entries!.other!.enabled = false;
    setRuntimeConfigSnapshot(config);
    expect((await inspect()).mcpAuth).toEqual([{ serverName: "docs", state: "authorized" }]);
  });

  it("omits resolver-owned requester credentials from operator plugin inspection", async () => {
    const server = { url: "https://example.test/mcp", auth: "oauth" as const };
    const snapshot = metadataSnapshot({ enabled: true });
    snapshot.plugins[0]!.mcpServers = { docs: server };
    mocks.metadata.mockReturnValue(snapshot);
    const registry = createEmptyPluginRegistry();
    registry.mcpServerConnectionResolvers.push({
      pluginId: "workboard",
      source: "/plugins/workboard/index.ts",
      resolver: { serverName: "docs", resolve: async () => null },
    });

    const inspection = await withPluginRuntimeRegistryScope(registry, () =>
      inspectManagedPlugin({
        config: {
          plugins: { entries: { workboard: { enabled: true } } },
          mcp: { servers: { docs: server } },
        },
        pluginId: "workboard",
        env: {},
      }),
    );

    expect(inspection.mcpAuth).toBeUndefined();
    expect(mocks.mcpAuth).not.toHaveBeenCalled();
  });

  it.each([
    { value: undefined, env: {}, status: "missing" },
    { value: "private-literal", env: {}, status: "configured" },
    { value: undefined, env: { ALTERNATIVE_KEY: "private-env" }, status: "configured" },
    {
      value: { source: "file", provider: "vault", id: "/private/key" },
      env: {},
      status: "configured",
    },
    { value: { invalid: true }, env: {}, status: "invalid" },
    { value: "${WORKBOARD_KEY}", env: {}, status: "unresolved", unresolved: true },
  ])(
    "projects only public credential status $status",
    async ({ value, env, status, unresolved }) => {
      mocks.metadata.mockReturnValue(metadataSnapshot({ enabled: true }));
      const registry = createEmptyPluginRegistry();
      registry.webSearchProviders.push({
        pluginId: "workboard",
        source: "/plugins/workboard/index.ts",
        provider: {
          id: "workboard",
          label: "Workboard",
          hint: "Search",
          placeholder: "",
          signupUrl: "",
          credentialPath: "plugins.entries.workboard.config.apiKey",
          credentialLabel: "Workboard key",
          envVars: ["WORKBOARD_KEY", "ALTERNATIVE_KEY"],
          getCredentialValue: () => undefined,
          setCredentialValue: () => {},
          createTool: () => null,
        },
      });
      const config: OpenClawConfig = {
        plugins: { entries: { workboard: { enabled: true, config: { apiKey: value } } } },
      };
      if (unresolved) {
        const path = "plugins.entries.workboard.config.apiKey";
        setConfigResolutionFacts(
          config,
          createConfigResolutionFacts(
            [{ configPath: path, varName: "WORKBOARD_KEY" }],
            new Map([[path, "WORKBOARD_KEY"]]),
          ),
        );
      }
      const inspection = await withPluginRuntimeRegistryScope(registry, () =>
        inspectManagedPlugin({ config, pluginId: "workboard", env }),
      );
      expect(inspection.credentials).toEqual([
        {
          path: ["plugins", "entries", "workboard", "config", "apiKey"],
          label: "Workboard key",
          envVars: ["WORKBOARD_KEY", "ALTERNATIVE_KEY"],
          status,
        },
      ]);
    },
  );

  it("inspects tracked external provenance, pinned integrity, operator grants, and trust", async () => {
    mocks.metadata.mockReturnValue(
      metadataSnapshot({
        id: "community-plugin",
        name: "Community Plugin",
        enabled: false,
        origin: "global",
        installRecord: {
          source: "clawhub",
          installPath: "/tmp/community-plugin",
          spec: "clawhub:community/plugin",
          resolvedSpec: "clawhub:community/plugin@1.2.3",
          clawhubPackage: "community/plugin",
          integrity: "sha512-primary",
          npmIntegrity: "sha512-secondary",
          clawpackSha256: "archive-digest",
          clawhubTrustDisposition: "review-required",
          clawhubTrustReasons: ["Install script"],
          clawhubTrustCheckedAt: "2026-08-25T00:00:00.000Z",
          clawhubTrustAcknowledgedAt: "2026-08-25T01:00:00.000Z",
          clawhubTrustPending: false,
          clawhubTrustStale: true,
        },
      }),
    );

    const inspection = await inspectManagedPlugin({
      config: {
        plugins: {
          entries: {
            "community-plugin": {
              enabled: false,
              hooks: { allowPromptModification: false, allowConversationAccess: true },
              llm: { allowModelOverride: true },
            },
          },
        },
      },
      env: {},
      pluginId: "community-plugin",
    });

    expect(inspection).toMatchObject({
      plugin: { id: "community-plugin", name: "Community Plugin", enabled: false },
      source: {
        kind: "clawhub",
        spec: "clawhub:community/plugin@1.2.3",
        packageName: "community/plugin",
        integrity: "sha512-primary",
        integrityKind: "ssri",
      },
      grants: {
        hooks: {
          allowPromptInjection: { effective: false, configured: false },
          allowConversationAccess: { effective: true, configured: true },
        },
        llm: { allowModelOverride: true },
      },
      trust: {
        disposition: "review-required",
        reasons: ["Install script"],
        checkedAt: "2026-08-25T00:00:00.000Z",
        acknowledgedAt: "2026-08-25T01:00:00.000Z",
        pending: false,
        stale: true,
      },
    });
    expect(inspection.reviewToken).toBe(computeDeclaredSurfaceHash(inspection.declared));
  });

  it("does not misrepresent an npm SHA-1 shasum as pinned SHA-256 integrity", async () => {
    mocks.metadata.mockReturnValue(
      metadataSnapshot({
        id: "community-plugin",
        name: "Community Plugin",
        enabled: false,
        origin: "global",
        installRecord: {
          source: "npm",
          installPath: "/tmp/community-plugin",
          shasum: "0123456789abcdef0123456789abcdef01234567",
          npmShasum: "fedcba9876543210fedcba9876543210fedcba987",
        },
      }),
    );

    const inspection = await inspectManagedPlugin({
      config: { plugins: { entries: { "community-plugin": { enabled: false } } } },
      env: {},
      pluginId: "community-plugin",
    });

    expect(inspection.source).toEqual({
      kind: "npm",
      packageName: "@openclaw/community-plugin",
    });
  });

  it("redacts credentials from the persisted resolved spec without changing the install record", async () => {
    const field = "resolvedSpec";
    const url = new URL("https://example.invalid/plugins/demo.git");
    url.username = "fixture-user";
    url.password = "fixture-password";
    url.searchParams.set("token", "fixture-token");
    url.searchParams.set("ref", "stable");
    const spec = `git:${url.href}`;
    const metadata = metadataSnapshot({
      id: "community-plugin",
      origin: "global",
      enabled: false,
      installRecord: { source: "git", installPath: "/tmp/community-plugin", [field]: spec },
    });
    mocks.metadata.mockReturnValue(metadata);

    const inspection = await inspectManagedPlugin({
      config: {},
      env: {},
      pluginId: "community-plugin",
    });

    expect(inspection.source?.spec).toBe(
      "git:https://***:***@example.invalid/plugins/demo.git?token=***&ref=stable",
    );
    expect(metadata.index.installRecords["community-plugin"]?.[field]).toBe(spec);
  });

  it.each([false, true])(
    "inspects the pinned catalog candidate with npm available: %s",
    async (npm) => {
      mocks.metadata.mockReturnValue(emptyMetadataSnapshot());
      const entry = {
        ...hostedFeedDiffsEntry,
        install: {
          candidates: [
            ...hostedFeedDiffsEntry.install.candidates,
            ...(npm
              ? [
                  {
                    sourceRef: "public-npm",
                    package: "@vendor/diffs-npm",
                    version: "1.2.3",
                    integrity: "sha512-bnBtLXBpbg==",
                  },
                ]
              : []),
          ],
        },
      };
      mocks.officialCatalog.mockResolvedValue({ source: "hosted", entries: [entry] });

      const inspection = await inspectManagedPlugin({ config: {}, env: {}, pluginId: "diffs" });

      expect(inspection).toMatchObject({
        plugin: {
          id: "diffs",
          name: "Diffs",
          origin: "official",
          installed: false,
          enabled: false,
        },
        source: {
          kind: "official-catalog",
          packageName: npm ? "@vendor/diffs-npm" : "@openclaw/diffs",
          spec: npm ? "@vendor/diffs-npm@1.2.3" : "clawhub:@openclaw/diffs@2026.6.11",
          integrity: npm ? "sha512-bnBtLXBpbg==" : expect.stringMatching(/^sha256-/),
          integrityKind: npm ? "ssri" : "sha256",
        },
        grants: {
          hooks: {
            allowPromptInjection: { effective: true },
            allowConversationAccess: { effective: false },
          },
        },
      });
      expect(inspection.reviewToken).toBe(computeDeclaredSurfaceHash(inspection.declared));
    },
  );

  it("rejects inspection ids absent from installed metadata and the official catalog", async () => {
    mocks.metadata.mockReturnValue(emptyMetadataSnapshot());

    await expect(
      inspectManagedPlugin({ config: {}, env: {}, pluginId: "unknown" }),
    ).rejects.toMatchObject({ kind: "invalid-request", message: 'Plugin "unknown" not found.' });
  });
});
