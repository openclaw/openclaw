import { isBlockedHookDiagnosticReported } from "../plugins/blocked-hook-diagnostics.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";

type StatusPluginDependencyStatus = {
  hasDependencies?: boolean;
  requiredInstalled?: boolean;
  missing?: string[];
};

export type PluginHealthRecord = {
  id: string;
  status?: "loaded" | "disabled" | "error";
  enabled?: boolean;
  error?: string;
  dependencyStatus?: StatusPluginDependencyStatus;
  failurePhase?: string;
};

export type PluginDiagnosticRecord = Pick<
  PluginDiagnostic,
  "level" | "message" | "pluginId" | "code"
>;

type ContextEngineQuarantineRecord = {
  engineId: string;
  owner?: string;
  operation: string;
  reason: string;
  failedAt: Date | number;
};

type RuntimeToolQuarantineRecord = {
  toolName: string;
  owner?: string;
  reason: string;
  failedAt: Date | number;
};

export type PluginCompatibilityHealthNotice = {
  pluginId: string;
  severity: "warn" | "info";
  message: string;
  code?: string;
};

export type ChannelPluginFailureRecord = {
  channelId: string;
  pluginId?: string;
  message: string;
  source?: string;
};

/**
 * A typed hook the plugin registry refused to register. `api.on()` returns void,
 * so the owning plugin never learns it was refused and keeps behaving as if the
 * handler is live; this section is where an operator or agent can check.
 */
export type BlockedPluginHookRecord = {
  pluginId: string;
  hookName: string;
  reason: string;
  severity: "warn" | "error";
  message: string;
};

export type StatusPluginHealthSnapshot = {
  plugins: PluginHealthRecord[];
  diagnostics: PluginDiagnosticRecord[];
  contextEngineQuarantines: ContextEngineQuarantineRecord[];
  runtimeToolQuarantines?: RuntimeToolQuarantineRecord[];
  compatibilityNotices?: PluginCompatibilityHealthNotice[];
  channelPluginFailures?: ChannelPluginFailureRecord[];
  blockedHooks?: BlockedPluginHookRecord[];
  runtimeLoadedPluginIds?: string[];
  shouldRunPluginIds?: string[];
  unregisteredMemoryEmbeddingProviders?: Array<{
    configuredId: string;
    source: "provider" | "fallback";
  }>;
};

export function dedupePluginDiagnostics(
  diagnostics: readonly PluginDiagnosticRecord[],
): PluginDiagnosticRecord[] {
  return dedupeByKey(diagnostics, (entry) =>
    JSON.stringify([entry.level, entry.pluginId ?? "", entry.code ?? "", entry.message]),
  );
}

export function dedupeChannelPluginFailures(
  failures: readonly ChannelPluginFailureRecord[],
): ChannelPluginFailureRecord[] {
  return dedupeByKey(failures, (entry) =>
    JSON.stringify([entry.channelId, entry.pluginId ?? "", entry.message]),
  );
}

export function mergeStatusPluginHealthSnapshots(
  installed: StatusPluginHealthSnapshot,
  runtime: StatusPluginHealthSnapshot,
): StatusPluginHealthSnapshot {
  const installedPlugins = installed.plugins;
  const runtimePlugins = runtime.plugins;
  const merged = new Map<string, PluginHealthRecord>();
  for (const plugin of installedPlugins) {
    merged.set(plugin.id, plugin);
  }
  for (const plugin of runtimePlugins) {
    const existing = merged.get(plugin.id);
    merged.set(plugin.id, {
      id: plugin.id,
      status: plugin.status ?? existing?.status,
      enabled: plugin.enabled ?? existing?.enabled,
      error: plugin.error ?? existing?.error,
      dependencyStatus: plugin.dependencyStatus ?? existing?.dependencyStatus,
      failurePhase: plugin.failurePhase ?? existing?.failurePhase,
    });
  }
  return {
    plugins: [...merged.values()],
    diagnostics: dedupePluginDiagnostics([...installed.diagnostics, ...runtime.diagnostics]),
    contextEngineQuarantines: [
      ...installed.contextEngineQuarantines,
      ...runtime.contextEngineQuarantines,
    ],
    runtimeToolQuarantines: [
      ...(installed.runtimeToolQuarantines ?? []),
      ...(runtime.runtimeToolQuarantines ?? []),
    ],
    channelPluginFailures: dedupeChannelPluginFailures([
      ...(installed.channelPluginFailures ?? []),
      ...(runtime.channelPluginFailures ?? []),
    ]),
    compatibilityNotices: dedupeByKey(
      [...(installed.compatibilityNotices ?? []), ...(runtime.compatibilityNotices ?? [])],
      (entry) => JSON.stringify([entry.pluginId, entry.severity, entry.code ?? "", entry.message]),
    ),
    blockedHooks: [...(installed.blockedHooks ?? []), ...(runtime.blockedHooks ?? [])],
    runtimeLoadedPluginIds: runtime.runtimeLoadedPluginIds,
  };
}

