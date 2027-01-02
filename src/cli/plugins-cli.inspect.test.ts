import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { enableConsoleCapture } from "../logging/console.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { loggingState } from "../logging/state.js";
import {
  captureConsoleSnapshot,
  restoreConsoleSnapshot,
} from "../logging/test-helpers/console-snapshot.js";
import { recordInstalledPluginIndexInstallOwner } from "../plugins/installed-plugin-index-install-owner.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginInspectReport } from "../plugins/status.js";
import { createPluginRecord } from "../plugins/status.test-fixtures.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  withPluginDiagnosticsReportForInspectionMock as withDiagnostics,
  buildAllPluginInspectReportsMock as inspectAll,
  buildPluginDiagnosticsReportMock as diagnostics,
  buildPluginInspectReportMock as inspectOne,
  buildPluginSnapshotReportMock as snapshot,
  loadPluginMetadataSnapshotMock,
  expectNoPluginCliCalls as expectNoCalls,
  pluginsCliRuntimeLogs as logs,
  resetPluginsCliTestState,
  resolvePluginLifecycleGatewayMock,
  runPluginsCommand,
  runPluginCli as plugins,
  runtimeErrors,
  setInstalledPluginIndexInstallRecords,
} from "./plugins-cli-test-helpers.js";

function createInspectReport(
  overrides: Partial<PluginInspectReport> & Pick<PluginInspectReport, "plugin">,
): PluginInspectReport {
  return {
    shape: "non-capability",
    capabilityMode: "none",
    capabilityCount: 0,
    capabilities: [],
    typedHooks: [],
    customHooks: [],
    blockedHooks: [],
    tools: [],
    commands: [],
    cliCommands: [],
    services: [],
    gatewayDiscoveryServices: [],
    gatewayMethods: [],
    mcpServers: [],
    lspServers: [],
    httpRouteCount: 0,
    bundleCapabilities: [],
    diagnostics: [],
    policy: { allowedModels: [], hasAllowedModelsConfig: false },
    compatibility: [],
    ...overrides,
  };
}

function mockInspection(
  plugin: PluginInspectReport["plugin"],
  overrides: Partial<PluginInspectReport> = {},
  allPlugins = [plugin],
) {
  const inspect = createInspectReport({ plugin, ...overrides });
  const report = {
    ...createEmptyPluginRegistry(),
    workspaceScope: "omitted" as const,
    plugins: allPlugins,
  };
  snapshot.mockReturnValue(report);
  inspectOne.mockReturnValue(inspect);
  inspectAll.mockReturnValue([inspect]);
}

