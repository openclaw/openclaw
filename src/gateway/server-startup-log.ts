import { normalizeSortedUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import chalk from "chalk";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { formatFastModeValue, resolveFastModeState } from "../agents/fast-mode.js";
import { resolveConfiguredModelRef } from "../agents/model-selection-shared.js";
import {
  buildThinkingCatalog,
  resolveConfiguredThinkingDefaultCore,
} from "../agents/model-thinking-default-core.js";
import { resolveThinkingDefault } from "../agents/model-thinking-default.js";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatGatewayNodePrefixStartupWarning } from "../daemon/node-version-prefix.js";
import {
  inspectGatewayServiceInstallationDrift,
  summarizeGatewayServiceLayout,
} from "../daemon/service-layout.js";
import {
  ensureSqliteLibrarySelected,
  getSqliteRuntimeCapabilities,
} from "../infra/bun-sqlite-library.js";
import { resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { getTrackedWorkerLifecycleSnapshot } from "../infra/worker-cpu.js";
import { getWorkerComputeCapacity } from "../infra/worker-task-capacity.js";
import { getResolvedLoggerSettings } from "../logging.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { collectEnabledInsecureOrDangerousFlagsFromCurrentSnapshot } from "../security/dangerous-config-flags-current.js";
import { VERSION } from "../version.js";

/** Emit startup summary lines after Gateway bind and plugin loading complete. */
export async function logGatewayStartup(params: {
  cfg: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  manifestRecords: readonly PluginManifestRecord[];
  loadedPluginIds: readonly string[];
  startupStartedAt?: number;
  log: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string) => void };
  isNixMode: boolean;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
}) {
  const agentModel = resolveConfiguredModelRef({
    cfg: params.cfg,
    agentId: tryResolveAmbientOwnerAgentId(params.cfg),
    defaultProvider: DEFAULT_PROVIDER,
  });
  if (agentModel) {
    const agentModelLog = formatAgentModelStartupLogLine({ cfg: params.cfg, ...agentModel });
    params.log.info(agentModelLog.message, {
      consoleMessage: agentModelLog.consoleMessage,
    });
  } else {
    params.log.info(
      "agent model: not configured (choose one in Settings → Models or run `openclaw models set <provider/model>`)",
    );
  }
  const startupDurationMs =
    typeof params.startupStartedAt === "number" ? Date.now() - params.startupStartedAt : null;
  const startupDurationLabel =
    startupDurationMs == null ? null : `${(startupDurationMs / 1000).toFixed(1)}s`;
  params.log.info(
    `http server listening (${formatReadyDetails(params.loadedPluginIds, startupDurationLabel)})`,
  );
  params.log.info(`log file: ${(await getResolvedLoggerSettings()).file ?? "unavailable"}`);
  params.log.info(
    "Older local CLI/SDK versions can bypass Gateway state mutation routing. Use matching CLI/SDK and Gateway versions; direct state writes from another process while this Gateway owns state are unsupported.",
  );
  try {
    const cliPath = resolveExecutableFromPathEnv(
      "openclaw",
      resolveEnvironmentValue(params.env, "PATH") ?? "",
      params.env,
      { useCache: false },
    );
    if (cliPath) {
      // PATH usually holds a link named `openclaw` (npm's bin link, a converted install's shim).
      // Node runs the file it points at, so its `openclaw.mjs` forwards through a launcher
      // marker; read that target, or the link's own name hides the forward.
      const cliEntry = await realpathOrResolve(cliPath);
      const [gatewayRoot, cli] = await Promise.all([
        resolveOpenClawPackageRoot({ moduleUrl: import.meta.url }),
        summarizeGatewayServiceLayout({ programArguments: [cliEntry, "gateway"] }),
      ]);
      if (
        gatewayRoot &&
        cli?.packageRootReal &&
        cli.packageVersion &&
        ((await inspectGatewayServiceInstallationDrift(cli, gatewayRoot)) ||
          cli.packageVersion !== VERSION)
      ) {
        params.log.warn(
          `PATH CLI ${cli.packageVersion} at ${cli.packageRootReal} differs from this Gateway ${VERSION} at ${gatewayRoot}. Run openclaw update or use the CLI from ${gatewayRoot}.`,
        );
      }
    }
  } catch {
    // Optional PATH/package inspection must never prevent Gateway startup.
  }
  try {
    const packageRoot = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
    const nodePrefixSkew = packageRoot
      ? formatGatewayNodePrefixStartupWarning({ nodePath: process.execPath, packageRoot })
      : undefined;
    if (nodePrefixSkew) {
      params.log.warn(nodePrefixSkew);
    }
  } catch {
    // Version-prefix detection must never prevent Gateway startup.
  }
  const sqliteLibrary = ensureSqliteLibrarySelected();
  params.log.info(
    `native runtime: ${JSON.stringify({
      pid: process.pid,
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      bun: process.versions.bun,
      v8: process.versions.v8,
      uv: process.versions.uv,
      openssl: process.versions.openssl,
      sqlite: sqliteLibrary.source === "runtime" ? process.versions.sqlite : sqliteLibrary.version,
      sqliteClose: getSqliteRuntimeCapabilities(),
    })}`,
  );
  params.log.info(
    `worker startup state: ${JSON.stringify({
      ...getTrackedWorkerLifecycleSnapshot(),
      compute: getWorkerComputeCapacity().getSnapshot(),
    })}`,
  );
  if (sqliteLibrary.source !== "runtime") {
    params.log.info(
      `SQLite: using ${sanitizeForLog(sqliteLibrary.path)} (${sqliteLibrary.version}, extension loading enabled)`,
    );
  } else if (sqliteLibrary.ignoredOverride) {
    params.log.warn(`SQLite: ${sqliteLibrary.ignoredOverride}; override ignored`);
  }
  if (params.isNixMode) {
    params.log.info("gateway: running in Nix mode (config managed externally)");
  }

  const { cfg, activationSourceConfig, ambientEnvTriggers, env, manifestRecords } = params;
  const [blockerModule, presencePolicyModule] = await Promise.all([
    import("../commands/doctor/shared/channel-plugin-blockers.js"),
    import("../plugins/channel-presence-policy.js"),
  ]);
  const hits = blockerModule.scanConfiguredChannelPluginBlockers(cfg, env, activationSourceConfig, {
    manifestRecords,
    ambientEnvTriggers,
  });
  const blockerWarnings = blockerModule
    .collectConfiguredChannelPluginBlockerWarnings(hits)
    .map((warning) => `configured channel warning: ${warning.replace(/^[-]\s*/u, "")}`);
  const missingOwnerWarnings = presencePolicyModule
    .resolveConfiguredChannelPresencePolicy({
      config: cfg,
      activationSourceConfig,
      env,
      includePersistedAuthState: false,
      ambientEnvTriggers,
      manifestRecords,
    })
    .filter((entry) => !entry.effective && entry.blockedReasons.includes("no-channel-owner"))
    .map((entry) => {
      const channelId = sanitizeForLog(entry.channelId);
      const reasons = normalizeSortedUniqueStringEntries(entry.blockedReasons).join(", ");
      return (
        `configured channel warning: channels.${channelId} is configured but no channel plugin ` +
        `is installed or loadable (${reasons}). Run \`openclaw doctor --fix\` or install the ` +
        "channel plugin before relying on this channel."
      );
    });
  const suppressedAmbientChannelIds =
    ambientEnvTriggers === "suppress"
      ? presencePolicyModule.listAmbientOnlyConfiguredChannelIds({
          config: cfg,
          activationSourceConfig,
          env,
          includePersistedAuthState: false,
          manifestRecords,
        })
      : [];
  const suppressionWarning =
    suppressedAmbientChannelIds.length > 0
      ? [formatSuppressedAmbientChannelsStartupWarning(suppressedAmbientChannelIds)]
      : [];
  for (const warning of [...suppressionWarning, ...blockerWarnings, ...missingOwnerWarnings]) {
    params.log.warn(warning);
  }

  const enabledDangerousFlags =
    collectEnabledInsecureOrDangerousFlagsFromCurrentSnapshot(params.cfg) ??
    (await import("../security/dangerous-config-flags.js")).collectEnabledInsecureOrDangerousFlags(
      params.cfg,
    );
  if (enabledDangerousFlags.length > 0) {
    const warning =
      `security warning: dangerous config flags enabled: ${enabledDangerousFlags.join(", ")}. ` +
      "Run `openclaw security audit`.";
    params.log.warn(warning);
  }
  // Not a dangerous flag; the audit owns its marker (security.audit.suppressions.active),
  // and this keeps hidden findings visible in the startup log.
  const auditSuppressionCount = params.cfg.security?.audit?.suppressions?.length ?? 0;
  if (auditSuppressionCount > 0) {
    params.log.warn(
      `security warning: security.audit.suppressions configured (${auditSuppressionCount}); ` +
        "audit output is filtered. Run `openclaw security audit --json` to review suppressedFindings.",
    );
  }
}

