import { withSuppressedNotes } from "../../../packages/terminal-core/src/note-output.js";
import type {
  StartupConfigPreflightOptions,
  StartupConfigPreflightResult,
} from "../../commands/startup-config-preflight.js";
import { readConfigFileSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  configFailureHeading,
  createConfigReadError,
  createInvalidConfigError,
  isConfigReadFailure,
} from "../../config/io.invalid-config.js";
import type { ConfigSnapshotReadMeasure } from "../../config/io.js";
import { resolveConfigPath, resolveIsConfigReadOnly } from "../../config/paths.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { isGatewayServiceEnv } from "../../daemon/constants.js";
import { withoutFileLogging } from "../../logging/state.js";
import {
  adoptProcessPluginCache,
  getPluginMetadataSnapshotCache,
} from "../../plugins/plugin-cache.js";
import { ExitError, type RuntimeEnv } from "../../runtime.js";
import {
  getExistingOpenClawStateSchemaPath,
  isExistingOpenClawStateSchema,
} from "../../state/openclaw-state-db-schema-policy.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { reportLauncherUsageError } from "../../update/launcher-usage-error.js";

const ALLOWED_INVALID_COMMANDS = new Set(["audit", "doctor", "logs", "health", "help", "status"]);
const ALLOWED_INVALID_GATEWAY_SUBCOMMANDS = new Set([
  "run",
  "status",
  "probe",
  "health",
  "discover",
  "install",
  "uninstall",
  "start",
  "stop",
  "restart",
]);
const TRAILING_DOCTOR_HINT =
  /(;\s*|(?<=[.!?])\s+)(?:re)?run\s+["`]openclaw doctor(?:\s+--fix)?["`](?:\s+to\s+((?:(?![.!?]\s).)+?))?[.!?]?$/iu;

function withoutTrailingDoctorCommand(message: string): string {
  const match = TRAILING_DOCTOR_HINT.exec(message);
  if (!match) {
    return message;
  }
  const [, separator = "", step] = match;
  const head = message.slice(0, match.index);
  if (!step) {
    return /[.!?]$/u.test(head) ? head : `${head}.`;
  }
  const action = separator.startsWith(";") ? step : step.charAt(0).toUpperCase() + step.slice(1);
  return `${head}${separator}${action}.`;
}

let didRunStartupConfigPreflight = false;
let configSnapshotPromise: Promise<Awaited<ReturnType<typeof readConfigFileSnapshot>>> | null =
  null;

function resetConfigGuardStateForTests() {
  didRunStartupConfigPreflight = false;
  configSnapshotPromise = null;
}

async function getConfigSnapshot(
  options?: { observe: false; pluginValidation?: "skip" | "core-only" },
  measure?: ConfigSnapshotReadMeasure,
) {
  if (options?.observe === false) {
    return readConfigFileSnapshot({
      ...options,
      ...(measure ? { measure } : {}),
    });
  }
  if (!configSnapshotPromise) {
    const pendingSnapshot = readConfigFileSnapshot(measure ? { measure } : undefined);
    configSnapshotPromise = pendingSnapshot;
    pendingSnapshot.catch(() => {
      if (configSnapshotPromise === pendingSnapshot) {
        configSnapshotPromise = null;
      }
    });
  }
  return configSnapshotPromise;
}

export async function ensureConfigReady(params: {
  runtime: RuntimeEnv;
  commandPath?: string[];
  suppressDoctorStdout?: boolean;
  allowInvalid?: boolean;
  beforeStatePreparation?: StartupConfigPreflightOptions["beforeStatePreparation"];
  measure?: ConfigSnapshotReadMeasure;
  validateConfigOnly?: boolean;
  serviceRefresh?: boolean;
}): Promise<void> {
  await using preflightResources = new AsyncDisposableStack();
  let preflightCache: StartupConfigPreflightResult["pluginCache"];
  preflightResources.defer(async () => {
    await preflightCache?.[Symbol.asyncDispose]();
  });
  const commandPath = params.commandPath ?? [];
  const commandName = commandPath[0];
  const subcommandName = commandPath[1];
  // The native helper runs once per approval request. Leave capture cleanup to other CLI paths.
  const skipPluginSourceCleanup =
    commandPath.length === 2 && commandName === "approvals" && subcommandName === "native";
  const prepareGatewayState =
    commandName === "gateway" &&
    (subcommandName === undefined || subcommandName === "run" || subcommandName.trim() === "");
  const existingStatePath = getExistingOpenClawStateSchemaPath();
  const isManagedNodeRuntime =
    existingStatePath !== undefined &&
    ((commandName === "node" && subcommandName === "run") || commandName === "connect");
  if (existingStatePath !== undefined) {
    if (!isManagedNodeRuntime) {
      throw new Error("The managed node runtime cannot run shared-state maintenance commands.");
    }
    if (!isExistingOpenClawStateSchema(resolveOpenClawStateSqlitePath())) {
      throw new Error("The managed node runtime state directory changed after launcher admission.");
    }
  }
  const isServiceStart =
    (commandName === "gateway" || commandName === "daemon") && subcommandName === "start";
  const isRestartController =
    (commandName === "gateway" || commandName === "daemon") && subcommandName === "restart";
  let preflightResult: StartupConfigPreflightResult | null = null;
  const shouldRunStartupPreflight =
    !params.validateConfigOnly &&
    commandName !== "doctor" &&
    !isManagedNodeRuntime &&
    commandName !== "config" &&
    commandName !== "health" &&
    commandName !== "logs" &&
    commandName !== "sessions" &&
    !isRestartController &&
    !(commandName === "update" && subcommandName === "status");
  if (!didRunStartupConfigPreflight && shouldRunStartupPreflight) {
    didRunStartupConfigPreflight = true;
    const runStartupConfigPreflight = async () =>
      (await import("../../commands/startup-config-preflight.js")).runStartupConfigPreflight({
        gateway: prepareGatewayState,
        skipPluginSourceCleanup,
        ...(params.measure ? { measure: params.measure } : {}),
        ...(commandName === "status" || isServiceStart ? { observe: false } : {}),
        ...(prepareGatewayState
          ? {
              validateStartupConfig: async (snapshot: ConfigFileSnapshot) => {
                const { getGatewayStartGuardErrors } =
                  await import("../gateway-cli/pre-bootstrap.js");
                const errors = getGatewayStartGuardErrors({
                  allowUnconfigured: params.allowInvalid,
                  configExists: snapshot.exists,
                  mode: snapshot.config.gateway?.mode,
                });
                if (errors.length > 0) {
                  withoutFileLogging(() => params.runtime.error(errors.join("\n")));
                  throw new ExitError(78);
                }
              },
            }
          : {}),
        ...(params.beforeStatePreparation
          ? { beforeStatePreparation: params.beforeStatePreparation }
          : {}),
      });
    const prepare = () =>
      params.suppressDoctorStdout
        ? withSuppressedNotes(runStartupConfigPreflight)
        : runStartupConfigPreflight();
    try {
      if (isServiceStart || params.serviceRefresh) {
        const { readServiceStartupState } =
          await import("../daemon-cli/service-start-maintenance.js");
        preflightResult = await readServiceStartupState(
          prepare,
          isServiceStart ? "start" : "repair",
          (result) => result.snapshot,
        );
      } else {
        preflightResult = await prepare();
      }
    } catch (error) {
      if (prepareGatewayState) {
        await (
          await import("../gateway-cli/startup-maintenance.js")
        ).handleGatewayStartupMaintenance(error);
      }
      if (error instanceof ExitError) {
        params.runtime.exit(error.code);
      }
      throw error;
    }
    preflightCache = preflightResult.pluginCache;
  }

  const isPassiveConfigOnly = params.validateConfigOnly || commandName === "logs";
  const configSnapshotOptions = isPassiveConfigOnly
    ? ({ observe: false, pluginValidation: "core-only" } as const)
    : isManagedNodeRuntime || commandName === "status" || isRestartController
      ? ({ observe: false } as const)
      : undefined;
  let snapshot =
    preflightResult?.snapshot ?? (await getConfigSnapshot(configSnapshotOptions, params.measure));
  if (params.validateConfigOnly) {
    const seenPaths = new Set([snapshot.path]);
    for (;;) {
      const nextPath = resolveConfigPath(process.env);
      if (snapshot.path === nextPath || seenPaths.has(nextPath)) {
        break;
      }
      seenPaths.add(nextPath);
      snapshot = await getConfigSnapshot(configSnapshotOptions, params.measure);
    }
  }
  const isNodeStart =
    commandName === "node" && (subcommandName === "run" || subcommandName === "worker");
  if (isNodeStart && !isManagedNodeRuntime && !snapshot.valid) {
    const { repairNodeStartupConfig } =
      await import("../../commands/doctor/shared/automatic-config-repair.js");
    let repair: Awaited<ReturnType<typeof repairNodeStartupConfig>> = null;
    try {
      repair = await withSuppressedNotes(() => repairNodeStartupConfig(snapshot));
    } catch (err) {
      params.runtime.error(`Automatic config repair failed: ${String(err)}`);
    }
    const knownWarnings = new Set(snapshot.warnings.map((warning) => warning.message));
    for (const { message } of repair?.snapshot.warnings ?? []) {
      if (!knownWarnings.has(message)) {
        params.runtime.error(`Config migration warning: ${message}`);
      }
    }
    if (repair?.changes.length) {
      params.runtime.error(`Migrated config: ${repair.changes.join("; ")}`);
      configSnapshotPromise = null;
      snapshot = await getConfigSnapshot(configSnapshotOptions, params.measure);
    }
  }
  const isBareGatewayForegroundRun =
    commandName === "gateway" && (subcommandName === undefined || subcommandName.trim() === "");
  const allowInvalid = commandName
    ? params.allowInvalid === true ||
      ALLOWED_INVALID_COMMANDS.has(commandName) ||
      isBareGatewayForegroundRun ||
      (commandName === "gateway" &&
        subcommandName &&
        ALLOWED_INVALID_GATEWAY_SUBCOMMANDS.has(subcommandName))
    : false;
  const invalid = snapshot.exists && !snapshot.valid;
  if (!invalid) {
    setRuntimeConfigSnapshot(snapshot.runtimeConfig ?? snapshot.config, snapshot.sourceConfig);
    if (prepareGatewayState && preflightResult?.pluginMetadataSnapshot) {
      adoptProcessPluginCache(
        getPluginMetadataSnapshotCache(preflightResult.pluginMetadataSnapshot),
      );
      preflightCache = undefined;
    }
    return;
  }

  const [
    { formatConfigIssueLines },
    { renderConfigValidationIssueLines },
    { colorize, isRich, theme },
    { shortenHomePath },
    { isPluginPackagingRuntimeOutputInvalidConfigSnapshot },
    { findJsonRootSuffix },
    {
      formatConfigRecoveryCommand,
      formatConfigSourceRepairHint,
      formatPluginPackagingRuntimeOutputRecoveryHint,
    },
  ] = await Promise.all([
    import("../../config/issue-format.js"),
    import("../../config/issue-location.js"),
    import("../../../packages/terminal-core/src/theme.js"),
    import("../../utils.js"),
    import("../../config/recovery-policy.js"),
    import("../../config/io.recovery.js"),
    import("../config-recovery-hints.js"),
  ]);
  const issues = renderConfigValidationIssueLines(snapshot);
  const isReadOnlyConfig = resolveIsConfigReadOnly();
  const legacyIssues = formatConfigIssueLines(
    isReadOnlyConfig
      ? snapshot.legacyIssues.map((issue) => ({
          ...issue,
          message: withoutTrailingDoctorCommand(issue.message),
        }))
      : snapshot.legacyIssues,
    "-",
  );
  const rich = isRich();
  const muted = (value: string) => colorize(rich, theme.muted, value);
  const error = (value: string) => colorize(rich, theme.error, value);
  const heading = (value: string) => colorize(rich, theme.heading, value);
  const commandText = (value: string) => colorize(rich, theme.command, value);

  const readFailure = isConfigReadFailure(snapshot);
  const report = (message: string) => withoutFileLogging(() => params.runtime.error(message));
  report(heading(configFailureHeading(snapshot)));
  report(`${muted("File:")} ${muted(shortenHomePath(snapshot.path))}`);
  if (issues.length > 0) {
    report(muted("Problem:"));
    report(issues.map((issue) => `  ${error(issue)}`).join("\n"));
  }
  if (legacyIssues.length > 0) {
    report(muted("Legacy config keys detected:"));
    report(legacyIssues.map((issue) => `  ${error(issue)}`).join("\n"));
  }
  report("");
  const isPluginPackagingFailure = isPluginPackagingRuntimeOutputInvalidConfigSnapshot(snapshot);
  const isGatewayStartup =
    commandName === "gateway" &&
    (subcommandName === undefined ||
      subcommandName === "run" ||
      subcommandName === "start" ||
      subcommandName === "restart");
  const mustBlockInvalid = !allowInvalid || (isGatewayStartup && params.allowInvalid !== true);
  const includeFailed = snapshot.issues.some(
    (issue) => issue.errorCode === "CONFIG_SOURCE_INVALID" && issue.source !== snapshot.path,
  );
  const manualRepairHint =
    !includeFailed && snapshot.raw && findJsonRootSuffix(snapshot.raw)
      ? undefined
      : formatConfigSourceRepairHint(snapshot);
  const shouldOfferRecovery =
    mustBlockInvalid &&
    !manualRepairHint &&
    !readFailure &&
    !params.suppressDoctorStdout &&
    !isReadOnlyConfig &&
    !isManagedNodeRuntime;
  if (readFailure) {
    report(muted("Resolve the read error shown above, then retry."));
  } else if (isPluginPackagingFailure || isReadOnlyConfig || !shouldOfferRecovery) {
    const fixHint = isPluginPackagingFailure
      ? formatPluginPackagingRuntimeOutputRecoveryHint()
      : isReadOnlyConfig
        ? (await import("../../config/config-write-guard.js")).createConfigMutationError({
            configPath: snapshot.path,
          }).message
        : (manualRepairHint ?? commandText(formatConfigRecoveryCommand("openclaw doctor --fix")));
    report(`${muted("Fix:")} ${fixHint}`);
  }
  if (!isReadOnlyConfig) {
    report(
      `${muted("Inspect:")} ${commandText(formatConfigRecoveryCommand("openclaw config validate"))}`,
    );
  }
  if (
    mustBlockInvalid &&
    (await import("../json-output-mode.js")).isJsonOutputModeActive(process.argv)
  ) {
    const { writeInvalidConfigCliJson } = await import("../config-validation-output.js");
    writeInvalidConfigCliJson(params.runtime, snapshot);
  }
  if (isPluginPackagingFailure && isGatewayStartup) {
    params.runtime.exit(78);
    return;
  }
  if (shouldOfferRecovery && !isPluginPackagingFailure) {
    const { offerInvalidConfigRecovery } = await import("../invalid-config-recovery.js");
    const recovery = await offerInvalidConfigRecovery({
      runtime: params.runtime,
      retry: async () => {
        configSnapshotPromise = null;
        const retryPreflight = shouldRunStartupPreflight
          ? await (
              await import("../../commands/startup-config-preflight.js")
            ).runStartupConfigPreflight({
              gateway: false,
              skipPluginSourceCleanup,
              ...(params.measure ? { measure: params.measure } : {}),
              ...(configSnapshotOptions?.observe === false ? { observe: false } : {}),
            })
          : undefined;
        preflightResources.use(retryPreflight?.pluginCache);
        const retrySnapshot =
          retryPreflight?.snapshot ??
          (await getConfigSnapshot(configSnapshotOptions, params.measure));
        if (retrySnapshot.exists && !retrySnapshot.valid) {
          const retryIssues = renderConfigValidationIssueLines(retrySnapshot);
          const details = retryIssues.join("\n") || "Unknown validation issue.";
          throw isConfigReadFailure(retrySnapshot)
            ? createConfigReadError(retrySnapshot, details)
            : createInvalidConfigError(retrySnapshot.path, details);
        }
        setRuntimeConfigSnapshot(
          retrySnapshot.runtimeConfig ?? retrySnapshot.config,
          retrySnapshot.sourceConfig,
        );
      },
    });
    if (recovery) {
      return;
    }
  }
  if (mustBlockInvalid) {
    const exitCode = isGatewayStartup && !readFailure ? 78 : 1;
    if (exitCode === 78 && prepareGatewayState && !isGatewayServiceEnv(process.env)) {
      reportLauncherUsageError(exitCode);
    }
    params.runtime.exit(exitCode);
  }
}

export const testApi = {
  resetConfigGuardStateForTests,
};