function hasDependencyIssue(plugin: PluginHealthRecord): boolean {
  return (
    plugin.enabled !== false &&
    plugin.dependencyStatus?.hasDependencies === true &&
    plugin.dependencyStatus.requiredInstalled === false
  );
}

function shouldSuppressChannelPluginDiagnostic(
  diagnostic: PluginDiagnosticRecord,
  channelPluginFailures: readonly ChannelPluginFailureRecord[],
): boolean {
  if (!isChannelPluginFailureDiagnostic(diagnostic)) {
    return false;
  }
  // Only suppress when the failure is actually reported in the channel
  // section; otherwise the diagnostic must still count as a problem.
  return channelPluginFailures.some(
    (failure) =>
      failure.message === diagnostic.message &&
      (failure.pluginId == null ||
        diagnostic.pluginId == null ||
        failure.pluginId === diagnostic.pluginId),
  );
}

function getReportableDiagnostics(snapshot: StatusPluginHealthSnapshot): PluginDiagnosticRecord[] {
  const channelPluginFailures = snapshot.channelPluginFailures ?? [];
  const blockedHooks = snapshot.blockedHooks ?? [];
  return snapshot.diagnostics.filter(
    (entry) =>
      // Same rule as channel failures: only suppress when the blocked-hook section
      // actually reports it, so a diagnostic without a matching record still counts.
      !shouldSuppressChannelPluginDiagnostic(entry, channelPluginFailures) &&
      !isBlockedHookDiagnosticReported(entry, blockedHooks),
  );
}

function countProblemDiagnostics(diagnostics: readonly PluginDiagnosticRecord[]): {
  errors: number;
  warnings: number;
} {
  return {
    errors: diagnostics.filter((entry) => entry.level === "error").length,
    warnings: diagnostics.filter((entry) => entry.level === "warn").length,
  };
}

export function isChannelPluginFailureDiagnostic(diagnostic: PluginDiagnosticRecord): boolean {
  return diagnostic.level === "error" && diagnostic.code === "channel-setup-failure";
}

