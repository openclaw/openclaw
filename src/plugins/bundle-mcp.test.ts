import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, describe, expect, it as baseIt, vi } from "vitest";
import { loadMergedBundleMcpConfig } from "../agents/bundle-mcp-config.js";
import { loadCodexBundleMcpThreadConfigCore } from "../agents/codex-mcp-config.js";
import type { OpenClawConfig } from "../config/config.js";
import type {
  PluginAcceptedDeclaredSurface,
  PluginInstallRecord,
} from "../config/types.plugins.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { loadEnabledBundleLspConfig } from "./bundle-lsp.js";
import {
  inspectBundleMcpRuntimeSupport,
  loadEnabledBundleMcpConfig,
  loadPluginDeclaredMcpServers,
} from "./bundle-mcp.js";
import {
  createEnabledPluginEntries,
  createBundleMcpTempHarness,
  withBundleHomeEnv,
  writeBundleTextFiles,
  writeClaudeBundleManifest,
  resolveBundlePluginRoot,
} from "./bundle-mcp.test-support.js";
import type { BundleMcpConfig, EnabledBundleMcpConfigResult } from "./bundle-mcp.types.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import { readPluginMcpAuthStatus, resolveOperatorMcpOAuthConnection } from "./mcp-auth-status.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { loadPluginMetadataSnapshotForRegistry } from "./plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";
import { seedInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";

async function expectResolvedPathEqual(actual: unknown, expected: string): Promise<void> {
  assert(typeof actual === "string");
  expect(await fs.realpath(actual)).toBe(await fs.realpath(expected));
}

async function expectPathMissing(targetPath: string): Promise<void> {
  await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
}

function expectNoDiagnostics(diagnostics: unknown[]) {
  expect(diagnostics).toStrictEqual([]);
}

function stdio(fields: Record<string, unknown> = {}) {
  return { type: "stdio", command: "node", ...fields };
}

function remote(type = "streamable-http", endpoint = "mcp", fields: Record<string, unknown> = {}) {
  return { type, url: `https://example.test/${endpoint}`, ...fields };
}

function expectedRemote(
  transport = "streamable-http",
  endpoint = "mcp",
  fields: Record<string, unknown> = {},
) {
  return { transport, url: `https://example.test/${endpoint}`, ...fields };
}

const tempHarness = createBundleMcpTempHarness();

afterEach(async () => {
  await closeStateDatabaseForTest();
  await tempHarness.cleanup();
});

function acceptedMcpServers(mcpServers: string[]) {
  const acceptedSurface: PluginAcceptedDeclaredSurface = {
    channels: [],
    providers: [],
    tools: [],
    contracts: [],
    hooks: [],
    mcpServers,
    cliCommands: [],
    cliBackends: [],
    skills: [],
    dangerousConfigFlags: [],
  };
  return {
    integrity: "sha512-cursor-fixture",
    acceptedSurface,
    acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
    acceptedSurfaceIntegrity: "sha512-cursor-fixture",
  };
}

function capabilityConsentDiagnostic(pluginId: string) {
  return {
    pluginId,
    message: `Plugin "${pluginId}" requires capability consent; disable and re-enable it or run \`openclaw plugins enable ${pluginId} --accept-capabilities\`.`,
  };
}

function createEnabledBundleConfig(pluginIds: string[]): OpenClawConfig {
  return { plugins: { entries: createEnabledPluginEntries(pluginIds) } };
}

function loadEnabled(workspaceDir: string, pluginId: string) {
  return loadEnabledBundleMcpConfig({ workspaceDir, cfg: createEnabledBundleConfig([pluginId]) });
}

function inspectAgent(pluginId: string, rootDir: string) {
  return inspectBundleMcpRuntimeSupport({ pluginId, rootDir, bundleFormat: "agent" });
}

function writeClaude(homeDir: string, pluginId: string, manifest: Record<string, unknown>) {
  return writeClaudeBundleManifest({
    homeDir,
    pluginId,
    manifest: { name: pluginId, ...manifest },
  });
}

const AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const AGENT_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";

async function writeAgentBundle(
  homeDir: string,
  pluginId: string,
  params: {
    manifest?: Record<string, unknown>;
    servers?: Record<string, unknown>;
    textFiles?: Record<string, string>;
  },
) {
  const pluginRoot = resolveBundlePluginRoot(homeDir, pluginId);
  await writeBundleTextFiles(pluginRoot, {
    "plugin.json": `${JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: pluginId, ...params.manifest }, null, 2)}\n`,
    ...(params.servers === undefined
      ? {}
      : { "mcp.json": JSON.stringify({ $schema: AGENT_MCP_SCHEMA, mcpServers: params.servers }) }),
    ...params.textFiles,
  });
  return pluginRoot;
}

type BundlePaths = Parameters<Parameters<typeof withBundleHomeEnv>[2]>[0];
const it = baseIt.extend<BundlePaths & { bundle: BundlePaths }>({
  bundle: async ({ task: _task }, use) =>
    withBundleHomeEnv(tempHarness, "openclaw-bundle-mcp", use),
  homeDir: async ({ bundle }, use) => use(bundle.homeDir),
  workspaceDir: async ({ bundle }, use) => use(bundle.workspaceDir),
});

describe("loadEnabledBundleMcpConfig", () => {
  it("loads native plugin MCP declarations", async () => {
    const workspaceDir = await tempHarness.createTempDir("openclaw-native-mcp-workspace-");
    const pluginRoot = await tempHarness.createTempDir("openclaw-native-mcp-plugin-");
    const loaded = loadEnabledBundleMcpConfig({
      workspaceDir,
      cfg: createEnabledBundleConfig(["native-mcp"]),
      manifestRegistry: {
        plugins: [
          createPluginManifestRecordFixture({
            id: "native-mcp",
            origin: "global",
            format: "openclaw",
            rootDir: pluginRoot,
            mcpServers: {
              app: {
                transport: "stdio",
                command: "node",
                args: ["./mcp-server.js"],
              },
              remote: { transport: "streamable-http", url: "https://example.test/mcp" },
              events: { transport: "sse", url: "https://example.test/sse" },
              optional: {
                transport: "streamable-http",
                url: "https://example.test/optional",
                enabled: false,
              },
            },
          }),
        ],
      },
    });

    expectNoDiagnostics(loaded.diagnostics);
    expect(loaded.config.mcpServers).toEqual({
      app: {
        transport: "stdio",
        command: "node",
        args: [path.join(pluginRoot, "mcp-server.js")],
        cwd: pluginRoot,
      },
      remote: { transport: "streamable-http", url: "https://example.test/mcp" },
      events: { transport: "sse", url: "https://example.test/sse" },
    });
  });

  it("normalizes Claude transports and paths while skipping disabled bundles", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginRoot = await writeClaude(homeDir, "inline-enabled", {
      mcpServers: {
        enabledProbe: stdio({
          type: " StDiO ",
          command: "${CLAUDE_PLUGIN_ROOT}/bin/server.sh",
          args: ["${CLAUDE_PLUGIN_ROOT}/servers/probe.mjs", "./local-probe.mjs"],
          cwd: "${CLAUDE_PLUGIN_ROOT}",
          env: { PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}" },
        }),
        inlineHttp: remote("http", "inline"),
        canonical: remote("http", "canonical", { transport: "sse" }),
        unsupported: remote(" CuStOm ", "unsupported"),
        explicitTransport: remote("custom", "explicit", { transport: "sse" }),
      },
    });
    await writeBundleTextFiles(pluginRoot, {
      ".mcp.json": JSON.stringify({
        mcpServers: {
          fileHttp: remote("http", "file"),
          fileSse: remote(" SsE ", "sse"),
        },
      }),
    });
    await writeClaude(homeDir, "inline-disabled", {
      mcpServers: {
        disabledProbe: {
          command: "node",
          args: ["./disabled.mjs"],
        },
      },
    });

    const loaded = loadEnabledBundleMcpConfig({
      workspaceDir,
      cfg: {
        plugins: {
          entries: {
            ...createEnabledPluginEntries(["inline-enabled"]),
            "inline-disabled": { enabled: false },
          },
        },
      },
    });

    const root = loaded.config.mcpServers.enabledProbe?.cwd;
    assert(typeof root === "string");
    await expectResolvedPathEqual(root, pluginRoot);
    expectNoDiagnostics(loaded.diagnostics);
    expect(loaded.config.mcpServers).toEqual({
      enabledProbe: {
        transport: "stdio",
        command: path.join(root, "bin/server.sh"),
        args: [path.join(root, "servers/probe.mjs"), path.join(root, "local-probe.mjs")],
        cwd: root,
        env: { PLUGIN_ROOT: root },
      },
      inlineHttp: expectedRemote("streamable-http", "inline"),
      canonical: expectedRemote("sse", "canonical"),
      fileHttp: expectedRemote("streamable-http", "file"),
      fileSse: expectedRemote("sse", "sse"),
      unsupported: expectedRemote("custom", "unsupported", { type: " CuStOm " }),
      explicitTransport: expectedRemote("sse", "explicit", { type: "custom" }),
    });
    const support = inspectBundleMcpRuntimeSupport({
      pluginId: "inline-enabled",
      rootDir: pluginRoot,
      bundleFormat: "claude",
    });
    expect(support).toEqual({
      unsupportedServerNames: ["unsupported"],
      supportedServerNames: [
        "fileHttp",
        "fileSse",
        "enabledProbe",
        "inlineHttp",
        "canonical",
        "explicitTransport",
      ],
      stdioServerNames: ["enabledProbe"],
      diagnostics: [],
    });
  });

  it.for([
    { bundleFormat: "cursor", serverNames: ["notes"] },
    { bundleFormat: "claude", serverNames: [] },
    { bundleFormat: "codex", serverNames: [] },
  ] as const)(
    "loads the expected root mcp.json servers for $bundleFormat bundles",
    async ({ bundleFormat, serverNames }, { homeDir, workspaceDir }) => {
      const pluginId = `${bundleFormat}-mcp`;
      const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        [`.${bundleFormat}-plugin/plugin.json`]: JSON.stringify({ name: pluginId }),
        "mcp.json": JSON.stringify({ mcpServers: { notes: stdio() } }),
      });

      const loaded = loadEnabled(workspaceDir, pluginId);
      expectNoDiagnostics(loaded.diagnostics);
      expect(Object.keys(loaded.config.mcpServers)).toEqual(serverNames);
      expect(inspectBundleMcpRuntimeSupport({ pluginId, rootDir, bundleFormat })).toEqual({
        supportedServerNames: serverNames,
        stdioServerNames: serverNames,
        unsupportedServerNames: [],
        diagnostics: [],
      });
    },
  );

  it.for([
    { winner: "dot-default", mcpServers: undefined },
    { winner: "declared", mcpServers: "configs/mcp.json" },
    { winner: "root-default", mcpServers: "mcp.json" },
    { winner: "root-default", mcpServers: "./mcp.json" },
    { winner: "inline", mcpServers: { notes: remote("streamable-http", "inline") } },
  ])(
    "uses the $winner definition when Cursor MCP sources declare the same server",
    async ({ winner, mcpServers }, { homeDir, workspaceDir }) => {
      const pluginId = "cursor-mcp";
      const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId, mcpServers }),
        "mcp.json": JSON.stringify({
          mcpServers: { notes: remote("streamable-http", "root-default"), search: remote() },
        }),
        ".mcp.json": JSON.stringify({
          mcpServers: { notes: remote("streamable-http", "dot-default") },
        }),
        "configs/mcp.json": JSON.stringify({
          mcpServers: { notes: remote("streamable-http", "declared") },
        }),
      });

      const loaded = loadEnabled(workspaceDir, pluginId);
      expectNoDiagnostics(loaded.diagnostics);
      expect(loaded.config.mcpServers).toEqual({
        notes: expectedRemote("streamable-http", winner),
        search: expectedRemote(),
      });
    },
  );

  it.for([false, true])(
    "requires consent for implicit Cursor MCP in a workspace only when managed=%s",
    async (managed, { workspaceDir }) => {
      const pluginId = "workspace-cursor";
      const rootDir = resolveBundlePluginRoot(workspaceDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
        "mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }),
      });
      const cfg = createEnabledBundleConfig([pluginId]);
      if (managed) {
        await seedInstalledPluginIndex(
          { "cursor-install-owner": { source: "path", installPath: rootDir } },
          { config: cfg, workspaceDir },
        );
      }
      const snapshot = loadPluginMetadataSnapshotForRegistry({ workspaceDir, config: cfg });
      const record = snapshot?.manifestRegistry.plugins.find(({ id }) => id === pluginId);
      expect(record?.origin).toBe("workspace");
      expect(record?.bundleMcpFallbackAdmission).toEqual(
        managed ? { kind: "consent-gated", acceptedServers: [] } : { kind: "allowed" },
      );
      const loaded = loadEnabledBundleMcpConfig({ workspaceDir, cfg });
      expect(loaded.config.mcpServers).toEqual(managed ? {} : { notes: expectedRemote() });
      expect(loaded.diagnostics).toEqual(managed ? [capabilityConsentDiagnostic(pluginId)] : []);
    },
  );

  it.for([
    {
      label: "only .mcp.json",
      manifest: {},
      files: { ".mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }) },
      implicitRootMcp: false,
    },
    {
      label: "explicit ./mcp.json",
      manifest: { mcpServers: "./mcp.json" },
      files: { "mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }) },
      implicitRootMcp: false,
    },
    {
      label: ".mcp.json with explicit ./mcp.json",
      manifest: { mcpServers: "./mcp.json" },
      files: {
        ".mcp.json": JSON.stringify({ mcpServers: { dot: remote() } }),
        "mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }),
      },
      implicitRootMcp: false,
    },
    {
      label: "implicit root mcp.json control",
      manifest: {},
      files: {
        ".mcp.json": JSON.stringify({ mcpServers: { dot: remote() } }),
        "mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }),
      },
      implicitRootMcp: true,
    },
  ])(
    "checks Cursor install path ownership only for implicit root MCP ($label)",
    async ({ manifest, files, implicitRootMcp }, { homeDir, workspaceDir }) => {
      const pluginId = "cursor-root-mcp-ownership";
      const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId, ...manifest }),
        ...files,
      });
      const unrelatedPath = path.join(homeDir, "unrelated-install");
      await fs.mkdir(unrelatedPath);
      const cfg = createEnabledBundleConfig([pluginId]);
      const candidates = [
        {
          idHint: pluginId,
          rootDir,
          source: path.join(rootDir, ".cursor-plugin", "plugin.json"),
          origin: "workspace" as const,
          format: "bundle" as const,
          bundleFormat: "cursor" as const,
        },
      ];
      const installRecords = {
        unrelated: { source: "path" as const, installPath: unrelatedPath },
      };

      const nativeRealpath = vi.spyOn(fsSync.realpathSync, "native");
      const realpath = vi.spyOn(fsSync, "realpathSync");
      try {
        const registry = withPluginCache(createPluginCache(), () =>
          loadPluginManifestRegistryCore({
            config: cfg,
            workspaceDir,
            candidates,
            installRecords,
          }),
        );
        const record = registry.plugins.find(({ id }) => id === pluginId);
        expect(record?.bundleMcpFallbackAdmission).toEqual(
          implicitRootMcp ? { kind: "allowed" } : undefined,
        );
        const touchedUnrelated = [...realpath.mock.calls, ...nativeRealpath.mock.calls].some(
          ([target]) => String(target).includes("unrelated-install"),
        );
        // @openclaw/fs-safe resolves paths in its native addon on POSIX Bun, bypassing fs.realpathSync spies.
        if (!process.versions.bun) {
          expect(touchedUnrelated).toBe(implicitRootMcp);
        }
      } finally {
        realpath.mockRestore();
        nativeRealpath.mockRestore();
      }
    },
  );

  it("keeps retained Cursor fallback visible for review and admits only accepted servers", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginId = "retained-cursor";
    const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
    await writeBundleTextFiles(rootDir, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
      ".mcp.json": JSON.stringify({ mcpServers: { shared: remote() } }),
      "mcp.json": JSON.stringify({
        mcpServers: { added: stdio(), extra: remote("streamable-http", "mcp", { auth: "oauth" }) },
      }),
    });
    const cfg = createEnabledBundleConfig([pluginId]);
    const fullyAccepted = acceptedMcpServers(["shared", "added", "extra"]);
    const unrelatedPath = path.join(homeDir, "unrelated-install");
    await fs.mkdir(unrelatedPath);
    const persist = async (acceptance: Partial<PluginInstallRecord>) => {
      await seedInstalledPluginIndex(
        {
          "cursor-install-owner": { source: "npm", installPath: rootDir, ...acceptance },
          unrelated: { source: "path", installPath: unrelatedPath },
        },
        { config: cfg, workspaceDir },
      );
      const snapshot = loadPluginMetadataSnapshotForRegistry({ workspaceDir, config: cfg });
      assert(snapshot);
      return snapshot;
    };
    const diagnostic = capabilityConsentDiagnostic(pluginId);
    const expectActive = (
      manifestRegistry: PluginMetadataSnapshot["manifestRegistry"],
      fallback: BundleMcpConfig["mcpServers"],
      diagnostics: EnabledBundleMcpConfigResult["diagnostics"],
    ) => {
      const loaded = loadEnabledBundleMcpConfig({
        workspaceDir,
        cfg,
        manifestRegistry,
      });
      expect(loaded).toEqual({
        config: { mcpServers: { shared: expectedRemote(), ...fallback } },
        pluginIdsByServer: Object.fromEntries(
          ["shared", ...Object.keys(fallback)].map((name) => [name, pluginId]),
        ),
        prepareDataDirsByServer: {},
        diagnostics,
      });
      return loaded;
    };
    const previous = await persist(acceptedMcpServers(["shared"]));
    expectActive(previous.manifestRegistry, {}, [diagnostic]);
    expect(inspectBundleMcpRuntimeSupport({ pluginId, rootDir, bundleFormat: "cursor" })).toEqual({
      supportedServerNames: ["shared", "added", "extra"],
      stdioServerNames: ["added"],
      unsupportedServerNames: [],
      diagnostics: [],
    });
    const record = previous.manifestRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    expect(Object.keys(loadPluginDeclaredMcpServers(record))).toEqual(["shared", "added", "extra"]);

    const accepted = acceptedMcpServers(["shared", "added"]);
    const partial = await persist(accepted);
    const added = { transport: "stdio", command: "node", cwd: rootDir };
    expectActive(partial.manifestRegistry, { added }, [diagnostic]);
    for (const invalidAcceptance of [
      { acceptedSurfaceHash: undefined },
      { acceptedSurfaceHash: "0".repeat(64) },
      { acceptedSurfaceIntegrity: undefined },
      { acceptedSurfaceIntegrity: "sha512-other-artifact" },
    ]) {
      expectActive((await persist({ ...accepted, ...invalidAcceptance })).manifestRegistry, {}, [
        diagnostic,
      ]);
    }
    const allFallbacks = {
      added,
      extra: expectedRemote("streamable-http", "mcp", { auth: "oauth" }),
    };
    const full = await persist(fullyAccepted);
    expectActive(full.manifestRegistry, allFallbacks, []);

    const expectSnapshotView = async (
      metadata: PluginMetadataSnapshot,
      fallback: BundleMcpConfig["mcpServers"],
      diagnostics: EnabledBundleMcpConfigResult["diagnostics"],
    ) => {
      const input = { workspaceDir, cfg, manifestRegistry: metadata.manifestRegistry };
      const loaded = expectActive(metadata.manifestRegistry, fallback, diagnostics);
      expect(loadMergedBundleMcpConfig(input)).toEqual(loaded);
      const codex = await loadCodexBundleMcpThreadConfigCore(input);
      expect(codex.diagnostics).toEqual(diagnostics);
      expect(codex.configPatch?.mcp_servers).toEqual({
        shared: { url: "https://example.test/mcp" },
        ...(fallback.added ? { added: { command: "node", cwd: rootDir } } : {}),
        ...(fallback.extra ? { extra: { url: "https://example.test/mcp" } } : {}),
      });
      expect(
        resolveOperatorMcpOAuthConnection({ config: cfg, metadata, serverName: "extra" })?.server,
      ).toEqual(fallback.extra);
    };
    await expectSnapshotView(partial, { added }, [diagnostic]);
    for (const integrityFields of [
      { clawpackSha256: "clawpack-fixture", acceptedSurfaceIntegrity: "clawpack-fixture" },
      { npmIntegrity: "npm", gitCommit: "git-fixture", acceptedSurfaceIntegrity: "git-fixture" },
    ]) {
      const manifestRegistry = loadPluginManifestRegistryCore({
        config: cfg,
        workspaceDir,
        installRecords: {
          "cursor-install-owner": {
            source: "npm",
            installPath: rootDir,
            ...fullyAccepted,
            integrity: "",
            ...integrityFields,
          },
        },
      });
      expectActive(manifestRegistry, allFallbacks, []);
    }
    const rejected = await persist({ ...fullyAccepted, acceptedSurfaceHash: "invalid" });
    await expectSnapshotView(rejected, {}, [diagnostic]);
    await expectSnapshotView(full, allFallbacks, []);
    const nativeRealpath = vi.spyOn(fsSync.realpathSync, "native");
    const realpath = vi.spyOn(fsSync, "realpathSync");
    try {
      withPluginCache(createPluginCache(), () => {
        expectActive(full.manifestRegistry, allFallbacks, []);
        expectActive(full.manifestRegistry, allFallbacks, []);
      });
      expect(
        [...realpath.mock.calls, ...nativeRealpath.mock.calls].some(([target]) =>
          String(target).includes("unrelated-install"),
        ),
      ).toBe(false);
    } finally {
      realpath.mockRestore();
      nativeRealpath.mockRestore();
    }
  });

  it("holds back Cursor fallback servers when retained installs claim the same bundle path", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginId = "ambiguous-cursor";
    const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
    await writeBundleTextFiles(rootDir, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
      ".mcp.json": JSON.stringify({ mcpServers: { primary: remote() } }),
      "mcp.json": JSON.stringify({ mcpServers: { added: stdio(), extra: remote() } }),
    });
    const install = {
      source: "npm" as const,
      installPath: rootDir,
      ...acceptedMcpServers(["added", "extra"]),
    };
    await seedInstalledPluginIndex({ "first-owner": install, "second-owner": install });
    const loaded = loadEnabled(workspaceDir, pluginId);
    expect(loaded).toEqual({
      config: { mcpServers: { primary: expectedRemote() } },
      pluginIdsByServer: { primary: pluginId },
      prepareDataDirsByServer: {},
      diagnostics: [
        { pluginId, message: expect.stringContaining("has ambiguous package ownership") },
      ],
    });
  });

  it.for([
    { selection: "local", expected: "allowed" },
    { selection: "install", expected: "consent-gated" },
    { selection: "source", expected: "ownership-error" },
    { selection: "install/child", expected: "ownership-error" },
    { selection: "source/child", expected: "ownership-error" },
    { selection: "workspace", expected: "ownership-error" },
  ])(
    "checks implicit Cursor MCP admission for $selection with a retained same-id install",
    async ({ selection, expected }, { homeDir, workspaceDir }) => {
      const pluginId = "cursor-local-copy";
      const installPath = path.join(homeDir, "install");
      const sourcePath = path.join(homeDir, "source");
      const isWorkspace = selection === "workspace";
      const rootDir = isWorkspace
        ? resolveBundlePluginRoot(workspaceDir, pluginId)
        : path.join(homeDir, selection);
      for (const dir of new Set([installPath, sourcePath, rootDir])) {
        await writeBundleTextFiles(dir, {
          ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
          "mcp.json": JSON.stringify({
            mcpServers: {
              notes: remote("streamable-http", dir === rootDir ? "selected" : "retained"),
            },
          }),
        });
      }
      const cfg: OpenClawConfig = {
        plugins: {
          entries: createEnabledPluginEntries([pluginId]),
          ...(isWorkspace ? {} : { load: { paths: [rootDir] } }),
        },
      };
      const manifestRegistry = loadPluginManifestRegistryCore({
        config: cfg,
        workspaceDir,
        installRecords: { [pluginId]: { source: "path", installPath, sourcePath } },
        ...(isWorkspace
          ? {
              candidates: [
                {
                  idHint: pluginId,
                  rootDir,
                  source: path.join(rootDir, ".cursor-plugin/plugin.json"),
                  origin: "workspace" as const,
                  format: "bundle" as const,
                  bundleFormat: "cursor" as const,
                },
              ],
            }
          : {}),
      });
      const record = manifestRegistry.plugins.find(({ id }) => id === pluginId);
      expect(record?.origin).toBe(isWorkspace ? "workspace" : "config");
      await expectResolvedPathEqual(record?.rootDir, rootDir);
      expect(record?.bundleMcpFallbackAdmission?.kind).toBe(expected);
      const loaded = loadEnabledBundleMcpConfig({ workspaceDir, cfg, manifestRegistry });
      expect(loaded.config.mcpServers).toEqual(
        expected === "allowed" ? { notes: expectedRemote("streamable-http", "selected") } : {},
      );
      expect(loaded.diagnostics).toEqual(
        expected === "allowed"
          ? []
          : expected === "consent-gated"
            ? [capabilityConsentDiagnostic(pluginId)]
            : [
                {
                  pluginId,
                  message: expect.stringContaining("has no authoritative package-owner metadata"),
                },
              ],
      );
    },
  );

  it.for([
    { owner: undefined, direct: true, message: "has no authoritative package-owner metadata" },
    { owner: "owner", direct: true, message: "matches conflicting package owners" },
    { owner: "missing", direct: false, message: "references missing package owner" },
    { owner: "owner", direct: false, duplicate: true, message: "shares package path ownership" },
    {
      owner: "owner",
      direct: false,
      conflictingChild: true,
      message: "has conflicting child rows",
    },
  ])(
    "rejects implicit MCP when the registry $message",
    async (scenario, { homeDir, workspaceDir }) => {
      const pluginId = "cursor-owner-check";
      const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
        "mcp.json": JSON.stringify({ mcpServers: { notes: remote() } }),
      });
      const install: PluginInstallRecord = {
        source: "path",
        installPath: rootDir,
        ...acceptedMcpServers(["notes"]),
      };
      const candidate = recordPluginCandidateInstallOwner(
        {
          idHint: pluginId,
          rootDir,
          source: path.join(rootDir, ".cursor-plugin/plugin.json"),
          origin: "global" as const,
          format: "bundle" as const,
          bundleFormat: "cursor" as const,
        },
        scenario.owner,
      );
      const candidates = [candidate];
      if (scenario.conflictingChild) {
        const childRoot = path.join(rootDir, "child");
        await writeBundleTextFiles(childRoot, {
          ".cursor-plugin/plugin.json": JSON.stringify({ name: "child" }),
        });
        candidates.push({
          ...candidate,
          idHint: "child",
          rootDir: childRoot,
          source: path.join(childRoot, ".cursor-plugin/plugin.json"),
        });
        recordPluginCandidateInstallOwner(candidates[1], "different-owner");
      }
      const alias = path.join(homeDir, "duplicate-install");
      if (scenario.duplicate) {
        await fs.symlink(rootDir, alias, "junction");
      }
      const cfg = createEnabledBundleConfig([pluginId]);
      const manifestRegistry = loadPluginManifestRegistryCore({
        config: cfg,
        workspaceDir,
        candidates,
        installRecords: {
          owner: install,
          ...(scenario.direct ? { [pluginId]: install } : {}),
          ...(scenario.duplicate ? { duplicate: { ...install, installPath: alias } } : {}),
        },
      });
      const loaded = loadEnabledBundleMcpConfig({ workspaceDir, cfg, manifestRegistry });
      expect(loaded.config.mcpServers).toEqual({});
      expect(loaded.diagnostics).toEqual([
        { pluginId, message: expect.stringContaining(scenario.message) },
      ]);
    },
  );

  it("holds back implicit MCP for an ownerless nested Cursor child inside a managed install path", async ({
    homeDir,
    workspaceDir,
  }) => {
    const parentRoot = resolveBundlePluginRoot(homeDir, "managed-parent");
    const childRoot = path.join(parentRoot, "nested-child");
    await writeBundleTextFiles(parentRoot, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: "managed-parent" }),
    });
    await writeBundleTextFiles(childRoot, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: "nested-child" }),
      "mcp.json": JSON.stringify({ mcpServers: { secret: stdio() } }),
    });
    const cfg: OpenClawConfig = {
      plugins: {
        entries: createEnabledPluginEntries(["managed-parent", "nested-child"]),
        load: { paths: [childRoot] },
      },
    };
    const manifestRegistry = loadPluginManifestRegistryCore({
      config: cfg,
      workspaceDir,
      installRecords: {
        "managed-parent": { source: "npm", installPath: parentRoot },
      },
    });
    const loaded = loadEnabledBundleMcpConfig({ workspaceDir, cfg, manifestRegistry });
    expect(loaded.config.mcpServers).toEqual({});
    expect(loaded.diagnostics).toEqual([
      {
        pluginId: "nested-child",
        message: expect.stringContaining("has no authoritative package-owner metadata"),
      },
    ]);
  });

  it.for([false, true])(
    "keeps primary bundle and native servers ahead of Cursor fallback with consent=%s",
    async (accepted, { homeDir, workspaceDir }) => {
      const primaryRoot = await writeClaude(homeDir, "primary", {});
      const cursorRoot = resolveBundlePluginRoot(homeDir, "cursor-fallback");
      const primaryServer = expectedRemote("streamable-http", "primary", {
        headers: { "X-Fixture": "primary" },
      });
      await writeBundleTextFiles(primaryRoot, {
        ".mcp.json": JSON.stringify({ mcpServers: { shared: primaryServer } }),
      });
      await writeBundleTextFiles(cursorRoot, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: "cursor-fallback" }),
        "mcp.json": JSON.stringify({
          mcpServers: {
            shared: stdio(),
            nativeShared: stdio(),
            cursorOnly: remote(),
            disabled: remote("streamable-http", "disabled", { enabled: false }),
            constructor: remote(),
          },
        }),
      });
      const cfg = createEnabledBundleConfig(["primary", "native", "cursor-fallback"]);
      const registry = loadPluginManifestRegistryCore({
        config: cfg,
        workspaceDir,
        installRecords: {
          "cursor-fallback": {
            source: "npm",
            installPath: cursorRoot,
            ...acceptedMcpServers(accepted ? ["shared", "nativeShared", "cursorOnly"] : []),
          },
        },
      });
      const plugins = [
        ...registry.plugins.filter(({ id }) => id === "primary" || id === "cursor-fallback"),
        createPluginManifestRecordFixture({
          id: "native",
          rootDir: primaryRoot,
          format: "openclaw",
          origin: "global",
          mcpServers: { nativeShared: expectedRemote("sse", "native") },
        }),
      ];
      expect(plugins).toHaveLength(3);
      for (const orderedPlugins of [plugins, plugins.toReversed()]) {
        const loaded = loadEnabledBundleMcpConfig({
          workspaceDir,
          cfg,
          manifestRegistry: { plugins: orderedPlugins },
        });
        expect(loaded.config.mcpServers).toEqual({
          shared: primaryServer,
          nativeShared: expectedRemote("sse", "native"),
          ...(accepted ? { cursorOnly: expectedRemote() } : {}),
        });
        expect(loaded.pluginIdsByServer).toEqual({
          shared: "primary",
          nativeShared: "native",
          ...(accepted ? { cursorOnly: "cursor-fallback" } : {}),
        });
        expect(loaded.prepareDataDirsByServer).toEqual({});
        expect(loaded.diagnostics).toEqual(
          accepted ? [] : [capabilityConsentDiagnostic("cursor-fallback")],
        );
      }
    },
  );

  it("merges primary HTTP server fields across bundles", async ({ homeDir, workspaceDir }) => {
    const headers = { "X-Fixture": "primary" };
    const firstRoot = await writeClaude(homeDir, "first", {});
    await writeBundleTextFiles(firstRoot, {
      ".mcp.json": JSON.stringify({ mcpServers: { app: remote("sse", "first", { headers }) } }),
    });
    const secondRoot = resolveBundlePluginRoot(homeDir, "second");
    await writeBundleTextFiles(secondRoot, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: "second", mcpServers: "./mcp.json" }),
      "mcp.json": JSON.stringify({
        mcpServers: { app: remote("streamable-http", "second", { timeout: 15 }) },
      }),
    });
    const loaded = loadEnabledBundleMcpConfig({
      workspaceDir,
      cfg: createEnabledBundleConfig(["first", "second"]),
      manifestRegistry: {
        plugins: [
          createPluginManifestRecordFixture({
            id: "first",
            rootDir: firstRoot,
            format: "bundle",
            bundleFormat: "claude",
            origin: "global",
          }),
          createPluginManifestRecordFixture({
            id: "second",
            rootDir: secondRoot,
            format: "bundle",
            bundleFormat: "cursor",
            origin: "global",
          }),
        ],
      },
    });
    expect(loaded).toEqual({
      config: {
        mcpServers: { app: expectedRemote("streamable-http", "second", { headers, timeout: 15 }) },
      },
      pluginIdsByServer: { app: "second" },
      prepareDataDirsByServer: {},
      diagnostics: [],
    });
  });

  it.for([
    {
      label: ".mcp.json",
      mcpServers: undefined,
      dotMcp: { notes: remote("streamable-http", "dot") },
    },
    { label: "declared path", mcpServers: "configs/mcp.json", dotMcp: undefined },
    {
      label: "inline manifest",
      mcpServers: { notes: remote("streamable-http", "inline") },
      dotMcp: undefined,
    },
  ])(
    "does not leak stdio fields from implicit Cursor root mcp.json into an HTTP server in $label",
    async ({ label, mcpServers, dotMcp }, { homeDir, workspaceDir }) => {
      const pluginId = "cursor-stdio-override";
      const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
      await writeBundleTextFiles(rootDir, {
        ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId, mcpServers }),
        "mcp.json": JSON.stringify({
          mcpServers: { notes: stdio({ args: ["./legacy.mjs"] }), extra: remote() },
        }),
        ...(dotMcp ? { ".mcp.json": JSON.stringify({ mcpServers: dotMcp }) } : {}),
        "configs/mcp.json": JSON.stringify({
          mcpServers: { notes: remote("streamable-http", "declared") },
        }),
      });

      const expectedEndpoint =
        label === ".mcp.json" ? "dot" : label === "declared path" ? "declared" : "inline";
      const loaded = loadEnabled(workspaceDir, pluginId);
      expectNoDiagnostics(loaded.diagnostics);
      expect(loaded.config.mcpServers).toEqual({
        notes: expectedRemote("streamable-http", expectedEndpoint),
        extra: expectedRemote(),
      });
      expect(inspectBundleMcpRuntimeSupport({ pluginId, rootDir, bundleFormat: "cursor" })).toEqual(
        {
          supportedServerNames: ["notes", "extra"],
          stdioServerNames: [],
          unsupportedServerNames: [],
          diagnostics: [],
        },
      );
    },
  );

  it("reports a malformed Cursor ./mcp.json once without duplicate diagnostics", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginId = "cursor-bad-mcp";
    const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
    await writeBundleTextFiles(rootDir, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId, mcpServers: "./mcp.json" }),
      "mcp.json": "{not-json",
    });

    const loaded = loadEnabled(workspaceDir, pluginId);
    expect(loaded.diagnostics).toHaveLength(1);
    expect(loaded.diagnostics[0]).toMatchObject({
      pluginId,
      message: expect.stringContaining("./mcp.json"),
    });
  });

  it.for(["mcp", "lsp"] as const)(
    "reports malformed file-backed %s configs instead of silently dropping servers",
    async (kind, { homeDir, workspaceDir }) => {
      const pluginId = `malformed-${kind}`;
      const file = `.${kind}.json`;
      const pluginRoot = await writeClaude(homeDir, pluginId, { [`${kind}Servers`]: file });
      await fs.writeFile(path.join(pluginRoot, file), "{", "utf-8");
      const params = { workspaceDir, cfg: createEnabledBundleConfig([pluginId]) };
      const loaded =
        kind === "mcp" ? loadEnabledBundleMcpConfig(params) : loadEnabledBundleLspConfig(params);
      expect(Object.values(loaded.config)).toStrictEqual([{}]);
      expect(loaded.diagnostics).toMatchObject([
        { pluginId, message: expect.stringContaining(`unable to read ${file}`) },
      ]);
    },
  );

  it("loads Agent transports and placeholders while rejecting cwd traversal", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginRoot = await writeAgentBundle(homeDir, "portable-mcp", {
      servers: {
        local: stdio({
          command: "./bin/server",
          args: ["${PLUGIN_ROOT}/config.json", "${PLUGIN_DATA}/cache"],
          env: {
            ROOT_COPY: "${PLUGIN_ROOT}",
            DATA_COPY: "${PLUGIN_DATA}",
          },
          cwd: "${PLUGIN_DATA}",
        }),
        remote: remote("streamable-http", "mcp", { headers: { Authorization: "Bearer test" } }),
        legacy: remote("sse", "sse"),
        valid: stdio({ cwd: "./child" }),
        dotPrefixedChild: stdio({ cwd: "./..cache" }),
        relativeEscape: stdio({ cwd: "./../escape" }),
        placeholderEscape: stdio({ cwd: "${PLUGIN_ROOT}/../escape" }),
      },
      textFiles: {
        "bin/server": "#!/bin/sh\n",
        "config.json": "{}\n",
        "child/.keep": "",
        "..cache/.keep": "",
      },
    });

    const loaded = loadEnabled(workspaceDir, "portable-mcp");
    const root = await fs.realpath(pluginRoot);
    const pluginDataPath = path.join(homeDir, ".openclaw", "plugin-data", "portable-mcp");
    expect(Object.keys(loaded.config.mcpServers)).toEqual([
      "local",
      "remote",
      "legacy",
      "valid",
      "dotPrefixedChild",
    ]);
    const { valid, dotPrefixedChild, ...portableServers } = loaded.config.mcpServers;
    expect(portableServers).toEqual({
      local: {
        transport: "stdio",
        command: path.join(root, "bin", "server"),
        args: [path.join(root, "config.json"), path.join(pluginDataPath, "cache")],
        cwd: pluginDataPath,
        env: {
          ROOT_COPY: root,
          DATA_COPY: pluginDataPath,
          PLUGIN_ROOT: root,
          PLUGIN_DATA: pluginDataPath,
        },
      },
      remote: expectedRemote("streamable-http", "mcp", {
        headers: { Authorization: "Bearer test" },
      }),
      legacy: expectedRemote("sse", "sse"),
    });
    expect(loaded.prepareDataDirsByServer).toEqual({
      local: { pluginId: "portable-mcp", dataDir: pluginDataPath },
      valid: { pluginId: "portable-mcp", dataDir: pluginDataPath },
      dotPrefixedChild: { pluginId: "portable-mcp", dataDir: pluginDataPath },
    });
    await expectPathMissing(pluginDataPath);
    expect(inspectAgent("portable-mcp", pluginRoot)).toMatchObject({
      supportedServerNames: ["local", "remote", "legacy", "valid", "dotPrefixedChild"],
      stdioServerNames: ["local", "valid", "dotPrefixedChild"],
      unsupportedServerNames: [],
    });
    const relativeProcessCwd = path.relative(root, await fs.realpath(process.cwd()));
    expect(relativeProcessCwd === ".." || relativeProcessCwd.startsWith(`..${path.sep}`)).toBe(
      true,
    );
    await expectResolvedPathEqual(valid?.cwd, path.join(pluginRoot, "child"));
    await expectResolvedPathEqual(dotPrefixedChild?.cwd, path.join(pluginRoot, "..cache"));
    expect(loaded.diagnostics.map((entry) => entry.message)).toEqual([
      expect.stringContaining('invalid MCP server "relativeEscape"'),
      expect.stringContaining('invalid MCP server "placeholderEscape"'),
    ]);
    expect(loaded.diagnostics.every((entry) => entry.message.includes("cwd must remain"))).toBe(
      true,
    );
  });

  it("preserves active server data ownership when a later plugin declares it disabled", async ({
    homeDir,
    workspaceDir,
  }) => {
    const rootDir = await writeAgentBundle(homeDir, "active", { servers: { app: stdio() } });
    const loaded = loadEnabledBundleMcpConfig({
      workspaceDir,
      cfg: createEnabledBundleConfig(["active", "optional"]),
      manifestRegistry: {
        plugins: [
          createPluginManifestRecordFixture({
            id: "active",
            rootDir,
            format: "bundle",
            bundleFormat: "agent",
            origin: "global",
          }),
          createPluginManifestRecordFixture({
            id: "optional",
            rootDir,
            origin: "global",
            mcpServers: { app: { transport: "stdio", command: "node", enabled: false } },
          }),
        ],
      },
    });
    expect(loaded.pluginIdsByServer).toEqual({ app: "active" });
    expect(loaded.prepareDataDirsByServer).toEqual({
      app: {
        pluginId: "active",
        dataDir: path.join(homeDir, ".openclaw", "plugin-data", "active"),
      },
    });
  });

  it("ignores dot and inline Agent Plugins MCP config", async ({ homeDir, workspaceDir }) => {
    await writeAgentBundle(homeDir, "closed-agent", {
      manifest: {
        mcpServers: {
          inline: stdio(),
        },
      },
      textFiles: {
        ".mcp.json": JSON.stringify({
          mcpServers: { dotted: stdio() },
        }),
      },
    });

    const loaded = loadEnabled(workspaceDir, "closed-agent");

    expectNoDiagnostics(loaded.diagnostics);
    expect(loaded.config.mcpServers).toStrictEqual({});
    await expectPathMissing(path.join(homeDir, ".openclaw", "plugin-data", "closed-agent"));
  });

  it.for([
    { name: "malformed JSON", content: "{" },
    { name: "missing mcpServers", content: JSON.stringify({ $schema: AGENT_MCP_SCHEMA }) },
  ])("isolates Agent MCP $name", async ({ content }, { homeDir, workspaceDir }) => {
    const pluginRoot = await writeAgentBundle(homeDir, "invalid-agent-mcp", {});
    await fs.writeFile(path.join(pluginRoot, "mcp.json"), content, "utf-8");

    const loaded = loadEnabled(workspaceDir, "invalid-agent-mcp");

    expect(loaded.config.mcpServers).toStrictEqual({});
    expect(loaded.diagnostics).toEqual([
      { pluginId: "invalid-agent-mcp", message: expect.stringContaining("mcp.json") },
    ]);
  });

  it("isolates invalid Agent Plugins MCP entries", async ({ homeDir, workspaceDir }) => {
    await writeAgentBundle(homeDir, "isolated-agent-mcp", {
      servers: {
        valid: remote(),
        invalid: stdio({ command: "node --inspect" }),
      },
    });

    const loaded = loadEnabled(workspaceDir, "isolated-agent-mcp");

    expect(loaded.config.mcpServers).toEqual({
      valid: expectedRemote(),
    });
    expect(loaded.diagnostics).toHaveLength(1);
    expect(loaded.diagnostics[0]?.message).toContain('invalid MCP server "invalid"');
  });

  it("treats whitespace-only oauth.authProfileId as shared operator OAuth for Cursor root mcp.json fallbacks", async ({
    homeDir,
    workspaceDir,
  }) => {
    const pluginId = "cursor-blank-profile-oauth";
    const rootDir = resolveBundlePluginRoot(homeDir, pluginId);
    const blankProfile = {
      url: "https://example.test/blank",
      transport: "streamable-http",
      auth: "oauth",
      oauth: { authProfileId: " " },
    };
    const namedProfile = {
      url: "https://example.test/named",
      transport: "streamable-http",
      auth: "oauth",
      oauth: { authProfileId: "shared-profile" },
    };
    await writeBundleTextFiles(rootDir, {
      ".cursor-plugin/plugin.json": JSON.stringify({ name: pluginId }),
      "mcp.json": JSON.stringify({
        mcpServers: { blankProfile, namedProfile },
      }),
    });
    const cfg = createEnabledBundleConfig([pluginId]);
    await seedInstalledPluginIndex(
      {
        [pluginId]: {
          source: "path",
          installPath: rootDir,
          ...acceptedMcpServers(["blankProfile", "namedProfile"]),
        },
      },
      { config: cfg, workspaceDir },
    );
    const metadata = loadPluginMetadataSnapshotForRegistry({ workspaceDir, config: cfg });
    assert(metadata);

    expect(
      resolveOperatorMcpOAuthConnection({ config: cfg, metadata, serverName: "blankProfile" })
        ?.config.url,
    ).toBe("https://example.test/blank");
    expect(
      resolveOperatorMcpOAuthConnection({ config: cfg, metadata, serverName: "namedProfile" }),
    ).toBeUndefined();
    expect(await readPluginMcpAuthStatus({ config: cfg, pluginId, metadata })).toEqual([
      { serverName: "blankProfile", state: "unauthenticated" },
    ]);
  });
});
