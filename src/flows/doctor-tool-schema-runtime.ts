import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { McpToolCatalogDiagnostic } from "../agents/agent-bundle-mcp-catalog.types.js";
import { assignSafeServerNames, TOOL_NAME_SEPARATOR } from "../agents/agent-bundle-mcp-names.js";
import { loadSessionMcpConfig } from "../agents/agent-bundle-mcp-runtime-config.js";
import { isMcpServerUnavailableDiagnostic } from "../agents/agent-bundle-mcp-runtime-shared.js";
import type { BundleMcpToolRuntime } from "../agents/agent-bundle-mcp-types.js";
import { resolveEffectiveToolPolicy } from "../agents/agent-tools.policy.js";
import { resolveConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { applyFinalEffectiveToolPolicy } from "../agents/embedded-agent-runner/effective-tool-policy.js";
import { shouldCreateBundleMcpRuntimeForAttempt } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { partitionMcpServersByConnectionScope } from "../agents/mcp-connection-resolver.js";
import { collectExplicitAllowlist, normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { isUpdateDoctorLintPass } from "../commands/doctor/shared/update-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { appendRuntimePluginToolGrant } from "../plugins/tool-grant-allowlist.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import type { DoctorToolSchemaOptions } from "./doctor-tool-schema-frames.js";
import { HEALTH_FINDING_SEVERITY_RANK, type HealthFinding } from "./health-checks.js";

function bundleMcpRuntimeFailureFinding(
  error: unknown,
  phase: "load" | "normalize",
): HealthFinding {
  return {
    checkId: "core/doctor/runtime-tool-schemas",
    severity: "error",
    message: `Configured MCP tool schema validation could not ${phase} the runtime tool set.`,
    path: "mcp.servers",
    requirement: formatErrorMessage(error),
    fixHint:
      phase === "normalize"
        ? "Fix provider/plugin schema normalization errors, then rerun doctor before relying on assistant tool startup."
        : "Fix or disable the offending MCP server, then rerun doctor before relying on assistant tool startup.",
  };
}

function bundleMcpRuntimeDiagnosticFinding(diagnostic: McpToolCatalogDiagnostic): HealthFinding {
  const unavailable = isMcpServerUnavailableDiagnostic(diagnostic);
  return {
    checkId: "core/doctor/runtime-tool-schemas",
    severity: unavailable ? "warning" : "error",
    ...(unavailable ? { errorCode: "mcp-service-unavailable" } : {}),
    message: `Configured MCP server "${diagnostic.serverName}" could not expose runtime tools for schema validation.`,
    path: `mcp.servers.${diagnostic.serverName}`,
    requirement: diagnostic.message,
    fixHint: diagnostic.launchHint
      ? `${diagnostic.launchHint} After repairs, rerun openclaw doctor.`
      : (diagnostic.promptMessage ??
        (unavailable
          ? "Check the MCP service connection and authentication, then rerun doctor when the service is available."
          : "Fix or disable the offending MCP server, then rerun doctor before relying on assistant tool startup.")),
  };
}

function bundleMcpRequesterInspectionFinding(serverName: string): HealthFinding {
  return {
    checkId: "core/doctor/runtime-tool-schemas",
    severity: "info",
    message: `Configured requester-scoped MCP server "${serverName}" was not checked without an authenticated requester.`,
    path: `mcp.servers.${serverName}`,
    requirement: "authenticated requester context",
    fixHint: "Verify this server from an authenticated agent turn.",
  };
}

function makeBundleMcpDiagnosticSentinel(name: string): AnyAgentTool {
  const sentinel: AnyAgentTool = {
    name,
    label: "Bundle MCP diagnostic",
    description: "Internal doctor sentinel for bundle MCP schema diagnostics.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [], details: {} }),
  };
  setPluginToolMeta(sentinel, { pluginId: "bundle-mcp", optional: false });
  return sentinel;
}

function synthesizeBundleMcpAllowlistSentinelName(params: {
  safeServerName: string;
  allowlistEntry: string;
}): string | undefined {
  const normalized = normalizeToolPolicyName(params.allowlistEntry);
  const serverPrefix = normalizeToolPolicyName(`${params.safeServerName}${TOOL_NAME_SEPARATOR}`);
  if (normalized.startsWith(serverPrefix)) {
    return normalized;
  }
  const separatorIndex = normalized.lastIndexOf(TOOL_NAME_SEPARATOR);
  if (separatorIndex < 0) {
    return undefined;
  }
  const toolPattern = normalized.slice(separatorIndex + TOOL_NAME_SEPARATOR.length);
  if (!toolPattern) {
    return undefined;
  }
  const concreteToolName = toolPattern.replace(/\*/g, "diagnostic").replace(/\?/g, "x");
  return `${params.safeServerName}${TOOL_NAME_SEPARATOR}${concreteToolName}`;
}

function collectBundleMcpDiagnosticSentinels(params: {
  cfg: OpenClawConfig;
  agentId: string;
  modelRef: { provider: string; model: string };
  diagnostic: McpToolCatalogDiagnostic;
}): AnyAgentTool[] {
  const sentinels = [
    makeBundleMcpDiagnosticSentinel(
      `${params.diagnostic.safeServerName}${TOOL_NAME_SEPARATOR}runtime_schema`,
    ),
  ];
  const effectivePolicy = resolveEffectiveToolPolicy({
    config: params.cfg,
    agentId: params.agentId,
    modelProvider: params.modelRef.provider,
    modelId: params.modelRef.model,
  });
  const explicitAllowlist = collectExplicitAllowlist([
    effectivePolicy.globalPolicy,
    effectivePolicy.globalProviderPolicy,
    effectivePolicy.agentPolicy,
    effectivePolicy.agentProviderPolicy,
    effectivePolicy.profileAlsoAllow ? { allow: effectivePolicy.profileAlsoAllow } : undefined,
    effectivePolicy.providerProfileAlsoAllow
      ? { allow: effectivePolicy.providerProfileAlsoAllow }
      : undefined,
  ]);
  for (const entry of explicitAllowlist) {
    const sentinelName = synthesizeBundleMcpAllowlistSentinelName({
      safeServerName: params.diagnostic.safeServerName,
      allowlistEntry: entry,
    });
    if (sentinelName) {
      sentinels.push(makeBundleMcpDiagnosticSentinel(sentinelName));
    }
  }
  return sentinels;
}

function shouldReportBundleMcpRuntimeDiagnostic(params: {
  cfg: OpenClawConfig;
  agentId: string;
  modelRef: { provider: string; model: string };
  diagnostic: McpToolCatalogDiagnostic;
}): boolean {
  return (
    applyFinalEffectiveToolPolicy({
      bundledTools: collectBundleMcpDiagnosticSentinels(params),
      config: params.cfg,
      conversationCapabilityProfile: resolveConversationCapabilityProfile({
        config: params.cfg,
        agentId: params.agentId,
        modelProvider: params.modelRef.provider,
        modelId: params.modelRef.model,
      }),
      warn: () => {},
    }).length > 0
  );
}

export async function collectRuntimeToolSchemaFindings(
  sourceConfig: OpenClawConfig,
  options: DoctorToolSchemaOptions = {},
): Promise<readonly HealthFinding[]> {
  const [
    { captureRuntimeConfig },
    { prepareDoctorToolSchemaFrames },
    { collectAgentRuntimeToolSchemaFindings },
  ] = await Promise.all([
    import("../config/runtime-source-projection.js"),
    import("./doctor-tool-schema-frames.js"),
    import("./doctor-tool-schema-projection.js"),
  ]);
  const cfg = captureRuntimeConfig(sourceConfig);
  const env = options.env ?? process.env;
  await using resources = new AsyncDisposableStack();
  const runWithPluginMetadataSnapshot =
    options.runWithPluginMetadataSnapshot ??
    resources.use(
      (
        await import("../commands/doctor/shared/plugin-metadata-snapshot-scope.js")
      ).createDoctorPluginMetadataSnapshotScope({ env }),
    ).run;
  const { frames, findings } = await prepareDoctorToolSchemaFrames(cfg, {
    ...options,
    env,
    runWithPluginMetadataSnapshot,
  });
  const deferMcpProbes = isUpdateDoctorLintPass(env);
  const deferredServers = new Set<string>();
  const bundleRuntimeByContext = new Map<string, BundleMcpToolRuntime>();
  const bundleRuntimeLoadErrorsByContext = new Map<string, HealthFinding>();
  const reportedBundleRuntimeDiagnostics = new Map<
    string,
    { index: number; finding: HealthFinding }
  >();
  const reportBundleRuntimeDiagnostic = (serverName: string, finding: HealthFinding) => {
    const previous = reportedBundleRuntimeDiagnostics.get(serverName);
    if (
      previous &&
      HEALTH_FINDING_SEVERITY_RANK[previous.finding.severity] >=
        HEALTH_FINDING_SEVERITY_RANK[finding.severity]
    ) {
      return;
    }
    const index = previous?.index ?? findings.length;
    findings[index] = finding;
    reportedBundleRuntimeDiagnostics.set(serverName, { index, finding });
  };
  const reportedBundleRuntimeLoadErrors = new Set<string>();
  const reportedRequesterScopedServers = new Set<string>();
  let inspection:
    | Awaited<ReturnType<typeof import("../plugins/tools.js").acquirePluginToolInspectionRegistry>>
    | undefined;
  try {
    if (frames.length > 0) {
      try {
        const [{ acquirePluginToolInspectionRegistry }, { resolvePluginRuntimeLoadContext }] =
          await Promise.all([
            import("../plugins/tools.js"),
            import("../plugins/runtime/load-context.resolve.js"),
          ]);
        inspection = await runWithPluginMetadataSnapshot({ config: cfg }, () =>
          acquirePluginToolInspectionRegistry({
            loadContext: resolvePluginRuntimeLoadContext({ config: cfg, env }),
            runWithPluginMetadataSnapshot,
            scopes: frames.map((frame) => ({
              context: {
                config: cfg,
                runtimeConfig: cfg,
                agentId: frame.agentId,
                agentDir: frame.agentDir,
                workspaceDir: frame.workspaceDir,
              },
              env,
              allowGatewaySubagentBinding: true,
              toolAllowlist: appendRuntimePluginToolGrant(
                frame.capabilityProfile.policy.explicitToolAllowlist,
                frame.capabilityProfile.policy.runtimePluginToolGrant,
              ),
              toolDenylist: frame.capabilityProfile.policy.explicitToolDenylist,
            })),
          }),
        );
      } catch (error) {
        findings.push({
          checkId: "core/doctor/runtime-tool-schemas",
          severity: "warning",
          message: "Runtime tool schema inspection could not prepare plugin registrations.",
          requirement: formatErrorMessage(error),
          fixHint: "Fix plugin loading errors, then rerun doctor to inspect active tools.",
        });
        return findings;
      }
      const registry = inspection.registry;
      for (const plugin of registry?.plugins ?? []) {
        if (plugin.status === "error") {
          const migration = registry?.diagnostics.find(
            (diagnostic) =>
              diagnostic.pluginId === plugin.id && diagnostic.code === "plugin-state-migration",
          );
          findings.push({
            checkId: "core/doctor/runtime-tool-schemas",
            severity: "warning",
            message: migration
              ? `Plugin ${plugin.id} tool schemas were not inspected because its data/settings upgrade is unfinished.`
              : `Plugin ${plugin.id} tool schemas were not inspected because registration failed.`,
            path: `plugins.entries.${plugin.id}`,
            target: plugin.id,
            requirement: migration?.code ?? plugin.error ?? "plugin-registration-failed",
            fixHint: migration?.message ?? "Fix or disable the plugin, then rerun doctor.",
          });
        }
      }
    }
    const toolRegistry = inspection?.registry ?? createEmptyPluginRegistry();
    for (const frame of frames) {
      const { agentId, agentDir, workspaceDir, modelRef, model } = frame;
      const collectForAgent = async () => {
        findings.push(
          ...(await withPluginRuntimeRegistryScope(inspection?.registry, () =>
            collectAgentRuntimeToolSchemaFindings({ ...frame, cfg, toolRegistry }),
          )),
        );
        if (!shouldCreateBundleMcpRuntimeForAttempt({ toolsEnabled: true })) {
          return;
        }
        const fullMcpConfig = loadSessionMcpConfig({
          workspaceDir,
          cfg,
          logDiagnostics: false,
        });
        if (deferMcpProbes) {
          for (const serverName of Object.keys(fullMcpConfig.loaded.mcpServers)) {
            if (deferredServers.has(serverName)) {
              continue;
            }
            deferredServers.add(serverName);
            findings.push({
              checkId: "core/doctor/runtime-tool-schemas",
              severity: "warning",
              message: `MCP server "${sanitizeTerminalText(serverName)}" was not started for update validation. Run \`openclaw doctor --lint --only core/doctor/runtime-tool-schemas\` after the update to inspect its tools.`,
              path: `mcp.servers.${serverName}`,
            });
          }
          return;
        }
        const safeServerNamesByServer = assignSafeServerNames(
          Object.keys(fullMcpConfig.loaded.mcpServers),
        );
        const { requesterScopedServerNames } = partitionMcpServersByConnectionScope(
          fullMcpConfig.loaded.mcpServers,
        );
        for (const serverName of requesterScopedServerNames) {
          if (reportedRequesterScopedServers.has(serverName)) {
            continue;
          }
          const diagnostic: McpToolCatalogDiagnostic = {
            serverName,
            safeServerName: safeServerNamesByServer.get(serverName) ?? serverName,
            launchSummary: "requester-scoped connection",
            message: "authenticated requester context required",
          };
          if (shouldReportBundleMcpRuntimeDiagnostic({ cfg, agentId, modelRef, diagnostic })) {
            findings.push(bundleMcpRequesterInspectionFinding(serverName));
            reportedRequesterScopedServers.add(serverName);
          }
        }
        const excludeServerNames = new Set(requesterScopedServerNames);
        for (const [serverName, server] of Object.entries(fullMcpConfig.loaded.mcpServers)) {
          if (excludeServerNames.has(serverName) || server.auth !== "oauth") {
            continue;
          }
          excludeServerNames.add(serverName);
          const diagnostic: McpToolCatalogDiagnostic = {
            serverName,
            safeServerName: safeServerNamesByServer.get(serverName) ?? serverName,
            launchSummary: "OAuth inspection deferred",
            message: "OAuth refresh requires durable credential ownership",
          };
          if (shouldReportBundleMcpRuntimeDiagnostic({ cfg, agentId, modelRef, diagnostic })) {
            reportBundleRuntimeDiagnostic(serverName, {
              checkId: "core/doctor/runtime-tool-schemas",
              severity: "info",
              message: `Configured MCP server "${serverName}" was not checked during read-only inspection because OAuth may rotate external credentials.`,
              path: `mcp.servers.${serverName}`,
              fixHint:
                "For configured servers, run `openclaw mcp probe <name>` against the serving configuration. Validate plugin-provided or agent-local MCP servers from an authenticated serving-agent turn so refreshed credentials persist with their owner.",
            });
          }
        }
        const staticMcpConfig = loadSessionMcpConfig({
          workspaceDir,
          cfg,
          logDiagnostics: false,
          excludeServerNames,
          safeServerNamesByServer,
        });
        const runtimeContext = staticMcpConfig.fingerprint;
        if (
          !bundleRuntimeByContext.has(runtimeContext) &&
          !bundleRuntimeLoadErrorsByContext.has(runtimeContext)
        ) {
          try {
            const { createBundleMcpToolRuntime } =
              await import("../agents/agent-bundle-mcp-tools.js");
            bundleRuntimeByContext.set(
              runtimeContext,
              await createBundleMcpToolRuntime({
                workspaceDir,
                agentDir,
                cfg,
                excludeServerNames,
                safeServerNamesByServer,
              }),
            );
          } catch (error) {
            bundleRuntimeLoadErrorsByContext.set(
              runtimeContext,
              bundleMcpRuntimeFailureFinding(error, "load"),
            );
          }
        }
        const bundleRuntimeLoadError = bundleRuntimeLoadErrorsByContext.get(runtimeContext);
        if (bundleRuntimeLoadError) {
          if (!reportedBundleRuntimeLoadErrors.has(runtimeContext)) {
            findings.push(bundleRuntimeLoadError);
            reportedBundleRuntimeLoadErrors.add(runtimeContext);
          }
          return;
        }
        const bundleRuntime = bundleRuntimeByContext.get(runtimeContext);
        if (bundleRuntime) {
          const policyActiveDiagnostics = (bundleRuntime.diagnostics ?? []).filter((diagnostic) =>
            shouldReportBundleMcpRuntimeDiagnostic({ cfg, agentId, modelRef, diagnostic }),
          );
          for (const diagnostic of policyActiveDiagnostics) {
            reportBundleRuntimeDiagnostic(
              diagnostic.serverName,
              bundleMcpRuntimeDiagnosticFinding(diagnostic),
            );
          }
          findings.push(
            ...(await (async (): Promise<readonly HealthFinding[]> => {
              const { collectNormalizedToolSchemaFindings } =
                await import("./doctor-tool-schema-projection.js");
              const activeBundleTools = applyFinalEffectiveToolPolicy({
                bundledTools: bundleRuntime.tools,
                config: cfg,
                conversationCapabilityProfile: resolveConversationCapabilityProfile({
                  config: cfg,
                  agentId,
                  modelProvider: modelRef.provider,
                  modelId: modelRef.model,
                }),
                warn: () => {},
              });
              return collectNormalizedToolSchemaFindings({
                cfg,
                agentId,
                workspaceDir,
                modelRef,
                model,
                tools: activeBundleTools,
                normalizationFailureFinding: (error) =>
                  bundleMcpRuntimeFailureFinding(error, "normalize"),
              });
            })()),
          );
        }
      };
      await runWithPluginMetadataSnapshot({ config: cfg, workspaceDir }, collectForAgent);
    }
  } finally {
    const cleanup = await Promise.allSettled(
      [...bundleRuntimeByContext.values()].map(async (runtime) => await runtime.dispose()),
    );
    for (const outcome of cleanup) {
      if (outcome.status === "rejected") {
        findings.push({
          checkId: "core/doctor/runtime-tool-schemas",
          severity: "error",
          message: "Configured MCP tool schema inspection could not confirm child-process cleanup.",
          path: "mcp.servers",
          requirement: formatErrorMessage(outcome.reason),
          fixHint: "Inspect or stop the configured MCP server processes, then rerun doctor.",
        });
      }
    }
    if (inspection && options.deferInspectionDisposal) {
      const resource = inspection;
      resources.defer(() => resource.release());
      const deferredResources = resources.move();
      let disposalDeferred = false;
      try {
        options.deferInspectionDisposal(() => deferredResources.disposeAsync());
        disposalDeferred = true;
      } finally {
        if (!disposalDeferred) {
          await deferredResources.disposeAsync();
        }
      }
    } else {
      try {
        await inspection?.release();
      } catch (error) {
        findings.push({
          checkId: "core/doctor/runtime-tool-schemas",
          severity: "warning",
          message: "Runtime tool schema inspection could not confirm plugin cleanup.",
          requirement: formatErrorMessage(error),
          fixHint: "Inspect the plugin cleanup error, then rerun doctor.",
        });
      }
    }
  }
  return findings;
}
