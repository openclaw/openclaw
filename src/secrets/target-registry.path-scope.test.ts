import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import type { SecretTargetRegistryEntry } from "./target-registry-types.js";

const mocks = vi.hoisted(() => ({ metadata: vi.fn(), channel: vi.fn(), channelRecord: vi.fn() }));

// mock-isolation: Keep filesystem discovery and process-wide metadata outside this owner test.
vi.mock("../plugins/plugin-metadata-snapshot.js", () => ({
  resolvePluginMetadataSnapshot: mocks.metadata,
}));
// mock-isolation: Supply fixed contract artifacts without executing installed plugins.
vi.mock("./channel-contract-api.js", () => ({
  loadChannelSecretContractApi: mocks.channel,
  loadChannelSecretContractApiForRecord: mocks.channelRecord,
}));

function target(id: string): SecretTargetRegistryEntry {
  return {
    id,
    targetType: id,
    configFile: "openclaw.json",
    pathPattern: id,
    secretShape: "secret_input",
    expectedResolvedValue: "string",
    includeInPlan: true,
    includeInConfigure: true,
    includeInAudit: true,
  };
}
const contract = (...ids: string[]) => ({ secretTargetRegistryEntries: ids.map(target) });

function plugin(id: string, channels: string[] = []): PluginManifestRecord {
  return createPluginManifestRecordFixture({
    id,
    channels,
    origin: "config",
    rootDir: `/plugins/${id}`,
    configContracts: { secretInputs: { paths: [{ path: "token" }, { path: "token" }] } },
  });
}

let query: typeof import("./target-registry-query.js");

function expectUndiscovered(...sources: unknown[]) {
  for (const source of sources) {
    expect(source).not.toHaveBeenCalled();
  }
}

function expectPath(path: string) {
  expect(resolvePath(path.split("."))?.entry.id).toBe(path);
}

const resolvePath = (segments: string[]) => query.resolveConfigSecretTargetByPath(segments);
const resolvePlan = (type: string, pathSegments: string[]) =>
  query.resolvePlanTargetAgainstRegistry({ type, pathSegments });
const resolveCore = (configFile: "openclaw.json" | "auth-profile-store", path: string[]) =>
  query.resolveSecretPlanTargetByPathCore({ configFile, pathSegments: path });

function discover(...args: Parameters<typeof query.discoverConfigSecretTargets>) {
  return query.discoverConfigSecretTargets(...args).map(({ entry }) => entry.id);
}

function discoverSelected(...args: Parameters<typeof query.discoverConfigSecretTargetsByIds>) {
  return query.discoverConfigSecretTargetsByIds(...args).map(({ entry }) => entry.id);
}
const channelConfig = (id: string, ...fields: string[]) => ({
  channels: { [id]: Object.fromEntries(fields.map((field) => [field, "synthetic-token"])) },
});

beforeEach(async () => {
  vi.resetModules();
  mocks.metadata.mockReset().mockReturnValue({
    plugins: [
      plugin("example.plugin"),
      {
        ...plugin("web"),
        configContracts: undefined,
        contracts: { webSearchProviders: ["web"] },
        configUiHints: { "webSearch.apiKey": { sensitive: true } },
      },
      { ...plugin("owner", ["external"]), configContracts: undefined },
      plugin("other", ["external"]),
      plugin("extension", ["bundled", "empty"]),
    ],
  });
  mocks.channel.mockReset().mockImplementation(({ channelId, bundledOnly }) => {
    if (channelId === "empty") {
      return {};
    }
    if (channelId === "bundled") {
      return contract("channels.bundled.token");
    }
    if (channelId === "external" && !bundledOnly) {
      return contract("channels.external.primary");
    }
    return undefined;
  });
  const contracts: Record<string, string[]> = {
    owner: ["channels.external.primary", "plugins.entries.owner.config.extraToken"],
    other: ["channels.external.secondary"],
    extension: ["channels.bundled.extraToken", "channels.empty.extraToken"],
  };
  mocks.channelRecord
    .mockReset()
    .mockImplementation((record: PluginManifestRecord) =>
      contract(...(contracts[record.id] ?? [])),
    );
  query = await import("./target-registry-query.js");
});

