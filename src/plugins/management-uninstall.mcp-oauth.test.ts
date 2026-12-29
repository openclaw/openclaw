import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import {
  seedMcpOAuthStoreForTest,
  withMcpOAuthTestLease,
} from "../agents/mcp-oauth.test-support.js";
import { registerManagedRuntimeConfigWriteOwner } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { loadEnabledBundleMcpConfig, loadPluginDeclaredMcpServers } from "./bundle-mcp.js";
import { writeBundleTextFiles } from "./bundle-mcp.test-support.js";
import { resolvePluginArtifactDeclaredSurface } from "./capability-artifact.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { resolvePluginInstallDir } from "./install-paths.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "./installed-plugin-index.js";
import { uninstallManagedPlugin, uninstallPluginWithPolicy } from "./management-uninstall.js";
import {
  clearRemovedPluginMcpOAuth,
  listPluginMcpOAuthEndpoints,
  type PluginMcpOAuthEndpoint,
} from "./mcp-auth-status.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { createColdPluginFixture } from "./test-helpers/cold-plugin-fixtures.js";
import { mkdirSafeDir } from "./test-helpers/fs-fixtures.js";

const tempDirs = createTempDirTracker();
const docsUrl = "https://docs.example.test/mcp";
const alphaDocsUrl = "https://alpha-docs.example.test/mcp";
const unusedDocsUrl = "https://unused-docs.example.test/mcp";
const docsServer = { url: docsUrl, transport: "streamable-http", auth: "oauth" } as const;
const signedIn = { tokens: { access_token: "fixture-access", token_type: "Bearer" } };

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
});

