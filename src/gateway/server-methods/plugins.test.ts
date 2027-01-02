import { expectDefined } from "@openclaw/normalization-core";
import { Compile } from "typebox/compile";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PluginsCatalogBrowseResultSchema,
  PluginsListResultSchema,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { encodePluginDiscoveryId, pluginCatalogId } from "../../plugins/catalog-discovery.js";
import {
  createRemotePluginCatalogFixture,
  createRetiredQqBotDetailFixture,
} from "../../plugins/catalog-discovery.test-support.js";
import { resolveClawHubCatalogIconUrl } from "../../plugins/catalog-icon-registry.js";
import { emptyInstalledPluginComponents } from "../../plugins/installed-plugin-components.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  withPluginRuntimePluginScope,
  withPluginRuntimeRegistryScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { recordPluginSdkDeprecatedImport } from "../../plugins/sdk-deprecated-imports.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

const { managementMocks, searchMock, catalogMocks, readers } = vi.hoisted(() => ({
  managementMocks: { inspect: vi.fn(), list: vi.fn(), metadata: vi.fn() },
  searchMock: vi.fn(),
  catalogMocks: { browse: vi.fn(), categories: vi.fn(), overview: vi.fn(), detail: vi.fn() },
  readers: { installed: vi.fn(), catalog: vi.fn() },
}));

vi.mock("../../plugins/management-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-service.js")>()),
  inspectManagedPlugin: (...args: unknown[]) => managementMocks.inspect(...args),
  listManagedPlugins: (...args: unknown[]) => managementMocks.list(...args),
  resolveManagedPluginMetadata: (...args: unknown[]) => managementMocks.metadata(...args),
}));

vi.mock("../../plugins/catalog-search.js", () => ({
  searchInstallablePluginPackages: (...args: unknown[]) => searchMock(...args),
}));

vi.mock("../../infra/clawhub-plugin-catalog.js", () => ({
  fetchClawHubPluginCatalog: (...args: unknown[]) => catalogMocks.browse(...args),
  fetchClawHubPluginCategories: (...args: unknown[]) => catalogMocks.categories(...args),
  fetchClawHubPluginOverview: (...args: unknown[]) => catalogMocks.overview(...args),
  fetchClawHubPluginDetail: (...args: unknown[]) => catalogMocks.detail(...args),
}));

const { pluginsHandlers } = await import("./plugins.js");

async function callHandler(
  method: string,
  params: Record<string, unknown>,
  registry = createEmptyPluginRegistry(),
  client: GatewayRequestHandlerOptions["client"] = null,
) {
  const respond = vi.fn<RespondFn>();
  const handler = expectDefined(pluginsHandlers[method], method);
  await withPluginRuntimeRegistryScope(registry, () =>
    handler({
      params,
      req: {} as never,
      client,
      isWebchatConnect: () => false,
      context: {
        getRuntimeConfig: () => ({}),
      } as never,
      respond,
    }),
  );
  const [ok, response, error] = expectDefined(respond.mock.calls.at(-1), "RPC response");
  return { ok, response, error };
}

async function expectBrowse(params: Record<string, unknown>, response: unknown) {
  expect(await callHandler("plugins.catalog.browse", params)).toMatchObject({ ok: true, response });
}

const workboard = {
  id: "workboard",
  name: "Workboard",
  installed: true,
  enabled: false,
  state: "disabled" as const,
};

function uninstalledPlugin(id: string, name: string) {
  return { id, name, installed: false, enabled: false, state: "not-installed" };
}

const remoteUnavailable =
  "ClawHub is unavailable: service unavailable. Installed plugins remain available.";
function inventory(plugins: unknown[] = [], mutationAllowed = true) {
  const result = { plugins, diagnostics: [], mutationAllowed };
  managementMocks.list.mockResolvedValue(result);
  return result;
}
const memoryBundle = {
  ...uninstalledPlugin("memory-bundle", "Memory Bundle"),
  packageName: "@openclaw/memory-bundle",
  origin: "bundled",
};

