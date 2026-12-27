import type { PluginsListResult } from "../../packages/gateway-protocol/src/schema/plugins.js";
import { sanitizeTerminalText, terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getTerminalTableWidth, renderTable } from "../../packages/terminal-core/src/table.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { consoleReportWithFoldedSeparators } from "../logging/console.js";
import { formatConsoleDiagnosticLine } from "../logging/json-console-line.js";
import { isBlockedHookDiagnosticReported } from "../plugins/blocked-hook-diagnostics.js";
import { normalizePluginId } from "../plugins/config-state.js";
import { resolvePluginControlPlaneWorkspace } from "../plugins/control-plane-workspace.js";
import { createInstalledPluginOwnershipResolver } from "../plugins/installed-plugin-package-ownership.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import {
  tracePluginLifecyclePhase,
  tracePluginLifecyclePhaseAsync,
} from "../plugins/plugin-lifecycle-trace.js";
import { formatPluginTrustDiagnostic } from "../plugins/plugin-trust.js";
import { resolvePluginRuntimeVersion } from "../plugins/reported-version.js";
import type { PluginStatusReport } from "../plugins/status.js";
import { defaultRuntime } from "../runtime.js";
import { displayPath, shortenHomeInString } from "../utils.js";
import { formatMissingPluginMessage } from "./error-format.js";
import { formatCliJsonFailure } from "./failure-output.js";
import { quietPluginJsonLogger } from "./plugins-json-logger.js";
import { formatPluginBundleFormat, formatPluginStatus } from "./plugins-list-format.js";

export type PluginInspectOptions = {
  json?: boolean;
  all?: boolean;
  runtime?: boolean;
};

function failPluginInspect(message: string, json: boolean | undefined): void {
  if (json) {
    defaultRuntime.writeJson(formatCliJsonFailure(message));
  } else {
    defaultRuntime.error(terminalText`${message}`);
  }
  defaultRuntime.exit(1);
}

function formatGlobalPluginDiagnostics(diagnostics: readonly PluginDiagnostic[]): string {
  return diagnostics
    .filter(({ pluginId }) => !pluginId)
    .map(
      ({ level, message }) =>
        `${formatConsoleDiagnosticLine({
          level,
          message: sanitizeTerminalText(shortenHomeInString(`${level.toUpperCase()}: ${message}`)),
        })}\n`,
    )
    .join("");
}