afterEach(async () => {
  await closeStateDatabaseForTest();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

function writeNativeDocsPlugin(
  rootDir: string,
  pluginId: string,
  url: string,
  server: Record<string, unknown> = { ...docsServer, url },
) {
  mkdirSafeDir(rootDir);
  createColdPluginFixture({
    rootDir,
    pluginId,
    manifest: {
      providers: [],
      channels: [],
      channelConfigs: {},
      providerAuthChoices: [],
      mcpServers: { docs: server },
    },
  });
}

async function installMcpPlugin(params: {
  enabled: boolean;
  servers?: OpenClawConfig["mcp"];
  cursor?: "shared" | "only";
  cursorUrl?: string;
  cursorServer?: Record<string, unknown>;
  cursorAccept?: boolean;
  cursorMainServers?: Record<string, Record<string, unknown>>;
  workspaces?: readonly {
    id: string;
    url: string;
    server?: Record<string, unknown>;
    enabled?: boolean;
  }[];
}) {
  const root = tempDirs.make("managed-uninstall-mcp-oauth-");
  const configPath = path.join(root, "openclaw.json");
  const stateDir = path.join(root, "state");
  const extensionsDir = path.join(stateDir, "extensions");
  const pluginId = params.cursor ? "cursor-docs" : "docs-plugin";
  const pluginRoot = resolvePluginInstallDir(pluginId, extensionsDir);
  const nativeRoot = resolvePluginInstallDir("docs-plugin", extensionsDir);
  if (params.cursor !== "only") {
    writeNativeDocsPlugin(nativeRoot, "docs-plugin", docsUrl);
  }
  const workspaces = (params.workspaces ?? []).map(({ id, url, server, enabled }) => {
    const workspace = path.join(root, id);
    const workspacePluginId = `${id}-docs-plugin`;
    writeNativeDocsPlugin(
      resolvePluginInstallDir(workspacePluginId, path.join(workspace, ".openclaw", "extensions")),
      workspacePluginId,
      url,
      server,
    );
    return { id, workspace, pluginId: workspacePluginId, url, enabled };
  });
  const installRecord: PluginInstallRecord = {
    source: "path",
    sourcePath: path.join(root, "source"),
    installPath: pluginRoot,
  };
  if (params.cursor) {
    mkdirSafeDir(pluginRoot);
    await writeBundleTextFiles(pluginRoot, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
      "mcp.json": JSON.stringify({
        mcpServers: {
          docs: params.cursorServer ?? {
            type: "streamable-http",
            url: params.cursorUrl ?? docsUrl,
            auth: "oauth",
          },
        },
      }),
      ...(params.cursorMainServers
        ? { ".mcp.json": JSON.stringify({ mcpServers: params.cursorMainServers }) }
        : {}),
    });
    if (params.cursorAccept ?? params.cursor === "only") {
      const acceptedSurface = resolvePluginArtifactDeclaredSurface(pluginRoot);
      installRecord.acceptedSurface = acceptedSurface;
      installRecord.acceptedSurfaceHash = computeDeclaredSurfaceHash(acceptedSurface);
    }
  }
  const config: OpenClawConfig = {
    plugins: {
      entries: {
        ...(params.cursor === "shared" ? { "docs-plugin": { enabled: true } } : {}),
        ...Object.fromEntries(
          workspaces.map((workspace) => [
            workspace.pluginId,
            { enabled: workspace.enabled ?? true },
          ]),
        ),
        [pluginId]: { enabled: params.enabled },
      },
      load: { paths: params.cursor === "shared" ? [pluginRoot, nativeRoot] : [pluginRoot] },
    },
    ...(workspaces.length > 0
      ? {
          agents: {
            ownership: "explicit",
            entries: Object.fromEntries(workspaces.map(({ id, workspace }) => [id, { workspace }])),
          },
        }
      : {}),
    ...(params.servers ? { mcp: params.servers } : {}),
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  vi.stubEnv("OPENCLAW_HOME", path.join(root, "home"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  onTestFinished(registerManagedRuntimeConfigWriteOwner(configPath));
  await writePersistedInstalledPluginIndex(
    loadInstalledPluginIndex({
      config,
      env: process.env,
      installRecords: { [pluginId]: installRecord },
    }),
  );
  return { pluginId, pluginRoot, config, workspaces };
}

const operator = operatorMcpOAuthIdentity("docs", docsUrl);
const requester = requesterMcpOAuthIdentity("docs", docsUrl, { requesterSenderId: "alice" });
const unrelated = operatorMcpOAuthIdentity("calendar", "https://calendar.example.test/mcp");

async function uninstall(pluginId: string, caller: "management" | "cli", keepFiles?: boolean) {
  if (caller === "cli") {
    expect((await uninstallPluginWithPolicy({ pluginId, caller, keepFiles })).ok).toBe(true);
  } else {
    await uninstallManagedPlugin({ pluginId, keepFiles });
  }
}

it.each([
  { caller: "management", enabled: true },
  { caller: "management", enabled: false },
  { caller: "cli", enabled: true },
] as const)(
  "removes the plugin's saved MCP sign-ins on $caller uninstall (enabled: $enabled)",
  async ({ caller, enabled }) => {
    const { pluginId } = await installMcpPlugin({ enabled });
    for (const identity of [operator, requester, unrelated]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toBeUndefined();
    expect((await readMcpOAuthStore(requester.storeKey)).tokens).toBeUndefined();
    expect((await readMcpOAuthStore(unrelated.storeKey)).tokens).toEqual(signedIn.tokens);
  },
);

it.each(["management", "cli"] as const)(
  "keeps both sign-ins on %s uninstall of a shadowed Cursor bundle without consent",
  async (caller) => {
    const { pluginId, config } = await installMcpPlugin({ enabled: true, cursor: "shared" });
    expect(loadEnabledBundleMcpConfig({ workspaceDir: "", cfg: config }).pluginIdsByServer).toEqual(
      {
        docs: "docs-plugin",
      },
    );
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toEqual(signedIn.tokens);
    expect((await readMcpOAuthStore(requester.storeKey)).tokens).toEqual(signedIn.tokens);
  },
);

it.each(["management", "cli"] as const)(
  "keeps both sign-ins on %s uninstall of a Cursor bundle with an unaccepted root mcp.json fallback",
  async (caller) => {
    const { pluginId, config, workspaces } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorAccept: false,
      workspaces: [{ id: "disabled-survivor", url: docsUrl, enabled: false }],
    });
    const [survivor] = workspaces;
    assert(survivor);
    expect(
      loadEnabledBundleMcpConfig({ workspaceDir: survivor.workspace, cfg: config })
        .pluginIdsByServer,
    ).toEqual({});
    const snapshot = loadPluginMetadataSnapshot({ config, allowCurrent: false });
    const record = snapshot.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(record.bundleMcpFallbackAdmission).toEqual({
      kind: "consent-gated",
      acceptedServers: [],
    });
    expect(loadPluginDeclaredMcpServers(record).docs).toMatchObject({ url: docsUrl });
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    for (const identity of [operator, requester]) {
      expect(await readMcpOAuthStore(identity.storeKey)).toEqual(signedIn);
    }
  },
);

it.each(["management", "cli"] as const)(
  "clears only the operator sign-in on %s uninstall of a Cursor bundle with an accepted root mcp.json fallback",
  async (caller) => {
    const { pluginId, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorAccept: true,
      workspaces: [{ id: "disabled-survivor", url: docsUrl, enabled: false }],
    });
    const snapshot = loadPluginMetadataSnapshot({ config, allowCurrent: false });
    const record = snapshot.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(record.bundleMcpFallbackAdmission).toEqual({
      kind: "consent-gated",
      acceptedServers: ["docs"],
    });
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toBeUndefined();
    expect(await readMcpOAuthStore(requester.storeKey)).toEqual(signedIn);
  },
);

it.each(
  (
    [
      {
        label: "static headers without oauth",
        server: {
          type: "streamable-http",
          url: docsUrl,
          headers: { Authorization: "Bearer static-token" },
        },
        endpoints: [],
        keepOperator: true,
        keepRequester: true,
      },
      {
        label: "oauth with a named authProfileId",
        server: {
          type: "streamable-http",
          url: docsUrl,
          auth: "oauth",
          oauth: { authProfileId: "shared-profile" },
        },
        endpoints: [],
        keepOperator: true,
        keepRequester: true,
      },
      {
        label: "disabled oauth",
        server: { type: "streamable-http", url: docsUrl, auth: "oauth", enabled: false },
        endpoints: [],
        keepOperator: true,
        keepRequester: true,
      },
      {
        label: "shared oauth without authProfileId",
        server: { type: "streamable-http", url: docsUrl, auth: "oauth" },
        endpoints: [{ serverName: "docs", url: docsUrl, scope: "shared" }],
        keepOperator: false,
        keepRequester: true,
      },
      {
        label: "shared oauth with whitespace-only authProfileId",
        server: {
          type: "streamable-http",
          url: docsUrl,
          auth: "oauth",
          oauth: { authProfileId: " " },
        },
        endpoints: [{ serverName: "docs", url: docsUrl, scope: "shared" }],
        keepOperator: false,
        keepRequester: true,
      },
      {
        label: "per-requester oauth",
        server: {
          type: "streamable-http",
          url: docsUrl,
          auth: "oauth",
          oauth: { identity: "per-requester" },
        },
        endpoints: [{ serverName: "docs", url: docsUrl, scope: "per-requester" }],
        keepOperator: true,
        keepRequester: false,
      },
    ] satisfies {
      label: string;
      server: Record<string, unknown>;
      endpoints: PluginMcpOAuthEndpoint[];
      keepOperator: boolean;
      keepRequester: boolean;
    }[]
  ).flatMap((scenario) =>
    (["management", "cli"] as const).map((caller) => ({
      caller,
      label: scenario.label,
      server: scenario.server,
      endpoints: scenario.endpoints,
      keepOperator: scenario.keepOperator,
      keepRequester: scenario.keepRequester,
    })),
  ),
)(
  "checks admitted Cursor root mcp.json fallback sign-ins on $caller uninstall ($label)",
  async ({ caller, server, endpoints, keepOperator, keepRequester }) => {
    const { pluginId, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorAccept: true,
      cursorServer: server,
      workspaces: [{ id: "disabled-survivor", url: docsUrl, enabled: false }],
    });
    const snapshot = loadPluginMetadataSnapshot({ config, allowCurrent: false });
    const record = snapshot.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(record.bundleMcpFallbackAdmission).toEqual({
      kind: "consent-gated",
      acceptedServers: ["docs"],
    });
    expect(listPluginMcpOAuthEndpoints([record])).toStrictEqual(endpoints);
    for (const identity of [operator, requester, unrelated]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toEqual(
      keepOperator ? signedIn.tokens : undefined,
    );
    expect((await readMcpOAuthStore(requester.storeKey)).tokens).toEqual(
      keepRequester ? signedIn.tokens : undefined,
    );
    expect((await readMcpOAuthStore(unrelated.storeKey)).tokens).toEqual(signedIn.tokens);
  },
);

it.each(["management", "cli"] as const)(
  "clears both sign-ins on %s uninstall of an explicit Cursor .mcp.json main declaration",
  async (caller) => {
    const { pluginId, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorAccept: false,
      cursorMainServers: {
        docs: { type: "streamable-http", url: docsUrl, auth: "oauth" },
      },
      workspaces: [{ id: "disabled-survivor", url: docsUrl, enabled: false }],
    });
    const snapshot = loadPluginMetadataSnapshot({ config, allowCurrent: false });
    const record = snapshot.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(listPluginMcpOAuthEndpoints([record])).toStrictEqual([
      { serverName: "docs", url: docsUrl },
    ]);
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    for (const identity of [operator, requester]) {
      expect((await readMcpOAuthStore(identity.storeKey)).tokens).toBeUndefined();
    }
  },
);

it.each(["management", "cli"] as const)(
  "clears only the .mcp.json main endpoint on %s uninstall of a mixed Cursor bundle without consent",
  async (caller) => {
    const calendarUrl = "https://calendar.example.test/mcp";
    const { pluginId, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorAccept: false,
      cursorMainServers: {
        calendar: { type: "streamable-http", url: calendarUrl, auth: "oauth" },
      },
    });
    const snapshot = loadPluginMetadataSnapshot({ config, allowCurrent: false });
    const record = snapshot.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(record.bundleMcpFallbackAdmission).toEqual({
      kind: "consent-gated",
      acceptedServers: [],
    });
    expect(Object.keys(loadPluginDeclaredMcpServers(record)).toSorted()).toEqual([
      "calendar",
      "docs",
    ]);
    const calendarRequester = requesterMcpOAuthIdentity("calendar", calendarUrl, {
      requesterSenderId: "alice",
    });
    for (const identity of [unrelated, calendarRequester, operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    for (const identity of [unrelated, calendarRequester]) {
      expect((await readMcpOAuthStore(identity.storeKey)).tokens).toBeUndefined();
    }
    for (const identity of [operator, requester]) {
      expect(await readMcpOAuthStore(identity.storeKey)).toEqual(signedIn);
    }
  },
);

it.each(["management", "cli"] as const)(
  "clears only the operator sign-in on %s uninstall of the sole Cursor provider with keep-files",
  async (caller) => {
    const { pluginId, pluginRoot, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
    });
    expect(loadEnabledBundleMcpConfig({ workspaceDir: "", cfg: config }).pluginIdsByServer).toEqual(
      {
        docs: pluginId,
      },
    );
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller, true);

    expect(fs.existsSync(path.join(pluginRoot, "mcp.json"))).toBe(true);
    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toBeUndefined();
    expect(await readMcpOAuthStore(requester.storeKey)).toEqual(signedIn);
  },
);

