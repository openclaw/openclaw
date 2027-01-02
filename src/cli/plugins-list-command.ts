import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { isConfiguredPluginPathDiagnosticCode } from "../plugins/discovery-availability.js";
import { defaultRuntime, writeRuntimeJson, type RuntimeEnv } from "../runtime.js";
import { quietPluginJsonLogger } from "./plugins-json-logger.js";

export type PluginsListOptions = {
  json?: boolean;
  enabled?: boolean;
  verbose?: boolean;
};

export async function runPluginsListCommand(
  opts: PluginsListOptions,
  runtime: RuntimeEnv = defaultRuntime,
): Promise<void> {
  const { buildPluginRegistrySnapshotReport } = await import("../plugins/status-snapshot.js");
  const cfg = await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })();
  const report = buildPluginRegistrySnapshotReport({
    config: cfg,
    ...(opts.json ? { logger: quietPluginJsonLogger } : {}),
  });
  const inventoryDiagnostics = [...report.diagnostics];
  for (const [index, item] of inventoryDiagnostics.entries()) {
    if (!isConfiguredPluginPathDiagnosticCode(item.code)) {
      continue;
    }
    const { formatRecoveryCommand } = await import("./command-format.js");
    const scopeHint = (text: string) =>
      text.replace(/openclaw doctor --fix(?=`\.$)/, (command) => formatRecoveryCommand(command));
    inventoryDiagnostics[index] = {
      ...item,
      message:
        item.fixHint && !item.message.endsWith(item.fixHint)
          ? item.message
          : scopeHint(item.message),
      ...(item.fixHint ? { fixHint: scopeHint(item.fixHint) } : {}),
    };
  }
  const installed = report.plugins;
  const list = opts.enabled ? installed.filter((p) => p.enabled) : installed;

  if (opts.json) {
    const payload = {
      workspaceDir: report.workspaceDir,
      workspaceScope: report.workspaceScope,
      runtimeChecked: false,
      registry: {
        source: report.registrySource,
        diagnostics: report.registryDiagnostics,
      },
      plugins: list.map((plugin) => {
        const { agentHarnessIds: _agentHarnessIds, ...record } = plugin;
        return record;
      }),
      diagnostics: inventoryDiagnostics,
    };
    writeRuntimeJson(runtime, payload);
    return;
  }

  const [
    { formatPluginSourceForTable, resolvePluginSourceRoots },
    { getTerminalTableWidth, renderTable },
    { theme },
    { formatCliCommand },
    { formatPluginLine, formatPluginStatus, formatPluginTrustLabel },
  ] = await Promise.all([
    import("../plugins/source-display.js"),
    import("../../packages/terminal-core/src/table.js"),
    import("../../packages/terminal-core/src/theme.js"),
    import("./command-format.js"),
    import("./plugins-list-format.js"),
  ]);

  const diagnostics = [...inventoryDiagnostics, ...report.registryDiagnostics].filter(
    (diagnostic) =>
      diagnostic.level !== "info" &&
      (diagnostic.level !== "error" ||
        !list.some((plugin) => plugin.status === "error" && plugin.error === diagnostic.message)),
  );
  for (const { level, message } of diagnostics) {
    const format = level === "error" ? theme.error : theme.warn;
    runtime.log(format(terminalText`${level === "error" ? "Error" : "Warning"}: ${message}`));
  }
  if (diagnostics.length > 0) {
    runtime.log("");
  }

  if (list.length === 0) {
    const message =
      opts.enabled && report.plugins.length > 0
        ? `${
            cfg.plugins?.enabled === false
              ? "No enabled plugins found. Plugins are globally disabled."
              : "No enabled plugins found."
          } Run ${formatCliCommand("openclaw plugins list")} to inspect installed plugins.`
        : `No plugins found. Run ${formatCliCommand("openclaw plugins install <plugin>")} to add one, or ${formatCliCommand("openclaw plugins list --json")} to inspect raw discovery state.`;
    runtime.log(theme.muted(message));
    return;
  }

  const enabled = installed.reduce((count, plugin) => count + (plugin.enabled ? 1 : 0), 0);
  runtime.log(
    `${theme.heading("Plugins")} ${theme.muted(`(${enabled}/${installed.length} enabled)`)}`,
  );
  runtime.log(theme.muted("Trust is provenance, not a code-safety guarantee."));

  if (!opts.verbose) {
    const tableWidth = getTerminalTableWidth();
    const sourceRoots = resolvePluginSourceRoots({
      workspaceDir: report.workspaceDir,
    });
    const usedRoots = new Set<keyof typeof sourceRoots>();
    const rows = list.map((plugin) => {
      const error = plugin.status === "error" && plugin.error;
      const desc = error
        ? theme.error(terminalText`${error}`)
        : theme.muted(terminalText`${plugin.description ?? ""}`);
      const formattedSource = formatPluginSourceForTable(plugin, sourceRoots);
      if (formattedSource.rootKey) {
        usedRoots.add(formattedSource.rootKey);
      }
      return {
        Name: terminalText`${plugin.name || plugin.id}`,
        ID: plugin.name && plugin.name !== plugin.id ? terminalText`${plugin.id}` : "",
        Format: terminalText`${plugin.format ?? "openclaw"}`,
        Status: formatPluginStatus(plugin),
        Source: desc
          ? `${terminalText`${formattedSource.value}`}\n${desc}`
          : terminalText`${formattedSource.value}`,
        Version: terminalText`${plugin.version ?? ""}`,
        Trust: formatPluginTrustLabel(plugin),
      };
    });

    if (usedRoots.size > 0) {
      runtime.log(theme.muted("Source roots:"));
      for (const key of ["stock", "workspace", "global"] as const) {
        if (!usedRoots.has(key)) {
          continue;
        }
        const dir = sourceRoots[key];
        if (!dir) {
          continue;
        }
        runtime.log(`  ${theme.command(`${key}:`)} ${theme.muted(terminalText`${dir}`)}`);
      }
      runtime.log("");
    }

    runtime.log(
      renderTable({
        width: tableWidth,
        columns: [
          { key: "Name", header: "Name", minWidth: 14, flex: true },
          { key: "ID", header: "ID", minWidth: 10, flex: true },
          { key: "Format", header: "Format", minWidth: 9 },
          { key: "Status", header: "Status", minWidth: 10 },
          { key: "Source", header: "Source", minWidth: 26, flex: true },
          { key: "Version", header: "Version", minWidth: 8 },
          { key: "Trust", header: "Trust", minWidth: 12, flex: true },
        ],
        rows,
      }).trimEnd(),
    );
    return;
  }

  runtime.log(list.map(formatPluginLine).join("\n\n").trim());
}
