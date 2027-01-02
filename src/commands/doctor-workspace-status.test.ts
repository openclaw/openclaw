import { describe, expect, it, vi } from "vitest";
import * as cliProfile from "../cli/profile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import { recordPluginSdkDeprecatedImport } from "../plugins/sdk-deprecated-imports.js";
import { buildPluginSdkDeprecationNotices } from "../plugins/sdk-deprecation-notices.js";
import { recordPluginSdkDeprecationUsage } from "../plugins/sdk-deprecation-usage.js";
import { createPluginLoadResult, createPluginRecord } from "../plugins/status.test-fixtures.js";
import {
  collectPluginLoadHealthFindings,
  collectWorkspaceStatusHealthFindings,
} from "./doctor-workspace-status.js";

const hookNotice = { pluginId: "legacy-plugin", code: "hook-only", message: "is hook-only" };

const mocks = vi.hoisted(() => ({
  listAgentIds: vi.fn<(_cfg: OpenClawConfig) => string[]>(() => ["default"]),
  resolveAgentWorkspaceDir: vi.fn(),
  buildPluginRegistrySnapshotReport: vi.fn(),
  buildPluginCompatibilityNotices: vi.fn(),
}));

vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  listAgentIds: (cfg: OpenClawConfig) => mocks.listAgentIds(cfg),
  resolveAgentWorkspaceDir: (...args: unknown[]) => mocks.resolveAgentWorkspaceDir(...args),
}));

vi.mock("../plugins/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/status.js")>()),
  buildPluginRegistrySnapshotReport: (...args: unknown[]) =>
    mocks.buildPluginRegistrySnapshotReport(...args),
  buildPluginCompatibilityNotices: (...args: unknown[]) =>
    mocks.buildPluginCompatibilityNotices(...args),
}));