const alpha = { id: "alpha", url: alphaDocsUrl };
const beta = { id: "beta", url: docsUrl };

it.each([
  { caller: "management", first: alpha, second: beta, url: docsUrl },
  { caller: "management", first: beta, second: alpha, url: docsUrl },
  { caller: "cli", first: alpha, second: beta, url: docsUrl },
  { caller: "cli", first: beta, second: alpha, url: docsUrl },
  { caller: "management", first: alpha, second: beta, url: unusedDocsUrl },
  { caller: "cli", first: beta, second: alpha, url: unusedDocsUrl },
] as const)(
  "checks sign-ins for $url on $caller uninstall with $first.id before $second.id",
  async ({ caller, first, second, url }) => {
    const { pluginId, pluginRoot, config, workspaces } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorUrl: url,
      workspaces: [first, second],
    });
    for (const workspace of workspaces) {
      const loaded = loadEnabledBundleMcpConfig({ workspaceDir: workspace.workspace, cfg: config });
      expect(loaded.pluginIdsByServer).toEqual({ docs: workspace.pluginId });
      expect(loaded.config.mcpServers.docs?.url).toBe(workspace.url);
    }
    const cleared = { credentialState: "cleared" };
    const unusedOperator = url === unusedDocsUrl ? cleared : signedIn;
    const credentials = [
      { identity: operator, remaining: signedIn },
      { identity: requester, remaining: signedIn },
      { identity: operatorMcpOAuthIdentity("docs", alphaDocsUrl), remaining: signedIn },
      {
        identity: requesterMcpOAuthIdentity("docs", alphaDocsUrl, { requesterSenderId: "alice" }),
        remaining: signedIn,
      },
      {
        identity: operatorMcpOAuthIdentity("docs", unusedDocsUrl),
        remaining: unusedOperator,
      },
      {
        identity: requesterMcpOAuthIdentity("docs", unusedDocsUrl, { requesterSenderId: "alice" }),
        remaining: signedIn,
      },
    ];
    for (const { identity } of credentials) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect(fs.existsSync(path.join(pluginRoot, "mcp.json"))).toBe(false);
    for (const { identity, remaining } of credentials) {
      expect(await readMcpOAuthStore(identity.storeKey)).toEqual(remaining);
    }
  },
);