describe("plugin management Gateway handlers", () => {
  beforeEach(() => {
    Object.values({ ...managementMocks, ...catalogMocks, searchMock }).forEach((mock) =>
      mock.mockReset(),
    );
  });

  it("returns observed SDK compatibility per plugin without changing runtime state", async () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const pending = "openclaw/plugin-sdk/agent-runtime";
      recordPluginSdkDeprecatedImport("deprecated-sdk-fixture", pending);
      withPluginRuntimePluginScope({ pluginId: "deprecated-sdk-fixture" }, () =>
        warnPluginSdkDeprecation({
          family: "session-store",
          method: "getSessionEntry",
          replacement: "getSessionEntryAsync",
        }),
      );
      inventory([
        {
          ...workboard,
          id: "deprecated-sdk-fixture",
          clawhubPackage: "@openclaw/workboard",
        },
        { ...workboard, id: "local-only" },
      ]);
      const result = await callHandler("plugins.list", {});
      expect(result.ok).toBe(true);
      expect(result.response).toMatchObject({
        plugins: [
          {
            id: "deprecated-sdk-fixture",
            clawhubPackage: "@openclaw/workboard",
            catalogId: "ch_QG9wZW5jbGF3L3dvcmtib2FyZA",
            runtime: { state: "unloaded" },
            compatibilityNotices: [
              {
                code: "deprecated-sdk-api",
                severity: "info",
                message: "Uses older OpenClaw APIs. Check for a plugin update.",
                apis: [
                  {
                    displayName: "getSessionEntry",
                    replacement: "getSessionEntryAsync",
                    removeAfter: "2026-12-31",
                  },
                  { displayName: pending },
                ],
              },
            ],
          },
          { id: "local-only", catalogId: "local_bG9jYWwtb25seQ", compatibilityNotices: [] },
        ],
      });
      expect(
        (result.response as { plugins: Array<{ clawhubPackage?: string }> }).plugins[1]
          ?.clawhubPackage,
      ).toBeUndefined();
      expect(Compile(PluginsListResultSchema).Check(result.response)).toBe(true);
    } finally {
      warning.mockRestore();
    }
  });

  it("projects only names without dropping uninstalled entries or changing their order", async () => {
    inventory([
      workboard,
      uninstalledPlugin("second", "Another"),
      uninstalledPlugin("third", "Workboard"),
    ]);
    expect((await callHandler("plugins.list", { projection: "names" })).response).toEqual({
      plugins: [{ name: "Workboard" }, { name: "Another" }, { name: "Workboard" }],
    });
  });

  it("keeps an astral plugin runtime error whole at the report cap", async () => {
    const prefix = "a".repeat(1999);
    inventory([{ ...workboard, id: "broken-plugin", state: "error" }]);
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(
      createPluginRecord({
        id: "broken-plugin",
        status: "error",
        error: `${prefix}\u{1F600}tail`,
      }),
    );
    const result = await callHandler("plugins.list", {}, registry);
    expect(result.ok).toBe(true);
    expect(result.response).toMatchObject({
      plugins: [{ id: "broken-plugin", runtime: { state: "unloaded", error: prefix } }],
    });
  });

  it("reports the loaded version only when the caller opts in", async () => {
    inventory([{ ...workboard, enabled: true, state: "enabled", version: "0.13.0" }]);
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(
      createPluginRecord({ id: "workboard", version: "0.13.0", packageVersion: "0.14.0" }),
    );
    const legacy = await callHandler("plugins.list", {}, registry);
    expect(
      (legacy.response as { plugins: Array<{ runtime?: unknown }> }).plugins[0]?.runtime,
    ).toEqual({ state: "active" });
    const result = await callHandler("plugins.list", { runtimeVersion: true }, registry);
    expect(result.response).toMatchObject({
      plugins: [
        { id: "workboard", version: "0.13.0", runtime: { state: "active", version: "0.14.0" } },
      ],
    });
    expect(Compile(PluginsListResultSchema).Check(result.response)).toBe(true);
  });

  it.each([
    {
      params: { source: "clawhub", packageName: "community/plugin", version: "1.2.3" },
      target: { clawhub: { packageName: "community/plugin", version: "1.2.3" } },
    },
    {
      params: { catalogId: "ch_Y29tbXVuaXR5L3BsdWdpbg", version: "1.2.3" },
      target: { clawhub: { packageName: "community/plugin", version: "1.2.3" } },
    },
    { params: { catalogId: "local_d29ya2JvYXJk" }, target: { pluginId: "workboard" } },
  ])("routes plugin inspection identity $params to its owner", async ({ params, target }) => {
    managementMocks.inspect.mockResolvedValue({ ok: true, plugin: { id: "workboard" } });
    expect((await callHandler("plugins.inspect", params)).ok).toBe(true);
    expect(managementMocks.inspect).toHaveBeenCalledWith({ config: {}, ...target });
  });

  it.each([
    { catalogId: "ch_not-canonical" },
    { catalogId: "local_d29ya2JvYXJk", version: "1.2.3" },
    { pluginId: "workboard", source: "clawhub", packageName: "community/plugin" },
    { source: "clawhub", packageName: "community/plugin", catalogId: "ch_Y29tbXVuaXR5L3BsdWdpbg" },
  ])("rejects invalid or ambiguous plugin inspection identity %j", async (params) => {
    const result = await callHandler("plugins.inspect", params);

    expect(result).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    expect(managementMocks.inspect).not.toHaveBeenCalled();
  });

  it("returns local inspection without waiting for optional ClawHub presentation", async () => {
    const inspection = {
      ok: true,
      reviewToken: "a".repeat(64),
      plugin: { id: "community-plugin", installed: true },
      source: { kind: "clawhub", packageName: "community/plugin" },
    } as const;
    managementMocks.inspect.mockResolvedValue(inspection);
    catalogMocks.detail.mockImplementation(() => new Promise(() => {}));

    const result = await callHandler("plugins.inspect", { pluginId: "community-plugin" });

    expect(catalogMocks.detail).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      response: { ...inspection, decisions: [] },
      error: undefined,
    });
  });

  it.each([
    {
      label: "public plugin fields and valid download stats",
      score: 0.91,
      query: { query: "diff", limit: 12 },
      expected: {
        name: "@openclaw/diffs",
        displayName: "Diffs",
        family: "code-plugin",
        channel: "official",
        isOfficial: true,
        summary: "Readable diffs",
        latestVersion: "1.2.3",
        runtimeId: "diffs",
        verificationTier: "source-linked",
        downloads: 149263,
      },
      stats: { downloads: 149263, installs: 280, stars: 0, versions: 83 },
    },
    {
      label: "malformed download stats",
      score: 0.5,
      query: { query: "demo" },
      expected: {
        name: "community/demo",
        displayName: "Demo",
        family: "code-plugin",
        channel: "community",
        isOfficial: false,
      },
      stats: { downloads: Number.NaN },
    },
  ])("maps $label to the public DTO", async ({ score, query, expected, stats }) => {
    const { downloads: _downloads, ...fields } = expected;
    searchMock.mockResolvedValue([
      { score, package: { ...fields, ownerHandle: "openclaw", stats } },
    ]);
    expect((await callHandler("plugins.search", query)).response).toEqual({
      results: [{ score, package: expected }],
    });
    expect(searchMock).toHaveBeenCalledWith({ query: query.query, limit: query.limit });
  });

  describe("archived app-connection reads", () => {
    const archivedApp = { pluginId: "bridge", slug: "Mail_V2" };
    const app = { slug: "mail", name: "Mail", iconUrl: "https://icons.example/mail.png" };
    const connector = {
      id: "bridge",
      name: "Bridge",
      packageName: "@vendor/bridge",
      appId: "Mail_V2",
    };
    const detail = {
      ...createRemotePluginCatalogFixture(),
      packageName: connector.packageName,
      runtimeId: connector.id,
      isOfficial: true,
      downloadability: { status: "unknown" },
      iconUrl: "https://icons.example/bridge.png",
    };
    const absent = { items: [], archivedApp: { installed: false } };
    const index = { plugins: [], installRecords: {}, diagnostics: [] };
    const snapshot = { index, byPluginId: new Map(), diagnostics: [] };
    beforeEach(() => {
      managementMocks.metadata.mockReturnValue(snapshot);
    });

    const resultSchema = Compile(PluginsCatalogBrowseResultSchema);
    async function lookup(scope = "operator.admin") {
      const result = await callHandler("plugins.catalog.browse", { archivedApp }, undefined, {
        connect: gatewayConnect([scope]),
      });
      expect(result.ok).toBe(true);
      expect(resultSchema.Check(result.response)).toBe(true);
      return result.response;
    }

    it.each([false, true])(
      "uses the installed index even with a disabled sideload, missing view or broken manifest (broken=%s)",
      async (broken) => {
        managementMocks.metadata.mockReturnValue({
          ...snapshot,
          index: { ...index, plugins: [{ pluginId: "bridge", origin: "config", enabled: false }] },
          byPluginId: broken ? new Map() : new Map([["bridge", { name: "Local Bridge" }]]),
          diagnostics: broken
            ? [{ pluginId: "bridge", level: "error", message: "unavailable" }]
            : [],
        });
        expect(await lookup()).toEqual({
          items: [],
          archivedApp: { installed: true, ...(broken ? {} : { pluginName: "Local Bridge" }) },
        });
        expect(managementMocks.list).not.toHaveBeenCalled();
        expect(catalogMocks.browse).not.toHaveBeenCalled();
        expect(catalogMocks.overview).not.toHaveBeenCalled();
      },
    );

    it("returns only the exact official connector and its registered icon keys to an admin", async () => {
      managementMocks.metadata.mockReturnValue({
        ...snapshot,
        index: { ...index, plugins: [{ pluginId: "other", packageName: connector.packageName }] },
      });
      catalogMocks.browse.mockResolvedValue({
        items: [],
        connections: [{ app, connectors: [connector] }],
      });
      catalogMocks.detail.mockResolvedValue(detail);
      expect(await lookup()).toEqual({
        items: [],
        archivedApp: {
          installed: false,
          pluginName: connector.name,
          catalogId: pluginCatalogId({ id: "bridge", clawhubPackage: connector.packageName }),
          packageName: connector.packageName,
          iconUrl: app.iconUrl,
          pluginIconUrl: detail.iconUrl,
        },
      });
      expect(catalogMocks.browse).toHaveBeenCalledExactlyOnceWith({
        signal: expect.any(AbortSignal),
        query: "Mail_V2",
        intent: "official",
        limit: 1,
      });
      expect(catalogMocks.detail).toHaveBeenCalledExactlyOnceWith({
        signal: expect.any(AbortSignal),
        packageName: connector.packageName,
      });
      expect(resolveClawHubCatalogIconUrl(app.iconUrl)).toBe(app.iconUrl);
      expect(resolveClawHubCatalogIconUrl(detail.iconUrl)).toBe(detail.iconUrl);
    });

    it.each(
      [
        [],
        [{ app, connectors: [{ ...connector, id: "Bridge" }] }],
        [{ app, connectors: [{ ...connector, appId: "mail_v2" }] }],
        [{ app, connectors: [connector, { ...connector, packageName: "another" }] }],
      ].map((connections) => ({ connections })),
    )(
      "ignores missing, unrelated or ambiguous connector identities: $connections",
      async ({ connections }) => {
        catalogMocks.browse.mockResolvedValue({ items: [detail], connections });
        expect(await lookup()).toEqual(absent);
        expect(catalogMocks.detail).not.toHaveBeenCalled();
      },
    );

    it.each([{ isOfficial: false }, { runtimeId: undefined }, { runtimeId: "other" }])(
      "cannot offer reinstall with mismatched detail: %j",
      async (override) => {
        const untrustedIcon = "https://icons.example/not-verified.png";
        catalogMocks.browse.mockResolvedValue({
          items: [detail],
          connections: [{ app: { ...app, iconUrl: untrustedIcon }, connectors: [connector] }],
        });
        catalogMocks.detail.mockResolvedValue({ ...detail, ...override });
        expect(await lookup()).toEqual(absent);
        expect(resolveClawHubCatalogIconUrl(untrustedIcon)).toBeUndefined();
      },
    );

    it("omits an unknown state and never sends inventory diagnostics to a reader", async () => {
      managementMocks.metadata.mockImplementationOnce(() => {
        throw new Error("local inventory failed");
      });
      expect(await lookup()).toEqual({ items: [] });
      managementMocks.metadata.mockReturnValueOnce({
        ...snapshot,
        diagnostics: [{ level: "warn", configDisposition: "preserve", message: "private" }],
      });
      expect(await lookup()).toEqual({ items: [] });
      managementMocks.metadata.mockReturnValueOnce({ ...snapshot, pluginIds: ["another-plugin"] });
      expect(await lookup()).toEqual({ items: [] });
      expect(catalogMocks.browse).not.toHaveBeenCalled();
      catalogMocks.browse.mockResolvedValueOnce({
        items: [],
        connections: [{ app, connectors: [connector] }],
        connectionsIncomplete: true,
      });
      expect(await lookup()).toEqual(absent);
      expect(catalogMocks.detail).not.toHaveBeenCalled();
      catalogMocks.browse.mockRejectedValueOnce(new Error("lookup failed"));
      expect(await lookup()).toEqual(absent);
      catalogMocks.browse.mockResolvedValue({
        items: [],
        connections: [{ app, connectors: [connector] }],
      });
      catalogMocks.detail.mockRejectedValueOnce(new Error("detail failed"));
      expect(await lookup()).toEqual(absent);
    });

    it.each([
      { scope: "operator.admin", readOnlyGateway: true, unavailable: false },
      { scope: "operator.read", readOnlyGateway: false, unavailable: false },
      { scope: "operator.admin", readOnlyGateway: false, unavailable: true },
    ])(
      "keeps identity but withholds reinstall: %j",
      async ({ scope, readOnlyGateway, unavailable }) => {
        vi.stubEnv("OPENCLAW_CONFIG_READONLY", readOnlyGateway ? "1" : undefined);
        try {
          catalogMocks.browse.mockResolvedValue({
            items: [],
            connections: [{ app, connectors: [connector] }],
          });
          catalogMocks.detail.mockResolvedValue(
            unavailable ? { ...detail, downloadability: { status: "unavailable" } } : detail,
          );
          expect(await lookup(scope)).toEqual({
            items: [],
            archivedApp: {
              installed: false,
              pluginName: connector.name,
              iconUrl: app.iconUrl,
              pluginIconUrl: detail.iconUrl,
            },
          });
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it("rejects archived artwork in the request", async () => {
      const result = await callHandler("plugins.catalog.browse", {
        archivedApp: { ...archivedApp, iconUrl: app.iconUrl },
      });
      expect(result.error).toMatchObject({ code: "INVALID_REQUEST" });
      expect(managementMocks.metadata).not.toHaveBeenCalled();
    });
  });

  it("rejects search cursors before contacting ClawHub", async () => {
    const result = await callHandler("plugins.catalog.browse", {
      query: "memory",
      cursor: "browse-only",
    });

    expect(catalogMocks.browse).not.toHaveBeenCalled();
    expect(result.error).toMatchObject({
      code: "INVALID_REQUEST",
      message: "Plugin search does not accept a browse cursor.",
    });
  });

  it.each([{}, { query: "memory" }])(
    "starts remote discovery while inventory is pending: %j",
    async (params) => {
      const pendingInventory = Promise.withResolvers<ReturnType<typeof inventory>>();
      managementMocks.list.mockReturnValue(pendingInventory.promise);
      catalogMocks.overview.mockResolvedValue({ items: [], categories: [] });
      catalogMocks.browse.mockResolvedValue({ items: [] });
      const request = callHandler("plugins.catalog.browse", params);
      try {
        expect(
          catalogMocks.overview.mock.calls.length + catalogMocks.browse.mock.calls.length,
        ).toBe(1);
        expect(managementMocks.list).toHaveBeenCalledWith(
          expect.objectContaining({ cachedCatalogOnly: true }),
        );
      } finally {
        pendingInventory.resolve({ plugins: [workboard], diagnostics: [], mutationAllowed: true });
        await request;
      }
      expect(await request).toMatchObject({ ok: true });
    },
  );

  it("reports inventory failure without waiting for the observed remote request", async () => {
    const remote = Promise.withResolvers<{ items: [] }>();
    catalogMocks.overview.mockReturnValue(remote.promise);
    managementMocks.list.mockRejectedValue(new Error("inventory unavailable"));
    const result = await callHandler("plugins.catalog.browse", {});
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", message: expect.stringContaining("inventory unavailable") },
    });
    expect(catalogMocks.overview).toHaveBeenCalledOnce();
    remote.reject(new Error("remote also failed"));
    await Promise.resolve();
  });

  it("returns canonical ClawHub categories unchanged", async () => {
    const categories = [
      {
        slug: "channels",
        label: "Channels",
        description: "Messaging integrations.",
        icon: "message-circle",
        order: 0,
      },
    ];
    catalogMocks.categories.mockResolvedValue(categories);

    const result = await callHandler("plugins.catalog.categories", {});

    expect(result).toEqual({ ok: true, response: { categories }, error: undefined });
  });

  it("resolves opaque discovery identity for detail reads", async () => {
    catalogMocks.detail.mockResolvedValue({
      packageName: "memory-plus",
      displayName: "Memory Plus",
      family: "code-plugin",
      isOfficial: false,
      categories: ["memory"],
      topics: ["retrieval"],
      versions: [{ version: "1.0.0", createdAt: 100, changelog: "", tags: ["latest"] }],
    });
    const local = inventory([], false);
    const pending = Promise.withResolvers<typeof local>();
    managementMocks.list.mockReturnValueOnce(pending.promise);
    const request = callHandler("plugins.catalog.get", {
      id: "ch_bWVtb3J5LXBsdXM",
      version: "1.0.0",
    });
    try {
      await vi.waitFor(() => expect(catalogMocks.detail).toHaveBeenCalledOnce());
      expect(managementMocks.list).toHaveBeenCalledWith(
        expect.objectContaining({ cachedCatalogOnly: true }),
      );
    } finally {
      pending.resolve(local);
    }
    const result = await request;

    expect(catalogMocks.detail).toHaveBeenCalledWith({
      packageName: "memory-plus",
      version: "1.0.0",
    });
    expect(result.response).toMatchObject({
      plugin: {
        id: "ch_bWVtb3J5LXBsdXM",
        local: { present: false, action: "unavailable" },
      },
      detail: {
        origin: "clawhub",
        packageName: "memory-plus",
        topics: ["retrieval"],
        versions: [{ version: "1.0.0" }],
      },
    });
  });

  it.each(["OPENCLAW_CLAWHUB_URL", "CLAWHUB_URL"])(
    "preserves QQ Bot discovery from the registry selected by %s",
    async (envKey) => {
      const registry = "https://registry.example.test";
      vi.stubEnv("OPENCLAW_CLAWHUB_URL", undefined);
      vi.stubEnv("CLAWHUB_URL", undefined);
      vi.stubEnv(envKey, registry);
      try {
        inventory([]);
        const retired = createRetiredQqBotDetailFixture(registry);
        const id = encodePluginDiscoveryId(retired.packageName);
        catalogMocks.browse.mockResolvedValue({ items: [retired] });
        catalogMocks.detail.mockResolvedValue(retired);
        const row = {
          id,
          catalog: { packageName: retired.packageName },
          local: { present: false, action: "install" },
        };
        expect(
          (await callHandler("plugins.catalog.browse", { query: "qqbot" })).response,
        ).toMatchObject({ items: [row] });
        expect((await callHandler("plugins.catalog.get", { id })).response).toMatchObject({
          plugin: row,
          detail: { origin: "clawhub", registry, packageName: retired.packageName },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("opens installed QQ Bot discovery using its inventory identity even when ClawHub is unavailable", async () => {
    const qqBot = {
      ...workboard,
      id: "openclaw-qqbot",
      name: "QQ Bot",
      packageName: "@tencent-connect/openclaw-qqbot",
    };
    inventory([qqBot]);
    const retired = createRetiredQqBotDetailFixture();
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", retired.registry);
    onTestFinished(() => void vi.unstubAllEnvs());
    catalogMocks.browse.mockResolvedValueOnce({ items: [retired] });
    catalogMocks.browse.mockRejectedValueOnce(new Error("service unavailable"));
    catalogMocks.detail.mockResolvedValueOnce(retired);
    const id = pluginCatalogId(qqBot);
    const row = {
      id,
      catalog: { packageName: qqBot.packageName },
      local: { action: "manage", installed: true, pluginId: qqBot.id },
    };

    expect((await callHandler("plugins.list", {})).response).toMatchObject({
      plugins: [{ id: qqBot.id, catalogId: id }],
    });
    await expectBrowse({ query: "qqbot" }, { items: [row] });
    const listingId = encodePluginDiscoveryId(retired.packageName);
    expect((await callHandler("plugins.catalog.get", { id: listingId })).response).toMatchObject({
      plugin: { ...row, id: listingId },
      detail: { origin: "local" },
    });
    await expectBrowse({ query: "qqbot" }, { items: [row], remoteError: remoteUnavailable });
    expect(await callHandler("plugins.catalog.get", { id })).toMatchObject({
      ok: true,
      response: { plugin: row, detail: { origin: "local" } },
    });
    expect(catalogMocks.detail).toHaveBeenCalledOnce();
  });

  it("keeps an explicit QQ Bot release read on ClawHub", async () => {
    inventory([]);
    const retired = createRetiredQqBotDetailFixture();
    catalogMocks.detail.mockResolvedValue(retired);
    const id = encodePluginDiscoveryId(retired.packageName);
    const result = await callHandler("plugins.catalog.get", { id, version: "2026.7.1" });
    expect(catalogMocks.detail).toHaveBeenCalledWith({
      packageName: "@openclaw/qqbot",
      version: "2026.7.1",
    });
    expect(result.response).toMatchObject({
      plugin: { id, catalog: { packageName: "@openclaw/qqbot" } },
      detail: {
        origin: "clawhub",
        packageName: "@openclaw/qqbot",
        selectedRelease: { version: "2026.7.1" },
      },
    });
  });

  it.each(["packageName", "clawhubPackage"])(
    "uses only proven ClawHub identity for offline detail: %s",
    async (identityField) => {
      const matches = identityField === "clawhubPackage";
      inventory([{ ...workboard, [identityField]: "memory-plus" }]);
      managementMocks.inspect.mockResolvedValue({
        declared: {
          tools: ["workboard_read"],
          providers: [],
          channels: [],
          mcpServers: ["workboard", "unsupported"],
          skills: ["Local planning"],
        },
        components: {
          ...emptyInstalledPluginComponents(),
          skills: ["Local planning"],
          mcpServers: ["workboard"],
        },
      });
      catalogMocks.detail.mockRejectedValue(new Error("ClawHub offline"));

      const result = await callHandler("plugins.catalog.get", {
        id: "ch_bWVtb3J5LXBsdXM",
        version: "2.0.0",
      });

      expect(result.ok).toBe(matches);
      if (matches) {
        expect(result.response).toMatchObject({
          plugin: {
            id: "ch_bWVtb3J5LXBsdXM",
            catalog: { packageName: "memory-plus" },
            local: { pluginId: "workboard", installed: true, action: "manage" },
          },
          detail: {
            origin: "local",
            packageName: "memory-plus",
            requestedVersion: "2.0.0",
            selectedRelease: null,
            downloadability: { status: "unknown" },
            remoteError: expect.stringContaining("ClawHub offline"),
            registry: expect.any(String),
            contracts: { tools: ["workboard_read"] },
            mcpServers: ["workboard"],
            skills: [{ name: "Local planning" }],
          },
        });
      } else {
        expect(result.response).toBeUndefined();
        expect(result.error).toMatchObject({ code: "UNAVAILABLE" });
        expect(managementMocks.inspect).not.toHaveBeenCalled();
      }
    },
  );

  it("rejects selecting a remote release from a local catalog identity", async () => {
    const result = await callHandler("plugins.catalog.get", {
      id: "local_d29ya2JvYXJk",
      version: "1.2.3",
    });
    expect(result).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    expect(managementMocks.list).not.toHaveBeenCalled();
  });

  it("joins filtered ClawHub summaries with bundled matches from local declarations", async () => {
    const capabilities = ["web-fetch", "web-search"];
    inventory([
      { ...memoryBundle, enabled: false },
      { ...memoryBundle, id: "fetch-only" },
    ]);
    managementMocks.metadata.mockReturnValue({
      byPluginId: new Map([
        [
          memoryBundle.id,
          { artifactContracts: { webFetchProviders: ["reader"], webSearchProviders: ["finder"] } },
        ],
        ["fetch-only", { artifactContracts: { webFetchProviders: ["reader"] } }],
      ]),
    });
    const remote = createRemotePluginCatalogFixture();
    catalogMocks.browse.mockResolvedValue({
      items: [
        { ...remote, capabilities },
        { ...remote, packageName: "server-filtered", displayName: "Published Reader" },
      ],
    });
    await expectBrowse(
      { capabilities: "web-search,unknown,web-fetch" },
      {
        items: [
          { catalog: { name: "Memory Plus" } },
          { catalog: { name: "Memory Bundle" } },
          { catalog: { name: "Published Reader" } },
        ],
      },
    );
    expect(catalogMocks.browse).toHaveBeenCalledWith(
      expect.objectContaining({ capabilities: "web-fetch,web-search" }),
    );
    expect(catalogMocks.overview).not.toHaveBeenCalled();
    catalogMocks.browse.mockResolvedValueOnce({
      items: [],
      nextCursor: "sparse",
      manualContinuation: true,
      remoteError: "Registry rate limited (resets in 9s)",
      retryAfterMs: 9000,
      capabilityFilterIncomplete: "unavailable",
    });
    await expectBrowse(
      { capabilities: "web-fetch,web-search" },
      {
        items: [{ catalog: { name: "Memory Bundle" } }],
        nextCursor: "sparse",
        manualContinuation: true,
        remoteError: expect.stringContaining("Registry rate limited (resets in 9s)"),
        retryAfterMs: 9000,
        capabilityFilterIncomplete: "unavailable",
      },
    );
  });

  it("keeps enabled Media membership through browse pages and registry failure", async () => {
    const provider = {
      id: "novita",
      name: "Novita",
      packageName: "@openclaw/novita",
      clawhubPackage: "@openclaw/novita",
      origin: "bundled",
      installed: true,
      enabled: true,
      state: "enabled",
      categories: ["models"],
      capabilityCategories: ["media"],
    };
    inventory([provider]);
    catalogMocks.browse.mockResolvedValueOnce({ items: [], nextCursor: "media-next" });
    const expectedItem = {
      catalog: { categories: ["models", "media"] },
      local: { pluginId: "novita", enabled: true, action: "manage" },
    };
    const media = { category: "media" };
    const expectedPage = { items: [expectedItem] };
    await expectBrowse(media, { ...expectedPage, nextCursor: "media-next" });
    catalogMocks.browse.mockResolvedValueOnce({
      items: [
        {
          packageName: provider.packageName,
          displayName: provider.name,
          family: "code-plugin",
          isOfficial: true,
          categories: ["models"],
          downloads: 123,
        },
      ],
    });
    await expectBrowse(
      { category: "media", cursor: "media-next" },
      {
        items: [{ ...expectedItem, catalog: { ...expectedItem.catalog, downloads: 123 } }],
      },
    );
    expect(catalogMocks.browse).toHaveBeenNthCalledWith(2, {
      query: undefined,
      intent: "all",
      category: "media",
      cursor: "media-next",
      limit: 20,
    });
    catalogMocks.browse.mockRejectedValueOnce(new Error("service unavailable"));
    await expectBrowse(media, { ...expectedPage, remoteError: remoteUnavailable });
    inventory([
      { ...provider, enabled: false, state: "disabled", capabilityCategories: undefined },
    ]);
    catalogMocks.browse.mockResolvedValueOnce({ items: [] });
    await expectBrowse(media, { items: [] });
    catalogMocks.browse.mockResolvedValueOnce({ items: [] });
    await expectBrowse(
      { category: "models" },
      {
        items: [{ catalog: { categories: ["models"] }, local: { enabled: false } }],
      },
    );
    expect(managementMocks.inspect).not.toHaveBeenCalled();
  });

  it("preserves a failed browse cursor so the same page remains retryable", async () => {
    catalogMocks.browse.mockRejectedValue(new Error("service unavailable"));
    inventory();

    const result = await callHandler("plugins.catalog.browse", {
      intent: "all",
      cursor: "page-two",
    });

    expect(result.response).toMatchObject({
      items: [],
      nextCursor: "page-two",
      remoteError: remoteUnavailable,
    });
  });

  it.each([
    { intent: "all", searchSource: undefined },
    { intent: "all", searchSource: "openclaw-control-ui" },
    { intent: "bundled", searchSource: undefined },
  ])(
    "keeps local results private in $intent search with attribution $searchSource",
    async ({ intent, searchSource }) => {
      const remote = createRemotePluginCatalogFixture();
      catalogMocks.browse.mockResolvedValue({ items: [remote] });
      inventory([memoryBundle]);

      const query = {
        query: "memory",
        intent,
        ...(searchSource ? { searchSource } : {}),
      };
      const result = await callHandler("plugins.catalog.browse", { ...query, pageSize: 25 });

      if (intent === "bundled") {
        expect(catalogMocks.browse).not.toHaveBeenCalled();
      } else {
        expect(catalogMocks.browse).toHaveBeenCalledWith({
          ...query,
          category: undefined,
          cursor: undefined,
          limit: 25,
        });
      }
      expect(result.response).toMatchObject({
        items: [
          { catalog: { name: "Memory Bundle", publishedToClawHub: false } },
          ...(intent === "bundled"
            ? []
            : [{ catalog: { name: "Memory Plus", publishedToClawHub: true } }]),
        ],
      });
    },
  );

  it("resolves and inspects an uninstalled official discovery candidate locally", async () => {
    const localOnly = {
      ...uninstalledPlugin("workboard", "Workboard"),
      packageName: "@openclaw/workboard",
      origin: "official" as const,
      categories: ["tools"],
      install: { source: "official" as const, pluginId: "workboard" },
    };
    inventory([
      localOnly,
      {
        ...uninstalledPlugin("other-plugin", "Alias collision"),
        packageName: "workboard",
      },
    ]);
    managementMocks.inspect.mockResolvedValue({
      overview: {
        capabilities: {
          channels: ["workboard-chat"],
          providers: ["workboard-models"],
          contracts: {},
        },
      },
      declared: {
        tools: ["workboard_read"],
        mcpServers: ["workboard"],
        skills: ["Workboard planning"],
      },
      components: emptyInstalledPluginComponents(),
    });

    const result = await callHandler("plugins.catalog.get", {
      id: "local_d29ya2JvYXJk",
    });

    expect(catalogMocks.detail).not.toHaveBeenCalled();
    expect(managementMocks.inspect).toHaveBeenCalledWith({
      config: {},
      pluginId: "workboard",
    });
    expect(result.response).toMatchObject({
      plugin: {
        catalog: { name: "Workboard", categories: ["tools"], official: false },
        local: {
          state: "not-installed",
          action: "install",
          install: { source: "official", pluginId: "workboard" },
        },
      },
      detail: {
        origin: "local",
        contracts: { tools: ["workboard_read"] },
        channels: ["workboard-chat"],
        providers: ["workboard-models"],
        packageName: "@openclaw/workboard",
        mcpServers: [],
        skills: [],
      },
    });
  });
});

// mock-isolation: Skill reads stay inside this RPC boundary fixture.
vi.mock("../../plugins/management-skill-read.js", () => ({
  readManagedPluginSkill: readers.installed,
}));
// mock-isolation: Catalog reads never contact ClawHub in this RPC fixture.
vi.mock("../../infra/clawhub-plugin-skills.js", () => ({
  fetchClawHubPluginSkill: readers.catalog,
}));

describe("plugin skill read Gateway boundary", () => {
  const catalogSkill = {
    source: "catalog",
    catalogId: pluginCatalogId({ id: "example", clawhubPackage: "@example/plugin" }),
    version: "1.0.0",
    skillName: "guide",
  };
  const { version: _version, ...unversionedSkill } = catalogSkill;
  it.each(["installed", "catalog"])(
    "routes %s reads through the declared owner and returns the full bundle",
    async (source) => {
      const bundle = {
        name: "guide",
        rootPath: "skills/guide",
        entryPath: "SKILL.md",
        files: [{ path: "SKILL.md", status: "ready", content: "Full instructions", sizeBytes: 17 }],
        directories: [],
        inventoryComplete: true,
      };
      readers.installed.mockResolvedValue(bundle);
      readers.catalog.mockResolvedValue(bundle);
      const result = await callHandler(
        "plugins.skills.read",
        source === "installed" ? { source, pluginId: "example", skillName: "guide" } : catalogSkill,
      );
      expect(result).toEqual({ ok: true, response: bundle, error: undefined });
      if (source === "catalog") {
        expect(readers.catalog).toHaveBeenLastCalledWith({
          packageName: "@example/plugin",
          version: "1.0.0",
          skillName: "guide",
        });
      }
    },
  );
  it.each([
    { ...catalogSkill, catalogId: "invalid" },
    unversionedSkill,
    { source: "installed", pluginId: "example", skillName: "guide", path: "/private" },
  ])("rejects invalid source/path requests", async (params) => {
    expect(await callHandler("plugins.skills.read", params)).toEqual({
      ok: false,
      response: undefined,
      error: expect.objectContaining({ code: "INVALID_REQUEST" }),
    });
  });
});