describe("secret target path ownership", () => {
  it("recognizes SecretInput destinations independently of plan eligibility", () => {
    const matches = query.createConfigSecretTargetPathMatcher();
    const tokens = ["tools", "media", "models", 0, "request", "auth", "token"];
    expect(matches(tokens)).toBe(true);
    expect(matches(tokens.map(String))).toBe(false);
    expect(query.resolveConfigSecretTargetByPath(tokens.map(String), tokens)).toBeNull();
    expect(matches(["memory", "search", "remote", "headers", "Authorization"])).toBe(true);
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
    const pluginMatches = query.createConfigSecretTargetPathMatcher({
      manifestRegistry: { plugins: [plugin("example.plugin")] },
    });
    expect(pluginMatches(["plugins", "entries", "example.plugin", "config", "token"])).toBe(true);
    expect(pluginMatches(["plugins", "entries", "example.plugin", "config", "ordinary"])).toBe(
      false,
    );
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
  });

  it("retains registered sibling-reference destinations", () => {
    const entry: SecretTargetRegistryEntry = {
      ...target("channels.sibling.token"),
      secretShape: "sibling_ref",
      refPathPattern: "channels.sibling.tokenRef",
    };
    mocks.channel.mockReturnValue({ secretTargetRegistryEntries: [entry] });
    mocks.channelRecord.mockReturnValue({ secretTargetRegistryEntries: [entry] });
    const matches = query.createConfigSecretTargetPathMatcher({
      manifestRegistry: { plugins: [plugin("sibling", ["sibling"])] },
    });
    const tokens = ["channels", "sibling", "token"];
    expect(matches(tokens)).toBe(true);
    expect(matches(["channels", "sibling", "tokenRef"])).toBe(true);
    expect(query.resolveConfigSecretTargetByPath(tokens)?.refPathSegments).toEqual([
      "channels",
      "sibling",
      "tokenRef",
    ]);
  });

  it.each([false, true])("uses the selected SecretRef owner (reverse=%s)", (reverse) => {
    const selected = {
      ...plugin("override", ["override"]),
      configContracts: { secretInputs: { paths: [{ path: "selectedToken" }] } },
    };
    const shadowed = {
      ...plugin("override", ["override"]),
      origin: "bundled" as const,
      configContracts: { secretInputs: { paths: [{ path: "shadowedToken" }] } },
    };
    const plugins = reverse ? [shadowed, selected] : [selected, shadowed];
    const matches = query.createConfigSecretTargetPathMatcher({ manifestRegistry: { plugins } });
    expect(matches(["plugins", "entries", "override", "config", "selectedToken"])).toBe(true);
    expect(matches(["plugins", "entries", "override", "config", "shadowedToken"])).toBe(false);
    expect(mocks.channelRecord.mock.calls.map(([record]) => record.origin)).toEqual(["config"]);
    expectUndiscovered(mocks.metadata, mocks.channel);
  });

  it("prepares independent plugin and channel targets without process-wide discovery", () => {
    mocks.channelRecord.mockImplementation((record: PluginManifestRecord) =>
      contract(`channels.reload.${record.configContracts?.secretInputs?.paths[0]?.path}`),
    );
    const prepare = (field: string) => {
      return query.createConfigSecretTargetPathMatcher({
        manifestRegistry: {
          plugins: [
            {
              ...plugin("reload", ["reload"]),
              configContracts: { secretInputs: { paths: [{ path: field }] } },
            },
          ],
        },
      });
    };
    const before = prepare("oldToken");
    const after = prepare("newToken");
    expect(before(["gateway", "auth", "token"])).toBe(true);
    expect(after(["models", "providers", "local", "baseUrl"])).toBe(false);
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
    for (const [matches, present, absent] of [
      [before, "oldToken", "newToken"],
      [after, "newToken", "oldToken"],
      [before, "oldToken", "newToken"],
    ] as const) {
      for (const prefix of [
        ["plugins", "entries", "reload", "config"],
        ["channels", "reload"],
      ]) {
        expect(matches([...prefix, present])).toBe(true);
        expect(matches([...prefix, absent])).toBe(false);
      }
    }
    expect(mocks.channelRecord).toHaveBeenCalledTimes(2);
    expectUndiscovered(mocks.metadata, mocks.channel);
  });

  it("does not load unrelated channel contracts for a manifest SecretRef", () => {
    const matches = query.createConfigSecretTargetPathMatcher({
      manifestRegistry: {
        plugins: [plugin("selected", ["selected"]), plugin("unrelated", ["unrelated"])],
      },
    });
    expect(matches(["plugins", "entries", "selected", "config", "token"])).toBe(true);
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
    expect(matches(["plugins", "entries", "selected", "config", "missing"])).toBe(false);
    expect(mocks.channelRecord.mock.calls.map(([record]) => record.id)).toEqual(["selected"]);
    expect(matches(["plugins", "entries", "selected", "config", "missing"])).toBe(false);
    expect(mocks.channelRecord).toHaveBeenCalledTimes(1);
  });

  it("consults only the admitted owners of a shared channel", () => {
    mocks.channelRecord.mockImplementation((record: PluginManifestRecord) =>
      contract(`channels.shared.${record.id}`),
    );
    const matches = query.createConfigSecretTargetPathMatcher({
      manifestRegistry: {
        plugins: [
          plugin("first", ["shared"]),
          plugin("second", ["shared"]),
          plugin("unrelated", ["unrelated"]),
        ],
      },
    });
    expect(matches(["channels", "shared", "second"])).toBe(true);
    expect(matches(["channels", "shared", "first"])).toBe(true);
    expect(matches(["channels", "missing", "token"])).toBe(false);
    expect(mocks.channelRecord.mock.calls.map(([record]) => record.id)).toEqual([
      "first",
      "second",
    ]);
    expectUndiscovered(mocks.metadata, mocks.channel);
  });

  it.each([
    ["gateway", "mode"],
    ["models", "providers", "example", "baseUrl"],
    ["agents", "defaults", "workspace"],
    ...["identityFile", "certificateFile", "knownHostsFile"].flatMap((field) => [
      ["agents", "defaults", "sandbox", "ssh", field],
      ["agents", "entries", "worker", "sandbox", "ssh", field],
    ]),
    ["plugins", "enabled"],
    ["plugins", "entries", "example.plugin", "enabled"],
    ["gateway", "auth", "mode"],
    ["memory", "search", "remote", "headers", "Authorization"],
    ["agents", "entries", "main", "memory", "search", "remote", "headers", "Authorization"],
  ])("rejects non-secret path %j without plugin metadata", (...segments) => {
    expect(resolvePath(segments)).toBeNull();
    expect(resolvePlan("unknown", segments)).toBeNull();
    query.listSecretTargetRegistryEntries({ configPath: segments });
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
  });

  it.each(["identityData", "certificateData", "knownHostsData"])(
    "resolves SSH %s for audit, configure and migration at both scopes",
    (field) => {
      for (const prefix of ["agents.defaults", "agents.entries.*"]) {
        const type = `${prefix}.sandbox.ssh.${field}`;
        const segments = type.replace("*", "worker").split(".");
        expect(resolvePlan(type, segments)?.entry).toMatchObject({
          id: type,
          includeInAudit: true,
          includeInConfigure: true,
          includeInPlan: true,
        });
      }
      expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
    },
  );

  it("resolves core and auth-profile paths without plugin metadata", () => {
    expectPath("gateway.auth.token");
    expect(resolveCore("auth-profile-store", ["profiles", "example", "key"])?.entry).toMatchObject({
      id: "auth-profiles.api_key.key",
      targetType: "auth-profiles.api_key.key",
    });
    expectUndiscovered(mocks.metadata, mocks.channel);
    expect(resolveCore("openclaw.json", ["models", "providers", "openai", "apiKey"])).toMatchObject(
      { entry: { targetType: "models.providers.apiKey" }, providerId: "openai" },
    );
  });

  it.each(["connection", "readConnection"] as const)(
    "discovers the PostgreSQL %s target",
    (field) => {
      const connection = { source: "env" as const, provider: "default", id: "DATABASE_DSN" };
      const databaseTargetPath = `database.postgres.${field}`;
      expect(
        query
          .discoverConfigSecretTargetsByIds(
            { database: { engine: "postgres", postgres: { [field]: connection } } },
            [databaseTargetPath],
          )
          .map(({ path, value }) => ({ path, value })),
      ).toEqual([{ path: databaseTargetPath, value: connection }]);
      expect(resolveCore("openclaw.json", ["database", "postgres", field])?.entry.id).toBe(
        databaseTargetPath,
      );
    },
  );

  it("preserves dotted provider header keys during discovery", () => {
    const envRef = (id: string) => ({ source: "env" as const, provider: "default", id });
    const config = {
      models: {
        providers: {
          openai: {
            headers: { "X.Trace": envRef("TRACE_HEADER") },
            request: { headers: { "X.Request.Trace": envRef("REQUEST_TRACE_HEADER") } },
          },
        },
      },
    } as unknown as OpenClawConfig;
    expect(
      query
        .discoverConfigSecretTargetsByIds(
          config,
          new Set(["models.providers.*.headers.*", "models.providers.*.request.headers.*"]),
        )
        .map(({ path }) => path)
        .toSorted(),
    ).toEqual([
      'models.providers.openai.headers["X.Trace"]',
      'models.providers.openai.request.headers["X.Request.Trace"]',
    ]);
  });

  it("deduplicates the selected plugin's manifest targets, preserving literal IDs", () => {
    const segments = ["plugins", "entries", "example.plugin", "config", "token"];
    expect(resolvePath(segments)?.pathSegments).toEqual(segments);
    expect(
      query
        .listSecretTargetRegistryEntries({ configPath: segments })
        .filter(({ id }) => id.startsWith("plugins.entries"))
        .map(({ id }) => id),
    ).toEqual(['plugins.entries["example.plugin"].config.token']);
    expect(mocks.metadata).toHaveBeenCalledWith(
      expect.objectContaining({ pluginIds: ["example.plugin"] }),
    );
    expectUndiscovered(mocks.channel, mocks.channelRecord);
  });

  it("resolves manifest web-provider targets without unrelated channel contracts", () => {
    expectPath("plugins.entries.web.config.webSearch.apiKey");
    expect(mocks.channelRecord).toHaveBeenCalledTimes(0);
  });

  it.each([
    ["owner", "extraToken", "extraToken", false],
    ["family", "alternate", "token", true],
  ] as const)("resolves %s contract after a manifest miss", (id, field, typeField, manifest) => {
    if (manifest) {
      mocks.metadata.mockReturnValue({ plugins: [plugin(id, [id])] });
    }
    const type = `plugins.entries.${id}.config.${typeField}`;
    mocks.channelRecord.mockReturnValue({
      secretTargetRegistryEntries: [
        { ...target(`plugins.entries.${id}.config.${field}`), targetType: type },
      ],
    });
    const segments = ["plugins", "entries", id, "config", field];
    if (!manifest) {
      expect(resolvePath(segments)?.pathSegments).toEqual(segments);
    }
    expect(resolvePlan(type, segments)?.pathSegments).toEqual(segments);
    expect(mocks.channelRecord.mock.calls.map(([record]) => record.id)).toEqual([id]);
  });

  it.each([
    ["owner", "extraToken", false],
    ["owner", "extraToken", true],
    ["example.plugin", "token", false],
  ] as const)("discovers disabled %s.%s (prepared=%s)", (id, key, prepared) => {
    const config = {
      plugins: {
        enabled: false,
        entries: {
          [id]: { enabled: false, config: { [key]: "synthetic-token" } },
        },
      },
    };
    const manifestRegistry = prepared
      ? {
          plugins: [
            { ...plugin("owner", ["external"]), configContracts: undefined },
            plugin("other", ["external"]),
          ],
        }
      : undefined;
    const targets = query.discoverConfigSecretTargets(config, { manifestRegistry });
    expect(targets.map(({ pathSegments }) => pathSegments)).toEqual([
      ["plugins", "entries", id, "config", key],
    ]);
    if (id === "owner") {
      expect(targets.map(({ entry }) => entry.id)).toEqual([`plugins.entries.${id}.config.${key}`]);
      expect(mocks.channelRecord.mock.calls.map(([record]) => record.id)).toEqual([id]);
    } else {
      expectUndiscovered(mocks.channel, mocks.channelRecord);
    }
  });

  it("resolves bundled channel hits without metadata discovery", () => {
    expectPath("channels.bundled.token");
    expect(resolvePath(["channels", "bundled", "token"])?.refPathSegments).toBeUndefined();
    expectUndiscovered(mocks.metadata, mocks.channelRecord);
  });

  it("discovers selected configured channel targets without plugin metadata", () => {
    expect(discoverSelected(channelConfig("bundled", "token"), ["channels.bundled.token"])).toEqual(
      ["channels.bundled.token"],
    );
    expectUndiscovered(mocks.metadata, mocks.channelRecord);
  });

  it.each([
    ["channels.bundled.token", ["channels", "bundled", "token"]],
    ["auth-profiles.api_key.key", ["profiles", "openai:default", "key"]],
  ] as const)("resolves %s plan targets without plugin metadata", (type, segments) => {
    expect(resolvePlan(type, [...segments])?.entry.id).toBe(type);
    expectUndiscovered(mocks.metadata, mocks.channelRecord);
  });

  it("retains external targets extending bundled and empty channel contracts", () => {
    expectPath("channels.bundled.extraToken");
    expectPath("channels.empty.extraToken");
    expect(resolvePath(["channels", "bundled", "unknown"])).toBeNull();
    expect(mocks.metadata).toHaveBeenCalledTimes(1);
  });

  it("retains all external channel owners and unknown-channel misses", () => {
    expectPath("channels.external.primary");
    expect(mocks.metadata).toHaveBeenCalledTimes(0);
    expectPath("channels.external.secondary");
    expect(resolvePath(["channels", "unknown", "token"])).toBeNull();
    expect(mocks.metadata).toHaveBeenCalledTimes(1);
  });

  it("uses broader discovery when a selected target is absent from the bundled contract", () => {
    expect(
      discoverSelected(channelConfig("bundled", "extraToken"), ["channels.bundled.extraToken"]),
    ).toEqual(["channels.bundled.extraToken"]);
    expect(mocks.metadata).toHaveBeenCalledTimes(1);
  });

  it("ignores unconfigured plugin target IDs without metadata discovery", () => {
    expect(
      discoverSelected(
        { cron: { webhookToken: "synthetic-token" }, channels: {}, plugins: { entries: {} } },
        [
          "cron.webhookToken",
          "channels.external.primary",
          "plugins.entries.web.config.webSearch.apiKey",
        ],
      ),
    ).toEqual(["cron.webhookToken"]);
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
  });

  it("discovers every configured external channel owner", () => {
    expect(discover(channelConfig("external", "primary", "secondary"))).toEqual([
      "channels.external.primary",
      "channels.external.secondary",
    ]);
  });

  it("uses prepared manifests without loading contracts for absent channel subtrees", () => {
    expect(
      discover(
        { cron: { webhookToken: "synthetic-token" } },
        { manifestRegistry: { plugins: [plugin("owner", ["external"])] } },
      ),
    ).toEqual(["cron.webhookToken"]);
    expectUndiscovered(mocks.metadata, mocks.channel, mocks.channelRecord);
  });
});