it("keeps sign-ins when uninstall authority ends while cleanup waits for the credential", async () => {
  await installMcpPlugin({ enabled: true });
  seedMcpOAuthStoreForTest(operator.storeKey, signedIn);
  let revoked = false;
  const assertCurrent = () => {
    if (revoked) {
      throw new Error("uninstall authority ended");
    }
  };
  const held = createDeferred();
  const released = createDeferred();
  const holder = withMcpOAuthTestLease(operator.storeKey, async () => {
    held.resolve();
    await released.promise;
  });
  await held.promise;
  const cleanup = clearRemovedPluginMcpOAuth({
    endpoints: [{ serverName: "docs", url: docsUrl }],
    config: {},
    assertCurrent,
  });
  const rejected = expect(cleanup).rejects.toThrow("uninstall authority ended");
  revoked = true;
  released.resolve();
  await holder;

  await rejected;
  expect((await readMcpOAuthStore(operator.storeKey)).tokens).toEqual(signedIn.tokens);
});

it.each([
  { caller: "management", enabled: true },
  { caller: "management", enabled: false },
  { caller: "cli", enabled: false },
] as const)(
  "keeps both sign-ins on $caller uninstall with a configured server (enabled: $enabled)",
  async ({ caller, enabled }) => {
    const { pluginId } = await installMcpPlugin({
      enabled: true,
      servers: { servers: { docs: enabled ? docsServer : { ...docsServer, enabled: false } } },
    });
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    for (const identity of [operator, requester]) {
      expect(await readMcpOAuthStore(identity.storeKey)).toEqual(signedIn);
    }
  },
);