export async function runPluginsInspectCommand(
  id: string | undefined,
  opts: PluginInspectOptions,
): Promise<void> {
  const {
    buildAllPluginInspectReports,
    withPluginDiagnosticsReportForInspection,
    buildPluginInspectReport,
    buildPluginSnapshotReport,
    formatPluginCompatibilityNotice,
  } = await import("../plugins/status.js");
  const { loadPluginMetadataSnapshot } = await import("../plugins/plugin-metadata-snapshot.js");
  const cfg = await tracePluginLifecyclePhaseAsync(
    "config read",
    captureRuntimeConfigAsyncReader(),
    {
      command: "inspect",
    },
  );
  const { workspaceDir } = resolvePluginControlPlaneWorkspace({ config: cfg });
  const metadataSnapshot = tracePluginLifecyclePhase(
    "plugin metadata load",
    () => loadPluginMetadataSnapshot({ config: cfg, workspaceDir }),
    { command: "inspect" },
  );
  const ownershipResolver = createInstalledPluginOwnershipResolver(metadataSnapshot.index);
  const resolveInstallRecord = (pluginId: string) => {
    const ownership = ownershipResolver.resolvePackage(pluginId);
    return ownership.ok ? ownership.value.installRecord : undefined;
  };
  const loggerParams = opts.json ? { logger: quietPluginJsonLogger } : {};
  const runtimeInspect = opts.runtime === true;
  let gatewayPlugins: PluginsListResult["plugins"] = [];
  if (runtimeInspect) {
    try {
      const { resolvePluginLifecycleGateway } = await import("./plugins-lifecycle-client.js");
      const gateway = await resolvePluginLifecycleGateway();
      if (gateway) {
        gatewayPlugins = (
          await gateway<PluginsListResult>("plugins.list", { runtimeVersion: true })
        ).plugins;
      }
    } catch (error) {
      process.stderr.write(terminalText`Warning: Gateway status unavailable: ${String(error)}\n`);
    }
  }
  const gatewayRuntime = new Map(gatewayPlugins.map((plugin) => [plugin.id, plugin.runtime]));
  const reportParams = { config: cfg, metadataSnapshot, ...loggerParams };
  const runtimeReportParams = {
    ...reportParams,
    runtimeInspection: true,
  };
  let globalDiagnostics = "";
  if (opts.all) {
    if (id) {
      failPluginInspect("Pass either a plugin id or --all, not both.", opts.json);
      return;
    }
    const formatReport = (report: PluginStatusReport): string => {
      globalDiagnostics = formatGlobalPluginDiagnostics(report.diagnostics);
      const inspectAll = buildAllPluginInspectReports({
        config: cfg,
        ...loggerParams,
        report,
      });
      if (opts.json) {
        const inspectAllWithInstall = inspectAll.map((inspect) => ({
          ...inspect,
          install: resolveInstallRecord(inspect.plugin.id),
          inspectionScope: runtimeInspect ? "cli" : undefined,
          gatewayRuntime: runtimeInspect
            ? (gatewayRuntime.get(inspect.plugin.id) ?? null)
            : undefined,
        }));
        return JSON.stringify(inspectAllWithInstall, null, 2);
      }
      const tableWidth = getTerminalTableWidth();
      const rows = inspectAll.map((inspect) => ({
        Name: terminalText`${inspect.plugin.name || inspect.plugin.id}`,
        ID:
          inspect.plugin.name && inspect.plugin.name !== inspect.plugin.id
            ? terminalText`${inspect.plugin.id}`
            : "",
        Status: formatPluginStatus(inspect.plugin, runtimeInspect),
        Gateway: gatewayRuntime.get(inspect.plugin.id)?.state ?? "unavailable",
        Shape: terminalText`${inspect.shape}`,
        Capabilities:
          inspect.capabilities.length > 0
            ? terminalText`${inspect.capabilities.map((entry) => entry.kind).join(", ")}`
            : "-",
        Compatibility:
          inspect.compatibility.length > 0
            ? terminalText`${inspect.compatibility
                .map((entry) => (entry.severity === "warn" ? `warn:${entry.code}` : entry.code))
                .join(", ")}`
            : "none",
        Bundle:
          inspect.bundleCapabilities.length > 0
            ? terminalText`${inspect.bundleCapabilities.join(", ")}`
            : "-",
        Hooks:
          [
            inspect.typedHooks.length > 0 ? `${inspect.typedHooks.length} typed` : "",
            inspect.customHooks.length > 0 ? `${inspect.customHooks.length} custom` : "",
          ]
            .filter(Boolean)
            .join(", ") || "-",
      }));
      return renderTable({
        width: tableWidth,
        columns: [
          { key: "Name", header: "Name", minWidth: 14, flex: true },
          { key: "ID", header: "ID", minWidth: 10, flex: true },
          { key: "Status", header: runtimeInspect ? "CLI status" : "Status", minWidth: 10 },
          ...(runtimeInspect ? [{ key: "Gateway", header: "Gateway", minWidth: 12 }] : []),
          { key: "Shape", header: "Shape", minWidth: 18 },
          { key: "Capabilities", header: "Capabilities", minWidth: 28, flex: true },
          { key: "Compatibility", header: "Compatibility", minWidth: 24, flex: true },
          { key: "Bundle", header: "Bundle", minWidth: 14, flex: true },
          { key: "Hooks", header: "Hooks", minWidth: 20, flex: true },
        ],
        rows,
      }).trimEnd();
    };
    const output = runtimeInspect
      ? await tracePluginLifecyclePhaseAsync(
          "runtime plugin registry load",
          () => withPluginDiagnosticsReportForInspection(runtimeReportParams, formatReport),
          { command: "inspect", all: true },
        )
      : formatReport(
          tracePluginLifecyclePhase(
            "plugin registry snapshot",
            () => buildPluginSnapshotReport(reportParams),
            { command: "inspect", all: true },
          ),
        );
    process.stderr.write(globalDiagnostics);
    if (opts.json) {
      defaultRuntime.writeStdout(output);
    } else {
      defaultRuntime.log(output);
    }
    return;
  }

  if (!id) {
    failPluginInspect("Provide a plugin id or use --all.", opts.json);
    return;
  }

  const snapshotReport = tracePluginLifecyclePhase(
    "plugin registry snapshot",
    () => buildPluginSnapshotReport(reportParams),
    { command: "inspect" },
  );
  const canonicalId = metadataSnapshot.normalizePluginId(normalizePluginId(id));
  const targetPlugin =
    snapshotReport.plugins.find((entry) => entry.id === id) ??
    snapshotReport.plugins.find((entry) => entry.name === id) ??
    snapshotReport.plugins.find((entry) => entry.id === canonicalId);
  if (!targetPlugin) {
    process.stderr.write(formatGlobalPluginDiagnostics(snapshotReport.diagnostics));
    failPluginInspect(formatMissingPluginMessage({ id, includeSearch: true }), opts.json);
    return;
  }
  const formatReport = (report: PluginStatusReport): string | undefined => {
    globalDiagnostics = formatGlobalPluginDiagnostics(report.diagnostics);
    const inspect = buildPluginInspectReport({
      id: targetPlugin.id,
      config: cfg,
      ...loggerParams,
      report,
    });
    if (inspect) {
      const install = resolveInstallRecord(inspect.plugin.id);
      if (opts.json) {
        return JSON.stringify(
          {
            ...inspect,
            install,
            inspectionScope: runtimeInspect ? "cli" : undefined,
            gatewayRuntime: runtimeInspect
              ? (gatewayRuntime.get(inspect.plugin.id) ?? null)
              : undefined,
          },
          null,
          2,
        );
      }

      const lines: string[] = [];
      const appendSection = (title: string, content: string[]) => {
        if (content.length > 0) {
          lines.push("", theme.muted(`${title}:`), ...content.map((line) => terminalText`${line}`));
        }
      };
      lines.push(theme.heading(terminalText`${inspect.plugin.name || inspect.plugin.id}`));
      if (inspect.plugin.name && inspect.plugin.name !== inspect.plugin.id) {
        lines.push(theme.muted(terminalText`id: ${inspect.plugin.id}`));
      }
      if (inspect.plugin.description) {
        lines.push(terminalText`${inspect.plugin.description}`);
      }
      lines.push("");
      lines.push(
        `${theme.muted(runtimeInspect ? "CLI status:" : "Status:")} ${formatPluginStatus(inspect.plugin, runtimeInspect)}`,
      );
      if (runtimeInspect) {
        lines.push(
          `${theme.muted("Gateway status:")} ${gatewayRuntime.get(inspect.plugin.id)?.state ?? "unavailable"}`,
        );
      }
      if (inspect.plugin.failurePhase) {
        lines.push(
          `${theme.muted("Failure phase:")} ${terminalText`${inspect.plugin.failurePhase}`}`,
        );
      }
      if (inspect.plugin.failedAt) {
        lines.push(`${theme.muted("Failed at:")} ${inspect.plugin.failedAt.toISOString()}`);
      }
      lines.push(
        `${theme.muted("Format:")} ${terminalText`${inspect.plugin.format ?? "openclaw"}`}`,
      );
      if (inspect.plugin.bundleFormat) {
        lines.push(
          `${theme.muted("Bundle format:")} ${terminalText`${formatPluginBundleFormat(inspect.plugin.bundleFormat)}`}`,
        );
      }
      lines.push(`${theme.muted("Source:")} ${displayPath(inspect.plugin.source)}`);
      lines.push(`${theme.muted("Origin:")} ${terminalText`${inspect.plugin.origin}`}`);
      if (inspect.plugin.trust) {
        lines.push(
          `${theme.muted("Trust:")} ${terminalText`${formatPluginTrustDiagnostic(inspect.plugin.trust)}`}`,
        );
      }
      const gatewayVersion = gatewayRuntime.get(inspect.plugin.id)?.version;
      const version = gatewayVersion
        ? resolvePluginRuntimeVersion(inspect.plugin)
        : inspect.plugin.version;
      if (version) {
        lines.push(`${theme.muted("Version:")} ${terminalText`${version}`}`);
      }
      if (gatewayVersion && gatewayVersion !== version) {
        lines.push(`${theme.muted("Gateway version:")} ${terminalText`${gatewayVersion}`}`);
        if (version) {
          const nextStep =
            inspect.plugin.origin === "bundled"
              ? "Restart the Gateway to load the bundled update."
              : "Retry the reload after active work finishes.";
          lines.push(theme.warn(`Update not active. ${nextStep}`));
        }
      }
      lines.push(`${theme.muted("Shape:")} ${terminalText`${inspect.shape}`}`);
      lines.push(`${theme.muted("Capability mode:")} ${terminalText`${inspect.capabilityMode}`}`);
      if (inspect.bundleCapabilities.length > 0) {
        lines.push(
          `${theme.muted("Bundle capabilities:")} ${terminalText`${inspect.bundleCapabilities.join(", ")}`}`,
        );
      }
      appendSection(
        "Capabilities",
        inspect.capabilities.map(
          (entry) =>
            `${entry.kind}: ${entry.ids.length > 0 ? entry.ids.join(", ") : "(registered)"}`,
        ),
      );
      appendSection(
        "Typed hooks",
        inspect.typedHooks.map((entry) =>
          entry.priority == null ? entry.name : `${entry.name} (priority ${entry.priority})`,
        ),
      );
      appendSection(
        "Compatibility warnings",
        inspect.compatibility.map(formatPluginCompatibilityNotice),
      );
      appendSection(
        "Custom hooks",
        inspect.customHooks.map((entry) => `${entry.name}: ${entry.events.join(", ")}`),
      );
      // Refused registrations. api.on() returns void, so this section is the only
      // way the plugin's owner can see that a handler never went live.
      appendSection(
        "Blocked hooks",
        inspect.blockedHooks.map(
          (entry) => `${entry.severity.toUpperCase()} ${entry.hookName}: ${entry.message}`,
        ),
      );
      appendSection(
        "Tools",
        inspect.tools.map((entry) => {
          const names = entry.names.length > 0 ? entry.names.join(", ") : "(anonymous)";
          return entry.optional ? `${names} [optional]` : names;
        }),
      );
      appendSection("Commands", inspect.commands);
      appendSection("CLI commands", inspect.cliCommands);
      appendSection("Services", inspect.services);
      appendSection("Gateway discovery", inspect.gatewayDiscoveryServices);
      appendSection("Gateway methods", inspect.gatewayMethods ?? []);
      appendSection(
        "MCP servers",
        inspect.mcpServers.map((entry) =>
          entry.unsupported ? `${entry.name} (unsupported transport)` : entry.name,
        ),
      );
      appendSection(
        "LSP servers",
        inspect.lspServers.map((entry) =>
          entry.hasStdioTransport ? entry.name : `${entry.name} (unsupported transport)`,
        ),
      );
      if (inspect.httpRouteCount > 0) {
        appendSection("HTTP routes", [String(inspect.httpRouteCount)]);
      }
      const policyLines: string[] = [];
      for (const key of [
        "allowPromptInjection",
        "allowConversationAccess",
        "allowModelOverride",
      ] as const) {
        if (typeof inspect.policy[key] === "boolean") {
          policyLines.push(`${key}: ${inspect.policy[key]}`);
        }
      }
      if (inspect.policy.hasAllowedModelsConfig) {
        policyLines.push(
          `allowedModels: ${
            inspect.policy.allowedModels.length > 0
              ? inspect.policy.allowedModels.join(", ")
              : "(configured but empty)"
          }`,
        );
      }
      appendSection("Policy", policyLines);
      appendSection(
        "Diagnostics",
        // The Blocked hooks section above already reports each refusal with its hook
        // name and config key, so repeating the diagnostic copy here only doubles the
        // text. A refusal diagnostic with no matching record is still shown.
        inspect.diagnostics
          .filter((entry) => !isBlockedHookDiagnosticReported(entry, inspect.blockedHooks))
          .map((entry) => `${entry.level.toUpperCase()}: ${entry.message}`),
      );
      if (install) {
        const installLines = [`Source: ${install.source}`];
        for (const [label, value] of [
          ["Spec", install.spec],
          ["Source path", install.sourcePath ? displayPath(install.sourcePath) : undefined],
          ["Install path", install.installPath ? displayPath(install.installPath) : undefined],
          ["Recorded version", install.version],
          ["ClawHub package", install.clawhubPackage],
          ["ClawHub channel", install.clawhubChannel],
          ["Artifact kind", install.artifactKind],
          ["Artifact format", install.artifactFormat],
          ["Npm integrity", install.npmIntegrity],
          ["Npm shasum", install.npmShasum],
          ["Npm tarball", install.npmTarballName],
          ["ClawPack sha256", install.clawpackSha256],
          [
            "ClawPack spec",
            install.clawpackSpecVersion === undefined
              ? undefined
              : String(install.clawpackSpecVersion),
          ],
          ["ClawPack manifest sha256", install.clawpackManifestSha256],
          [
            "ClawPack size",
            install.clawpackSize === undefined ? undefined : `${install.clawpackSize} bytes`,
          ],
          ["Installed at", install.installedAt],
        ]) {
          if (value) {
            installLines.push(`${label}: ${value}`);
          }
        }
        appendSection("Install", installLines);
      }
      if (inspect.plugin.error) {
        const label =
          inspect.plugin.status === "error" ? theme.error("Error:") : theme.muted("Reason:");
        lines.push("", `${label} ${terminalText`${inspect.plugin.error}`}`);
      }
      return lines.join("\n");
    }
    return undefined;
  };
  const output = runtimeInspect
    ? await tracePluginLifecyclePhaseAsync(
        "runtime plugin registry load",
        () =>
          withPluginDiagnosticsReportForInspection(
            { ...runtimeReportParams, onlyPluginIds: [targetPlugin.id] },
            formatReport,
          ),
        { command: "inspect", pluginId: targetPlugin.id },
      )
    : formatReport(snapshotReport);
  process.stderr.write(globalDiagnostics);
  if (output === undefined) {
    failPluginInspect(
      formatMissingPluginMessage({ id, listCommand: "openclaw plugins list --json" }),
      opts.json,
    );
  } else if (opts.json) {
    defaultRuntime.writeStdout(output);
  } else {
    defaultRuntime.log(consoleReportWithFoldedSeparators(output));
  }
}