describe("collectWorkspaceStatusHealthFindings", () => {
  it("shares scoped workspace inspection while reporting identical registrar failures once", () => {
    const diagnostic = {
      level: "error" as const,
      pluginId: "broken-fixture",
      source: "/plugins/broken-fixture/index.js",
      message: "board widget registration has invalid kind",
    };
    mocks.listAgentIds.mockReturnValue(["alpha", "beta"]);
    mocks.resolveAgentWorkspaceDir.mockImplementation((_cfg, agentId) => `/workspace/${agentId}`);
    let activeWorkspace: string | undefined;
    const runWithPluginMetadataSnapshot: PluginMetadataSnapshotScopeRunner = (scope, run) => {
      activeWorkspace = scope.workspaceDir;
      try {
        return run();
      } finally {
        activeWorkspace = undefined;
      }
    };
    mocks.buildPluginRegistrySnapshotReport.mockImplementation(({ workspaceDir }) => {
      expect(activeWorkspace).toBe(workspaceDir);
      return {
        workspaceDir,
        ...createPluginLoadResult({ plugins: [], diagnostics: [diagnostic] }),
      };
    });
    const pluginId = "sdk-fixture";
    recordPluginSdkDeprecatedImport(pluginId, "openclaw/plugin-sdk/agent-runtime");
    recordPluginSdkDeprecationUsage(pluginId, "earlier", "earlier", "current", "2026-12-31");
    mocks.buildPluginCompatibilityNotices.mockImplementation(({ report }) => {
      expect(activeWorkspace).toBe(report.workspaceDir);
      const [notice] = buildPluginSdkDeprecationNotices(pluginId);
      return [hookNotice, { ...notice, pluginId }];
    });

    const findings = collectWorkspaceStatusHealthFindings({}, { runWithPluginMetadataSnapshot });
    expect(findings.map((finding) => finding.message)).toEqual([
      'Agent "alpha": legacy-plugin is hook-only',
      "Plugin sdk-fixture uses older OpenClaw APIs. Migration date: 2026-12-31.",
      'Agent "alpha": board widget registration has invalid kind',
      'Agent "beta": legacy-plugin is hook-only',
    ]);
    expect(findings[1]?.fixHint).toBe(
      "Check for a plugin update. If the plugin still fails, contact its maintainer.",
    );
    expect(findings.filter((finding) => finding.target === "broken-fixture")).toHaveLength(1);
    expect(activeWorkspace).toBeUndefined();
  });

  it("omits healthy plugins but gives errored metadata records an actionable finding", () => {
    mocks.listAgentIds.mockReturnValue(["default"]);
    mocks.resolveAgentWorkspaceDir.mockReturnValue("/workspace");
    mocks.buildPluginRegistrySnapshotReport.mockReturnValue({
      workspaceDir: "/workspace",
      ...createPluginLoadResult({
        plugins: [
          createPluginRecord({ id: "healthy" }),
          createPluginRecord({ id: "broken", status: "error", error: "manifest invalid" }),
        ],
      }),
    });
    mocks.buildPluginCompatibilityNotices.mockReturnValue([]);
    using selection = vi.spyOn(cliProfile, "getSelectedCliProfile");
    selection.mockReturnValue("default");
    const env = { OPENCLAW_PROFILE: "default" };
    expect(collectWorkspaceStatusHealthFindings({}, { env })).toEqual([
      expect.objectContaining({
        target: "broken",
        category: "fix-now",
        fixHint: expect.stringContaining(
          "openclaw --profile default plugins inspect broken --runtime",
        ),
      }),
    ]);
  });

  it("leaves inherited profiles implicit for plugin inspection and retry", () => {
    const [finding] = collectPluginLoadHealthFindings(
      [{ level: "error", pluginId: "broken", message: "load failed" }],
      { OPENCLAW_PROFILE: "work" },
    );
    expect(finding?.fixHint).toContain("Run openclaw plugins inspect broken --runtime");
    expect(finding?.fixHint).toContain("rerun openclaw doctor.");
  });

  it("keeps plugin load recovery commands in the selected container", () => {
    const findings = collectPluginLoadHealthFindings(
      [
        { level: "error", pluginId: "broken", message: "load failed" },
        { level: "warn", message: "compatibility warning" },
        { level: "warn", message: "custom advice", fixHint: "Check the manifest." },
      ],
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "box" },
    );
    expect(findings[0]?.fixHint).toContain(
      "openclaw --container box plugins inspect broken --runtime",
    );
    expect(findings[0]?.fixHint).toContain("rerun openclaw --container box doctor");
    expect(findings[1]?.fixHint).toContain("openclaw --container box plugins inspect --all");
    expect(findings[2]?.fixHint).toBe("Check the manifest.");
  });

  it("collects plugin version drift as structured findings", async () => {
    mocks.resolveAgentWorkspaceDir.mockReturnValue("/workspace");
    mocks.buildPluginRegistrySnapshotReport.mockReturnValue({
      workspaceDir: "/workspace",
      ...createPluginLoadResult({ plugins: [] }),
    });
    mocks.buildPluginCompatibilityNotices.mockReturnValue([]);

    const findings = collectWorkspaceStatusHealthFindings(
      {
        plugins: { entries: { codex: { enabled: true } } },
      },
      {
        pluginVersionReadiness: {
          status: "resolved",
          report: {
            gatewayVersion: "2026.6.1",
            drifts: [
              {
                pluginId: "codex",
                installedVersion: "2026.5.30-beta.1",
                gatewayVersion: "2026.6.1",
                source: "npm",
              },
            ],
          },
        },
      },
    );

    expect(findings).toEqual([
      expect.objectContaining({
        checkId: "core/doctor/workspace-status",
        severity: "warning",
        path: "plugins.entries.codex",
        target: "codex",
        requirement: "plugin-version-drift",
        message: expect.stringContaining("2026.5.30-beta.1"),
        fixHint: expect.stringContaining("openclaw plugins update codex"),
      }),
    ]);
  });

  it("reports npm target lookup failure without an uninstallable fix hint", () => {
    mocks.resolveAgentWorkspaceDir.mockReturnValue("/workspace");
    mocks.buildPluginRegistrySnapshotReport.mockReturnValue({
      workspaceDir: "/workspace",
      ...createPluginLoadResult({ plugins: [] }),
    });
    mocks.buildPluginCompatibilityNotices.mockReturnValue([]);

    const findings = collectWorkspaceStatusHealthFindings(
      { plugins: { entries: { brave: { enabled: true } } } },
      {
        pluginVersionReadiness: {
          status: "resolved",
          report: {
            gatewayVersion: "2026.7.1-2",
            drifts: [
              {
                pluginId: "brave",
                installedVersion: "2026.7.1-beta.2",
                gatewayVersion: "2026.7.1-2",
                source: "npm",
                packageName: "@openclaw/brave-plugin",
                spec: "@openclaw/brave-plugin@2026.7.1-beta.2",
                targetResolution: {
                  status: "unresolved",
                  packageName: "@openclaw/brave-plugin",
                  requestedTarget: "2026.7.1",
                  error: "npm registry did not resolve @openclaw/brave-plugin@2026.7.1: HTTP 404",
                },
              },
            ],
          },
        },
      },
    );

    expect(findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        message: expect.stringContaining("Repair target resolution failed"),
        fixHint: expect.stringContaining("No install command generated"),
      }),
    ]);
    expect(findings[0]?.fixHint).not.toContain("openclaw plugins update");
    expect(findings[0]?.fixHint).not.toContain("openclaw gateway stop");
  });

  it("collects compatibility warnings and plugin diagnostics", async () => {
    mocks.resolveAgentWorkspaceDir.mockReturnValue("/workspace");
    mocks.buildPluginRegistrySnapshotReport.mockReturnValue({
      workspaceDir: "/workspace",
      ...createPluginLoadResult({
        plugins: [],
        diagnostics: [
          {
            level: "error",
            pluginId: "broken-plugin",
            message: "channel setup failed",
            source: "/tmp/plugin.json",
            code: "channel-setup-failure",
          },
          { level: "info", pluginId: "selected", message: "explicit plugin source selected" },
          {
            level: "warn",
            pluginId: "bundled-demo",
            code: "plugin-install-path-missing",
            message: "The saved install path is missing.",
            source: "/old/bundled-demo",
          },
          {
            level: "warn",
            pluginId: "tool-policy",
            code: "implicit-startup-lost",
            message: "The plugin file does not start with the Gateway.",
          },
        ],
      }),
    });
    mocks.buildPluginCompatibilityNotices.mockReturnValue([hookNotice]);
    const findings = collectWorkspaceStatusHealthFindings({});

    expect(findings).toEqual([
      expect.objectContaining({
        checkId: "core/doctor/workspace-status",
        severity: "warning",
        path: "plugins",
        requirement: "plugin-compatibility",
        category: "recommended",
        message: "legacy-plugin is hook-only",
      }),
      expect.objectContaining({
        checkId: "core/doctor/workspace-status",
        severity: "error",
        path: "plugins.entries.broken-plugin",
        target: "broken-plugin",
        requirement: "channel-setup-failure",
        category: "fix-now",
        fixHint: expect.stringContaining("openclaw plugins inspect broken-plugin --runtime"),
        source: "/tmp/plugin.json",
        message: "channel setup failed",
      }),
      expect.objectContaining({
        severity: "info",
        target: "selected",
        message: "explicit plugin source selected",
      }),
      expect.objectContaining({
        target: "bundled-demo",
        source: "/old/bundled-demo",
        category: "fix-now",
      }),
      expect.objectContaining({
        severity: "warning",
        target: "tool-policy",
        category: "fix-now",
      }),
    ]);
    expect(findings.find((finding) => finding.target === "bundled-demo")).not.toHaveProperty(
      "path",
    );
  });

  it("labels workspace diagnostics for the affected secondary agent", () => {
    mocks.buildPluginRegistrySnapshotReport.mockClear();
    mocks.listAgentIds.mockReturnValue(["default", "secondary"]);
    mocks.resolveAgentWorkspaceDir.mockImplementation((_cfg, agentId) => `/${agentId}`);
    mocks.buildPluginRegistrySnapshotReport.mockImplementation(({ workspaceDir }) => ({
      workspaceDir,
      ...createPluginLoadResult({
        plugins: [],
        diagnostics:
          workspaceDir === "/secondary"
            ? [{ level: "error", pluginId: "broken", message: "load failed" }]
            : [],
      }),
    }));
    mocks.buildPluginCompatibilityNotices.mockReturnValue([]);

    const findings = collectWorkspaceStatusHealthFindings({});

    expect(mocks.buildPluginRegistrySnapshotReport).toHaveBeenCalledTimes(2);
    expect(findings).toEqual([
      expect.objectContaining({
        message: 'Agent "secondary": load failed',
        path: "plugins.entries.broken",
      }),
    ]);
  });
});