export function formatCompactPluginHealthLine(
  snapshot: StatusPluginHealthSnapshot,
): string | undefined {
  // Only the implicit refusal (severity "error") is a problem chip; hooks the
  // operator deliberately denied are steady state and stay off the compact line.
  const blockedHookErrors = (snapshot.blockedHooks ?? []).filter(
    (entry) => entry.severity === "error",
  ).length;
  const counts: Array<[number, string]> = [
    [snapshot.plugins.filter((plugin) => plugin.status === "error").length, "plugin error"],
    [snapshot.contextEngineQuarantines.length, "context engine quarantine"],
    [snapshot.runtimeToolQuarantines?.length ?? 0, "runtime tool quarantine"],
    [snapshot.channelPluginFailures?.length ?? 0, "channel plugin failure"],
    [blockedHookErrors, "blocked hook"],
    [snapshot.plugins.filter(hasDependencyIssue).length, "dependency issue"],
    [countProblemDiagnostics(getReportableDiagnostics(snapshot)).errors, "diagnostic error"],
  ];
  const parts = counts
    .filter(([count]) => count > 0)
    .map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`);

  return parts.length === 0 ? undefined : `⚠️ Plugins: ${parts.join(" · ")}`;
}

function formatPluginList(ids: readonly string[], limit: number): string {
  const visible = ids.slice(0, limit).join(", ");
  return ids.length > limit ? `${visible}, +${ids.length - limit} more` : visible;
}

function byLocale(left: string, right: string): number {
  return left.localeCompare(right);
}

export function formatDetailedPluginHealth(snapshot: StatusPluginHealthSnapshot): string {
  const statusLoaded = snapshot.plugins.filter((plugin) => plugin.status === "loaded");
  const runtimeLoadedIds = snapshot.runtimeLoadedPluginIds;
  const runtimeLoaded = runtimeLoadedIds ? new Set(runtimeLoadedIds) : undefined;
  const loaded = (runtimeLoadedIds ?? statusLoaded.map((plugin) => plugin.id)).toSorted(byLocale);
  const explainedPluginIds = new Set(
    snapshot.plugins
      .filter((plugin) => plugin.status === "error" || plugin.status === "disabled")
      .map((plugin) => plugin.id),
  );
  const shouldRunNotLoaded =
    snapshot.shouldRunPluginIds && runtimeLoaded
      ? snapshot.shouldRunPluginIds
          .filter((id) => !runtimeLoaded.has(id) && !explainedPluginIds.has(id))
          // oxlint-disable-next-line unicorn/no-array-sort -- filter created this private array.
          .sort(byLocale)
      : [];
  const shouldRunNotLoadedSet = new Set(shouldRunNotLoaded);
  const installedNotActive = runtimeLoaded
    ? statusLoaded
        .filter((plugin) => !runtimeLoaded.has(plugin.id))
        .map((plugin) => plugin.id)
        .filter((id) => !shouldRunNotLoadedSet.has(id))
        // oxlint-disable-next-line unicorn/no-array-sort -- filter created this private array.
        .sort(byLocale)
    : [];
  const disabledPlugins = snapshot.plugins
    .filter((plugin) => plugin.status === "disabled")
    // oxlint-disable-next-line unicorn/no-array-sort -- filter created this private array.
    .sort((left, right) => byLocale(left.id, right.id));
  const errors = snapshot.plugins
    .filter((plugin) => plugin.status === "error")
    // oxlint-disable-next-line unicorn/no-array-sort -- filter created this private array.
    .sort((left, right) => byLocale(left.id, right.id));
  const dependencyIssues = snapshot.plugins
    .filter(hasDependencyIssue)
    // oxlint-disable-next-line unicorn/no-array-sort -- filter created this private array.
    .sort((left, right) => byLocale(left.id, right.id));
  const diagnostics = getReportableDiagnostics(snapshot);
  const diagnosticCounts = countProblemDiagnostics(diagnostics);
  const contextEngineQuarantines = snapshot.contextEngineQuarantines.toSorted((left, right) =>
    byLocale(left.engineId, right.engineId),
  );
  const runtimeToolQuarantines = (snapshot.runtimeToolQuarantines ?? []).toSorted((left, right) =>
    byLocale(left.toolName, right.toolName),
  );
  const compatibilityNotices = (snapshot.compatibilityNotices ?? []).toSorted((left, right) =>
    byLocale(left.pluginId, right.pluginId),
  );
  const channelPluginFailures = (snapshot.channelPluginFailures ?? []).toSorted((left, right) =>
    byLocale(left.channelId, right.channelId),
  );
  // Errors first so the accidental refusals lead, then stable by plugin/hook.
  const blockedHooks = (snapshot.blockedHooks ?? []).toSorted(
    (left, right) =>
      Number(right.severity === "error") - Number(left.severity === "error") ||
      byLocale(left.pluginId, right.pluginId) ||
      byLocale(left.hookName, right.hookName),
  );
  const unregisteredMemoryProviders = (
    snapshot.unregisteredMemoryEmbeddingProviders ?? []
  ).toSorted(
    (left, right) =>
      byLocale(left.configuredId, right.configuredId) || byLocale(left.source, right.source),
  );
  const lines = [
    formatCompactPluginHealthLine(snapshot) ?? "🔌 Plugins: OK",
    `Loaded: ${loaded.length}${loaded.length > 0 ? ` (${formatPluginList(loaded, 8)})` : ""}`,
    `Disabled: ${disabledPlugins.length}`,
  ];

  function appendSection<T>(
    label: string,
    entries: readonly T[],
    format: (entry: T) => string,
  ): void {
    if (entries.length > 0) {
      lines.push(`${label}: ${entries.length}`, ...entries.slice(0, 8).map(format));
    }
  }

  if (disabledPlugins.length > 0) {
    const disabledByReason = new Map<string, string[]>();
    for (const plugin of disabledPlugins) {
      const reason = plugin.error ?? "disabled";
      const ids = disabledByReason.get(reason);
      if (ids) {
        ids.push(plugin.id);
      } else {
        disabledByReason.set(reason, [plugin.id]);
      }
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- The Map spread is a private array.
    const reasonEntries = [...disabledByReason.entries()].sort((left, right) =>
      byLocale(left[0], right[0]),
    );
    lines.push(
      ...reasonEntries
        .slice(0, 8)
        .map(([reason, ids]) => `- ${reason}: ${ids.length} (${formatPluginList(ids, 8)})`),
    );
    if (reasonEntries.length > 8) {
      lines.push(`- +${reasonEntries.length - 8} more reasons`);
    }
  }

  if (installedNotActive.length > 0) {
    lines.push(
      `Installed (not active): ${installedNotActive.length} (${formatPluginList(installedNotActive, 8)})`,
    );
  }

  if (shouldRunNotLoaded.length > 0) {
    lines.push(
      `Configured to run but not loaded: ${shouldRunNotLoaded.length} (${formatPluginList(shouldRunNotLoaded, 8)})`,
    );
  }

  if (unregisteredMemoryProviders.length > 0) {
    const display = unregisteredMemoryProviders.map(
      (entry) => `${entry.configuredId} (memorySearch.${entry.source})`,
    );
    lines.push(
      `Configured memory provider not registered: ${unregisteredMemoryProviders.length} (${formatPluginList(display, 8)})`,
    );
  }

  appendSection("Errors", errors, (plugin) => {
    const phase = plugin.failurePhase ? ` [${plugin.failurePhase}]` : "";
    return `- ${plugin.id}${phase}: ${plugin.error ?? "failed to load"}`;
  });

  appendSection("Context engine quarantines", contextEngineQuarantines, (entry) => {
    const owner = entry.owner ? ` owner=${entry.owner}` : "";
    return `- ${entry.engineId}${owner} during ${entry.operation}: ${entry.reason}`;
  });

  appendSection("Runtime tool quarantines", runtimeToolQuarantines, (entry) => {
    const owner = entry.owner ? ` owner=${entry.owner}` : "";
    return `- ${entry.toolName}${owner}: ${entry.reason}`;
  });

  appendSection("Channel plugin failures", channelPluginFailures, (entry) => {
    const plugin = entry.pluginId ? ` plugin=${entry.pluginId}` : "";
    const source = entry.source ? ` [${entry.source}]` : "";
    return `- ${entry.channelId}${plugin}${source}: ${entry.message}`;
  });

  if (blockedHooks.length > 0) {
    // The registry refused these registrations and api.on() could not tell the
    // plugin, so this section is the only post-startup answer to "is any hook of
    // mine refused?". The full message carries the config path and the remedy.
    lines.push(
      `Blocked plugin hooks: ${blockedHooks.length}`,
      ...blockedHooks
        .slice(0, 8)
        .map(
          (entry) =>
            `- ${entry.severity.toUpperCase()} ${entry.pluginId} ${entry.hookName} [${entry.reason}]: ${entry.message}`,
        ),
    );
    if (blockedHooks.length > 8) {
      lines.push(`- +${blockedHooks.length - 8} more blocked hooks`);
    }
  }

  appendSection("Dependency issues", dependencyIssues, (plugin) => {
    const missing = plugin.dependencyStatus?.missing ?? [];
    return `- ${plugin.id}: missing ${missing.join(", ") || "required dependencies"}`;
  });

  if (diagnosticCounts.errors > 0 || diagnosticCounts.warnings > 0) {
    lines.push(
      `Diagnostics: ${diagnosticCounts.errors} errors · ${diagnosticCounts.warnings} warnings`,
    );
    for (const diagnostic of diagnostics.filter((entry) => entry.level !== "info").slice(0, 8)) {
      const target = diagnostic.pluginId ? `${diagnostic.pluginId}: ` : "";
      lines.push(`- ${diagnostic.level.toUpperCase()} ${target}${diagnostic.message}`);
    }
  }

  appendSection(
    "Information",
    diagnostics.filter((entry) => entry.level === "info"),
    (diagnostic) => {
      const target = diagnostic.pluginId ? `${diagnostic.pluginId}: ` : "";
      return `- INFO ${target}${diagnostic.message}`;
    },
  );

  appendSection("Compatibility notices", compatibilityNotices, (notice) => {
    const code = notice.code ? ` [${notice.code}]` : "";
    return `- ${notice.severity.toUpperCase()} ${notice.pluginId}${code}: ${notice.message}`;
  });

  lines.push("Full inventory: /plugins list");
  return lines.join("\n");
}