it.each(["management", "cli"] as const)(
  "keeps the sign-in on %s uninstall of an accepted Cursor fallback replaced by an explicit server at another URL",
  async (caller) => {
    const { pluginId, config } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      servers: { servers: { docs: { url: alphaDocsUrl, transport: "streamable-http" } } },
    });
    expect(loadEnabledBundleMcpConfig({ workspaceDir: "", cfg: config }).pluginIdsByServer).toEqual(
      {
        docs: pluginId,
      },
    );
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    for (const identity of [operator, requester]) {
      expect(await readMcpOAuthStore(identity.storeKey)).toEqual(signedIn);
    }
  },
);

it.each(
  [
    {
      label: "static headers without oauth",
      servers: [
        {
          url: docsUrl,
          transport: "streamable-http",
          headers: { Authorization: "Bearer static-token" },
        },
      ],
      keepOperator: false,
      keepRequester: false,
    },
    {
      label: "oauth with authProfileId",
      servers: [{ ...docsServer, oauth: { authProfileId: "shared-profile" } }],
      keepOperator: false,
      keepRequester: false,
    },
    {
      label: "shared oauth with whitespace-only authProfileId",
      servers: [{ ...docsServer, oauth: { authProfileId: " " } }],
      keepOperator: true,
      keepRequester: false,
    },
    {
      label: "disabled oauth",
      servers: [{ ...docsServer, enabled: false }],
      keepOperator: false,
      keepRequester: false,
    },
    {
      label: "shared oauth without authProfileId",
      servers: [{ ...docsServer }],
      keepOperator: true,
      keepRequester: false,
    },
    {
      label: "per-requester oauth without authProfileId",
      servers: [{ ...docsServer, oauth: { identity: "per-requester" } }],
      keepOperator: false,
      keepRequester: true,
    },
    {
      label: "per-requester oauth with whitespace-only authProfileId",
      servers: [{ ...docsServer, oauth: { identity: "per-requester", authProfileId: " " } }],
      keepOperator: false,
      keepRequester: true,
    },
    {
      label: "shared and per-requester oauth in different workspaces",
      servers: [{ ...docsServer }, { ...docsServer, oauth: { identity: "per-requester" } }],
      keepOperator: true,
      keepRequester: true,
    },
  ].flatMap((scenario) =>
    (["management", "cli"] as const).map((caller) => ({
      caller,
      label: scenario.label,
      servers: scenario.servers,
      keepOperator: scenario.keepOperator,
      keepRequester: scenario.keepRequester,
    })),
  ),
)(
  "checks surviving workspace server auth on $caller uninstall ($label)",
  async ({ caller, servers, keepOperator, keepRequester }) => {
    const { pluginId, config, workspaces } = await installMcpPlugin({
      enabled: true,
      cursor: "only",
      cursorMainServers: {
        docs: { type: "streamable-http", url: docsUrl, auth: "oauth" },
      },
      workspaces: servers.map((server, index) => ({
        id: `survivor-${index}`,
        url: docsUrl,
        server,
      })),
    });
    for (const [index, survivor] of workspaces.entries()) {
      const server = servers[index];
      assert(server);
      const loaded = loadEnabledBundleMcpConfig({
        workspaceDir: survivor.workspace,
        cfg: config,
      });
      expect(loaded.pluginIdsByServer).toEqual({
        docs: "enabled" in server && !server.enabled ? pluginId : survivor.pluginId,
      });
    }
    for (const identity of [operator, requester, unrelated]) {
      seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
    }

    await uninstall(pluginId, caller);

    expect((await readMcpOAuthStore(operator.storeKey)).tokens).toEqual(
      keepOperator ? signedIn.tokens : undefined,
    );
    expect((await readMcpOAuthStore(requester.storeKey)).tokens).toEqual(
      keepRequester ? signedIn.tokens : undefined,
    );
    expect((await readMcpOAuthStore(unrelated.storeKey)).tokens).toEqual(signedIn.tokens);
  },
);