/** Format the startup model line from the model ref already selected by the caller. */
function formatAgentModelStartupLogLine(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
}): { message: string; consoleMessage: string } {
  const modelRef = `${params.provider}/${params.model}`;
  const modelDetails = formatAgentModelStartupDetails(params);
  return {
    message: `agent model: ${modelRef} (${modelDetails})`,
    consoleMessage: `agent model: ${chalk.whiteBright(modelRef)} (${modelDetails})`,
  };
}

function formatAgentModelStartupDetails(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
}): string {
  const soleAgentId = tryResolveAmbientOwnerAgentId(params.cfg);
  let thinking = resolveConfiguredThinkingDefaultCore({ ...params, agentId: soleAgentId });
  if (thinking === undefined) {
    const configuredCatalog = buildThinkingCatalog(params);
    // Catalog reasoning=false is authoritative; avoid loading provider policy artifacts
    // only to discard their default below.
    if (
      configuredCatalog.some(
        (entry) =>
          entry.provider === params.provider &&
          entry.id === params.model &&
          entry.reasoning === false,
      )
    ) {
      thinking = "off";
    } else {
      thinking = resolveThinkingDefault({
        cfg: params.cfg,
        agentId: soleAgentId,
        provider: params.provider,
        model: params.model,
        catalog: configuredCatalog,
      });
    }
  }
  const fast = resolveFastModeState({
    cfg: params.cfg,
    provider: params.provider,
    model: params.model,
    agentId: soleAgentId,
  });

  return `thinking=${thinking}, fast=${formatFastModeValue(fast.mode)}`;
}

