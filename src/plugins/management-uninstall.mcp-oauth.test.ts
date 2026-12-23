import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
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
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { loadEnabledBundleMcpConfig } from "./bundle-mcp.js";
import { writeBundleTextFiles } from "./bundle-mcp.test-support.js";
import { resolvePluginArtifactDeclaredSurface } from "./capability-artifact.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { resolvePluginInstallDir } from "./install-paths.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "./installed-plugin-index.js";
import { uninstallManagedPlugin, uninstallPluginWithPolicy } from "./management-uninstall.js";
import { clearRemovedPluginMcpOAuth } from "./mcp-auth-status.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { createColdPluginFixture } from "./test-helpers/cold-plugin-fixtures.js";
import { mkdirSafeDir } from "./test-helpers/fs-fixtures.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const docsUrl = "https://docs.example.test/mcp";
const docsServer = { url: docsUrl, transport: "streamable-http", auth: "oauth" } as const;
const signedIn = { tokens: { access_token: "fixture-access", token_type: "Bearer" } };

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
});

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

async function installMcpPlugin(params: {
  enabled: boolean;
  servers?: OpenClawConfig["mcp"];
  cursor?: "shared" | "only" | "workspace-shared";
}) {
  const root = tempDirs.make("managed-uninstall-mcp-oauth-");
  const configPath = path.join(root, "openclaw.json");
  const stateDir = path.join(root, "state");
  const extensionsDir = path.join(stateDir, "extensions");
  const pluginId = params.cursor ? "cursor-docs" : "docs-plugin";
  const pluginRoot = resolvePluginInstallDir(pluginId, extensionsDir);
  const workspaceShared = params.cursor === "workspace-shared";
  const betaWorkspace = path.join(root, "beta");
  const nativeRoot = resolvePluginInstallDir(
    "docs-plugin",
    workspaceShared ? path.join(betaWorkspace, ".openclaw", "extensions") : extensionsDir,
  );
  if (params.cursor !== "only") {
    mkdirSafeDir(nativeRoot);
    createColdPluginFixture({
      rootDir: nativeRoot,
      pluginId: "docs-plugin",
      manifest: {
        providers: [],
        channels: [],
        channelConfigs: {},
        providerAuthChoices: [],
        mcpServers: { docs: docsServer },
      },
    });
  }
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
        mcpServers: { docs: { type: "streamable-http", url: docsUrl, auth: "oauth" } },
      }),
    });
    if (params.cursor === "only") {
      const acceptedSurface = resolvePluginArtifactDeclaredSurface(pluginRoot);
      installRecord.acceptedSurface = acceptedSurface;
      installRecord.acceptedSurfaceHash = computeDeclaredSurfaceHash(acceptedSurface);
    }
  }
  const config: OpenClawConfig = {
    plugins: {
      entries: {
        ...(params.cursor === "shared" || workspaceShared
          ? { "docs-plugin": { enabled: true } }
          : {}),
        [pluginId]: { enabled: params.enabled },
      },
      load: { paths: params.cursor === "shared" ? [pluginRoot, nativeRoot] : [pluginRoot] },
    },
    ...(workspaceShared
      ? {
          agents: {
            ownership: "explicit",
            entries: {
              alpha: { workspace: path.join(root, "alpha") },
              beta: { workspace: betaWorkspace },
            },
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
  return { pluginId, pluginRoot, config };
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

    for (const identity of [operator, requester]) {
      expect((await readMcpOAuthStore(identity.storeKey)).tokens).toEqual(signedIn.tokens);
    }
  },
);

it.each(["management", "cli"] as const)(
  "clears both sign-ins on %s uninstall of the sole Cursor provider with keep-files",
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
    for (const identity of [operator, requester]) {
      expect((await readMcpOAuthStore(identity.storeKey)).tokens).toBeUndefined();
    }
  },
);

it("keeps both sign-ins on CLI uninstall when another agent workspace uses the endpoint", async () => {
  const { pluginId, pluginRoot } = await installMcpPlugin({
    enabled: true,
    cursor: "workspace-shared",
  });
  for (const identity of [operator, requester]) {
    seedMcpOAuthStoreForTest(identity.storeKey, signedIn);
  }

  await uninstall(pluginId, "cli");

  expect(fs.existsSync(path.join(pluginRoot, "mcp.json"))).toBe(false);
  for (const identity of [operator, requester]) {
    expect((await readMcpOAuthStore(identity.storeKey)).tokens).toEqual(signedIn.tokens);
  }
});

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

it("keeps sign-ins that a configured server with the same endpoint still uses", async () => {
  const { pluginId } = await installMcpPlugin({
    enabled: true,
    servers: { servers: { docs: docsServer } },
  });
  seedMcpOAuthStoreForTest(operator.storeKey, signedIn);

  await uninstallManagedPlugin({ pluginId });

  expect((await readMcpOAuthStore(operator.storeKey)).tokens).toEqual(signedIn.tokens);
});