function shadowMessage(source: string) {
  return (
    "duplicate plugin id resolved by explicit config-selected plugin; " +
    `global plugin will be overridden by config plugin (${source})`
  );
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const originalExitCode = process.exitCode;
const inspectHome = path.resolve(path.sep, "tmp", "p-home");

describe("plugins cli inspect", () => {
  beforeEach(() => {
    resetPluginsCliTestState();
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  it.each([false, true])("distinguishes CLI loading from Gateway state (all: %s)", async (all) => {
    const plugin = createPluginRecord({
      id: "cli-only",
      status: "loaded",
      description: "Plugin description",
    });
    mockInspection(plugin);
    const query = vi.fn().mockResolvedValue({
      plugins: [{ id: plugin.id, runtime: { state: "unloaded" } }],
    });
    resolvePluginLifecycleGatewayMock.mockResolvedValue(query);
    const selector = all ? "--all" : plugin.id;
    await plugins("inspect", selector, "--runtime", "--json");
    const result = JSON.parse(logs.at(-1) ?? "null");
    expect(all ? result[0] : result).toMatchObject({
      inspectionScope: "cli",
      plugin: { status: "loaded", description: "Plugin description" },
      gatewayRuntime: { state: "unloaded" },
    });
    await plugins("inspect", selector, "--runtime");
    const output = stripVTControlCharacters(logs.at(-1) ?? "");
    expect(output).toContain("CLI status");
    expect(output).toContain("Gateway");
    expect(output).toContain("unloaded");

    query.mockRejectedValue(new Error("Gateway unavailable"));
    await plugins("inspect", selector, "--runtime", "--json");
    const unavailable = JSON.parse(logs.at(-1) ?? "null");
    expect((all ? unavailable[0] : unavailable).gatewayRuntime).toBeNull();
  });

  it("shows the Gateway's loaded version when it differs from the saved install", async () => {
    mockInspection(
      createPluginRecord({ id: "kept-old", version: "0.14.0", packageVersion: "0.13.0" }),
    );
    const query = vi.fn().mockResolvedValue({
      plugins: [{ id: "kept-old", runtime: { state: "active", version: "0.14.0" } }],
    });
    resolvePluginLifecycleGatewayMock.mockResolvedValue(query);
    await plugins("inspect", "kept-old", "--runtime");
    expect(query).toHaveBeenCalledWith("plugins.list", { runtimeVersion: true });
    const output = stripVTControlCharacters(logs.at(-1) ?? "");
    expect(output).toContain("Version: 0.13.0");
    expect(output).toContain("Gateway version: 0.14.0");
    expect(output).toContain("Update not active");
  });

  it("preserves the runtime inspection in the file and JSON, and masks the complete console report", async () => {
    const secret = "abc\u2028de99";
    registerSecretValueForRedaction(secret);
    onTestFinished(resetSecretRedactionRegistryForTest);
    const error = "load\u2028step\u2029failed abc\u001b[1m\u2028de99\u001b[0m";
    mockInspection(createPluginRecord({ id: "broken", status: "error", error }));
    await plugins("inspect", "broken", "--runtime", "--json");
    expect(JSON.parse(logs.at(-1) ?? "null").plugin.error).toBe(error);

    const file = path.join(tempDirs.make("plugin-report-log-"), "report.jsonl");
    const original = captureConsoleSnapshot();
    const { consolePatched, rawConsole, forceConsoleToStderr, consoleTimestampPrefix } =
      loggingState;
    const sink = vi.fn();
    onTestFinished(() => {
      restoreConsoleSnapshot(original);
      Object.assign(loggingState, {
        consolePatched,
        rawConsole,
        forceConsoleToStderr,
        consoleTimestampPrefix,
      });
      setLoggerOverride(null);
    });
    console.log = sink;
    Object.assign(loggingState, {
      consolePatched: false,
      forceConsoleToStderr: false,
      consoleTimestampPrefix: false,
    });
    setLoggerOverride({ level: "info", file, consoleStyle: "compact" });
    enableConsoleCapture();
    const { defaultRuntime } = await import("../runtime.js");
    vi.mocked(defaultRuntime.log).mockImplementationOnce((...args) => console.log(...args));
    await plugins("inspect", "broken", "--runtime");
    await flushLogger();
    const reports = fs
      .readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .flatMap((line) => {
        const text: unknown = JSON.parse(line)["0"];
        return typeof text === "string" && stripVTControlCharacters(text).includes("Error: load")
          ? [text]
          : [];
      });
    expect(reports).toHaveLength(1);
    const raw = expectDefined(reports[0], "captured plugin inspection");
    expect(stripVTControlCharacters(raw)).toContain(`Error: load\u2028step\u2029failed ${secret}`);
    expect(sink).toHaveBeenCalledWith(raw.replace(secret, "***").replace(/[\u2028\u2029]/gu, " "));
  });

  it("reports a missing runtime inspection as JSON failure", async () => {
    const plugin = createPluginRecord({ id: "owned-inspect" });
    mockInspection(plugin);
    inspectOne.mockReturnValue(null);
    await expect(plugins("inspect", plugin.id, "--runtime", "--json")).rejects.toThrow(
      "__exit__:1",
    );
    expect(withDiagnostics).toHaveBeenCalledOnce();
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Plugin not found: owned-inspect") },
    });
  });

  it.each([{ selection: ["--all", "extra"] }, { selection: [] }])(
    "rejects invalid runtime selection before acquisition: $selection",
    async ({ selection }) => {
      await expect(plugins("inspect", ...selection, "--runtime", "--json")).rejects.toThrow(
        "__exit__:1",
      );
      expect(withDiagnostics).not.toHaveBeenCalled();
    },
  );

  it.each([
    { runtime: false, selection: "all" },
    { runtime: false, selection: "single" },
    { runtime: true, selection: "missing" },
  ])(
    "preserves global diagnostics on stderr with $selection, runtime=$runtime",
    async ({ runtime, selection }) => {
      const plugin = createPluginRecord({ id: "shared-plugin" });
      const diagnostic = { level: "warn" as const, pluginId: plugin.id, message: "Plugin warning" };
      const inspect = createInspectReport({ plugin, diagnostics: [diagnostic] });
      const reports = selection === "missing" ? [] : [inspect];
      const report = {
        plugins: reports.map((entry) => entry.plugin),
        diagnostics: [
          {
            level: "warn" as const,
            code: "workspace-scope-omitted" as const,
            message: "Workspace discovery was skipped; select the system owner.",
          },
          diagnostic,
        ],
      };
      snapshot.mockReturnValue(report);
      withDiagnostics.mockImplementation(async (_params, formatReport) =>
        formatReport({ ...createEmptyPluginRegistry(), workspaceScope: "omitted", ...report }),
      );
      inspectOne.mockReturnValue(inspect);
      inspectAll.mockReturnValue(reports);
      const args = [
        "plugins",
        "inspect",
        selection === "single" ? plugin.id : selection === "missing" ? "missing-plugin" : "--all",
        ...(runtime ? ["--runtime"] : []),
      ];
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const command = runPluginsCommand(args);
        if (selection === "missing") {
          await expect(command).rejects.toThrow("__exit__:1");
          expectNoCalls(diagnostics, withDiagnostics);
          expect(runtimeErrors.at(-1)).toContain("Plugin not found: missing-plugin");
        } else {
          await command;
        }
        const warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
        expect(warnings.match(/Workspace discovery was skipped/g)).toHaveLength(1);
        expect(warnings).not.toContain("Plugin warning");
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it("keeps package-child inspection static and preserves source paths and disabled reasons", async () =>
    withEnvAsync({ OPENCLAW_HOME: inspectHome }, async () => {
      const pluginId = "openclaw-mem0/core";
      const records: Record<string, PluginInstallRecord> = {
        "openclaw-mem0": {
          source: "clawhub",
          installPath: "/plugins/openclaw-mem0",
          clawhubPackage: "openclaw-mem0",
          artifactKind: "npm-pack",
          npmIntegrity: "sha512-clawpack",
          clawpackSha256: "a".repeat(64),
          clawpackSpecVersion: 1,
          clawpackSize: 4096,
        },
      };
      setInstalledPluginIndexInstallRecords(records);
      const metadata = createPluginMetadataSnapshotFixture({
        plugins: [{ id: pluginId, rootDir: "/plugins/openclaw-mem0" }],
      });
      metadata.index.installRecords = records;
      recordInstalledPluginIndexInstallOwner(metadata.index.plugins[0]!, "openclaw-mem0");
      loadPluginMetadataSnapshotMock.mockReturnValue(metadata);
      const source = path.join(inspectHome, "p", "index.js");
      const externalSource = path.join(`${inspectHome}-other`, "index.js");
      const packagePlugin = createPluginRecord({ id: pluginId, name: "Mem0", source });
      const details: Partial<PluginInspectReport> = {
        shape: "hook-only",
        capabilityMode: "plain",
        capabilityCount: 1,
        typedHooks: [{ name: "agent_end" }],
        services: ["mem0-background"],
        gatewayDiscoveryServices: ["mem0-discovery", "mem0-discovery-secondary"],
        mcpServers: [
          { name: "local", hasStdioTransport: true },
          { name: "remote", hasStdioTransport: false },
          { name: "broken", hasStdioTransport: false, unsupported: true },
        ],
        policy: { allowConversationAccess: true, allowedModels: [], hasAllowedModelsConfig: false },
      };
      mockInspection(packagePlugin, details);

      await plugins("inspect", pluginId);

      expectNoCalls(diagnostics, withDiagnostics);
      const output = stripVTControlCharacters(logs.join("\n"));
      expect(output).toContain(`Source: ${path.join("$OPENCLAW_HOME", "p", "index.js")}`);
      expect(output).toContain("Policy");
      expect(output).toContain("allowConversationAccess: true");
      expect(output).toContain("Services:\nmem0-background");
      expect(output).toContain("Gateway discovery:\nmem0-discovery\nmem0-discovery-secondary");
      expect(output).toContain("ClawHub package: openclaw-mem0");
      expect(output).toContain("Artifact kind: npm-pack");
      expect(output).toContain("Npm integrity: sha512-clawpack");
      expect(output).toContain(`ClawPack sha256: ${"a".repeat(64)}`);
      expect(output).toContain("ClawPack spec: 1");
      expect(output).toContain("ClawPack size: 4096 bytes");
      expect(output).toContain("remote");
      expect(output).toContain("broken (unsupported transport)");
      expect(output).not.toContain("remote (unsupported transport)");

      await plugins("inspect", pluginId, "--json");
      expect(JSON.parse(logs.at(-1) ?? "null")).toMatchObject({
        plugin: { source },
        services: ["mem0-background"],
        gatewayDiscoveryServices: ["mem0-discovery", "mem0-discovery-secondary"],
      });

      for (const { id, status, detail, label } of [
        {
          id: "workspace-disabled",
          status: "disabled" as const,
          detail: "workspace plugin (disabled by default)",
          label: "Reason",
        },
        { id: "broken", status: "error" as const, detail: "missing plugin module", label: "Error" },
      ]) {
        const plugin = createPluginRecord({
          id,
          source: externalSource,
          enabled: status !== "disabled",
          status,
          error: detail,
          ...(status === "disabled" ? { activationReason: detail } : {}),
        });
        mockInspection(plugin, details);

        await plugins("inspect", id);

        const inspectOutput = stripVTControlCharacters(logs.at(-1) ?? "");
        expect(inspectOutput).toContain(`Source: ${externalSource}`);
        expect(inspectOutput).toContain(`Status: ${status}`);
        expect(inspectOutput).toContain(`${label}: ${detail}`);
        expect(inspectOutput).not.toContain(
          `${label === "Reason" ? "Error" : "Reason"}: ${detail}`,
        );

        if (status === "disabled") {
          await plugins("inspect", id, "--json");
          expect(JSON.parse(logs.at(-1) ?? "null").plugin).toMatchObject({
            source: externalSource,
            status: "disabled",
            error: detail,
            activationReason: detail,
          });
        }
      }
    }));

  it("runtime-inspects exact plugin ids and display names without repairing deps", async () => {
    const plugin = createPluginRecord({ id: "openclaw-mem0", name: "Mem0" });
    loadPluginMetadataSnapshotMock.mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: [{ id: plugin.id, legacyPluginIds: ["mem0-old"] }],
      }),
    );
    mockInspection(plugin, { gatewayDiscoveryServices: ["mem0-runtime-discovery"] }, [
      createPluginRecord({ id: "unrelated-plugin", name: "openclaw-mem0" }),
      plugin,
    ]);
    const selection = { config: {}, onlyPluginIds: [plugin.id], runtimeInspection: true };

    for (const selector of ["openclaw-mem0", "Mem0", "OPENCLAW-MEM0", "mem0-old"]) {
      await plugins("inspect", selector, "--runtime");
      expect(withDiagnostics).toHaveBeenLastCalledWith(
        expect.objectContaining(selection),
        expect.any(Function),
      );
      expect(logs.at(-1)).toContain("Gateway discovery:\nmem0-runtime-discovery");
    }
  });

  it("renders refused hook registrations in the inspect Blocked hooks section", async () => {
    const message =
      'typed hook "before_prompt_build" was NOT registered: set ' +
      "plugins.entries.openclaw-beads.hooks.allowConversationAccess to true";
    const unreported = 'typed hook "before_agent_reply" was NOT registered: no section reports it';
    const plugin = createPluginRecord({ id: "openclaw-beads", name: "Beads" });
    mockInspection(plugin, {
      shape: "hook-only",
      blockedHooks: [
        {
          pluginId: plugin.id,
          hookName: "before_prompt_build",
          reason: "conversation-access-missing",
          severity: "error",
          configPath: "plugins.entries.openclaw-beads.hooks.allowConversationAccess",
          message,
          source: "/plugins/openclaw-beads/index.js",
        },
      ],
      // The loader emits a diagnostic for the same refusal; the section above is
      // the richer copy. The second diagnostic has no matching record, so the
      // Diagnostics section stays an operator's only record of it.
      diagnostics: [
        { level: "error", message, pluginId: plugin.id, code: "hook-registration-blocked" },
        {
          level: "error",
          message: unreported,
          pluginId: plugin.id,
          code: "hook-registration-blocked",
        },
      ],
    });

    await plugins("inspect", plugin.id, "--runtime");

    const output = logs.join("\n");
    expect(output).toContain("Blocked hooks");
    expect(output).toContain(`ERROR before_prompt_build: ${message}`);
    expect(output.split(message).length - 1).toBe(1);
    expect(output).toContain(`ERROR: ${unreported}`);
  });

  it.each(["", "-other"])(
    "preserves diagnostic metadata and source identity (home suffix=%s)",
    async (sourceSuffix) => {
      const metadata: Pick<PluginDiagnostic, "pluginId" | "code" | "sdkCompatibility"> =
        sourceSuffix
          ? {}
          : {
              pluginId: "broken",
              code: "sdk-incompatible",
              sdkCompatibility: {
                seam: "openclaw/plugin-sdk/channel-runtime",
                coreVersion: "2026.9.4",
                builtWithOpenClawVersion: "2026.7.1",
                nestedSdk: true,
              },
            };
      const protectedValue = "abc\u2028de99";
      registerSecretValueForRedaction(protectedValue);
      onTestFinished(resetSecretRedactionRegistryForTest);
      const homeDir = path.resolve(path.sep, "tmp", "openclaw-plugin-doctor-home");
      const sourceDir = `${homeDir}${sourceSuffix}`;
      const displayedSourceDir = sourceSuffix ? sourceDir : "$OPENCLAW_HOME";
      const diagnostic: PluginDiagnostic = {
        ...metadata,
        level: "warn",
        source: `${sourceDir}/plugins/unreadable`,
        message: `failed to inspect ${homeDir}/plugins/unreadable`,
      };
      withDiagnostics.mockImplementation(async (_params, formatReport) =>
        formatReport({
          ...createEmptyPluginRegistry(),
          workspaceScope: "omitted",
          plugins: [
            createPluginRecord({
              id: "broken",
              origin: "config",
              source: `${sourceDir}/plugins/broken/index.ts`,
              status: "error",
              error: `failed to load ${homeDir}/plugins/broken/runtime.ts: stage\u2028one\u2029two ${protectedValue}`,
            }),
          ],
          diagnostics: [
            {
              level: "info",
              pluginId: "broken",
              source: `${sourceDir}/plugins/shadowed/index.ts`,
              message: shadowMessage(`${homeDir}/plugins/broken/index.ts`),
            },
            diagnostic,
          ],
        }),
      );

      await withEnvAsync({ OPENCLAW_HOME: homeDir }, async () => {
        await plugins("doctor", "--json");
      });

      expect(process.exitCode).toBe(1);
      expect(logs).toHaveLength(1);
      expect(runtimeErrors).toEqual([]);
      if (!sourceSuffix) {
        expect(logs[0]).not.toContain(homeDir);
      }
      expect(logs[0]).not.toMatch(/Plugin errors:|Docs:/);
      const source = `${displayedSourceDir}/plugins/broken/index.ts`;
      const error = `failed to load $OPENCLAW_HOME/plugins/broken/runtime.ts: stage\u2028one\u2029two ${protectedValue}`;
      expect(JSON.parse(logs[0] ?? "null")).toMatchObject({
        ok: false,
        pluginErrors: [{ id: "broken", error, source }],
        diagnostics: [
          {
            ...diagnostic,
            source: `${displayedSourceDir}/plugins/unreadable`,
            message: "failed to inspect $OPENCLAW_HOME/plugins/unreadable",
          },
        ],
        sourceShadowing: [
          {
            pluginId: "broken",
            message: shadowMessage("$OPENCLAW_HOME/plugins/broken/index.ts"),
            active: { source, origin: "config", status: "error", error },
            shadowedSource: `${displayedSourceDir}/plugins/shadowed/index.ts`,
          },
        ],
      });

      logs.length = 0;
      await withEnvAsync({ OPENCLAW_HOME: homeDir }, async () => {
        await plugins("doctor");
      });
      const human = logs.join("\n");
      expect(human).toContain("stage one two ***");
      expect(human).not.toMatch(/[\u2028\u2029]/u);
      expect(human).toContain(`  active: ${displayedSourceDir}/plugins/broken/index.ts (config)`);
      expect(human).toContain(`  shadowed: ${displayedSourceDir}/plugins/shadowed/index.ts`);
    },
  );
});