function formatSuppressedAmbientChannelsStartupWarning(channelIds: readonly string[]): string {
  const safeChannelIds = normalizeSortedUniqueStringEntries(channelIds).map((channelId) =>
    sanitizeForLog(channelId),
  );
  return (
    `gateway suppressed ambient channel auto-configuration for ${safeChannelIds.length} ` +
    `${safeChannelIds.length === 1 ? "channel" : "channels"}: ${safeChannelIds.join(", ")}. ` +
    "Configure channels.<id> (openclaw channels add <id>) to enable the channel, or pass " +
    "--ambient-channels to allow ambient env credentials."
  );
}

function formatReadyDetails(
  loadedPluginIds: readonly string[],
  startupDurationLabel: string | null,
) {
  const pluginIds = normalizeSortedUniqueStringEntries(loadedPluginIds);
  const pluginSummary =
    pluginIds.length === 0
      ? "0 plugins"
      : `${pluginIds.length} ${pluginIds.length === 1 ? "plugin" : "plugins"}: ${pluginIds.join(", ")}`;

  if (!startupDurationLabel) {
    return pluginSummary;
  }
  return pluginIds.length === 0
    ? `${pluginSummary}, ${startupDurationLabel}`
    : `${pluginSummary}; ${startupDurationLabel}`;
}
