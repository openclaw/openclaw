import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { FailoverError } from "../agents/failover/error.js";
import { isInvalidConfigError } from "../config/io.invalid-config.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { visitConfigValueTree } from "../config/value-tree.js";
import { isGatewayTransportError } from "../gateway/transport-error.js";
import { getRootOptionAwareCommandPath } from "../infra/cli-root-options.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { extractErrorCode, formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { runFatalErrorHooks } from "../infra/fatal-error-hooks.js";
import {
  collectPrefixedSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  isBenignUncaughtExceptionError,
  isUncaughtExceptionHandled,
} from "../infra/unhandled-rejections.js";
import { captureSecretRedactionRegistrySnapshot } from "../logging/secret-redaction-registry.js";
import { defaultRuntime, restoreRuntimeTerminalState } from "../runtime.js";
import {
  UpdateSchemaRefusalError,
  type UpdateSchemaRefusalDatabase,
} from "../state/openclaw-update-schema-refusal.js";
import { formatCliCommand } from "./command-format.js";
import { readCommandSecretFailure } from "./command-secret-failure.js";
import type { CronCliJobMatch } from "./cron-cli/cron-cli-error.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { getCliFailureContext, installProcessFailureListener } from "./failure-context.js";
import { isJsonOutputModeActive } from "./json-output-mode.js";
import { exitAfterSignalExitBarriers } from "./signal-exit-barrier.js";

export { ExpectedCliError } from "./expected-cli-error.js";

export class ReportedCliCommandError extends ExpectedCliError {
  constructor(error: unknown) {
    const message = formatCliOperatorError(error);
    super({
      message,
      humanOutput: message,
      humanOutputWritten: true,
      machineOutput: message,
      cause: error,
    });
  }
}

export function installCliUncaughtExceptionHandler(argv?: string[]): void {
  const context = getCliFailureContext();
  if (context && argv) {
    context.argv = argv;
  }
  installProcessFailureListener("uncaughtException", handleCliUncaughtException);
}

export function handleCliUncaughtException(
  error: unknown,
  argv = getCliFailureContext()?.argv ?? process.argv,
): void {
  if (isUncaughtExceptionHandled(error)) {
    return;
  }
  if (isBenignUncaughtExceptionError(error)) {
    console.warn(
      "[openclaw] Non-fatal uncaught exception (continuing):",
      formatUncaughtError(error),
    );
    return;
  }
  if (isJsonOutputModeActive(argv)) {
    defaultRuntime.writeJson(formatCliJsonFailure(error));
  }
  for (const line of formatCliFailureLines({
    title: "OpenClaw hit an unexpected runtime error.",
    error,
    argv,
  })) {
    console.error(line);
  }
  for (const message of runFatalErrorHooks({ reason: "uncaught_exception", error })) {
    console.error("[openclaw]", message);
  }
  restoreRuntimeTerminalState("uncaught exception");
  exitAfterSignalExitBarriers(1, "uncaught exception");
}

type FormatCliFailureOptions = {
  title: string;
  error: unknown;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
};

type CliFailureDebugOptions = Pick<FormatCliFailureOptions, "argv" | "env">;

export type CliJsonFailure = {
  ok: false;
  runId?: string;
  origin?: "gateway";
  error: {
    type: "cli_error";
    message: string;
    code?: string;
    databases?: readonly UpdateSchemaRefusalDatabase[];
    updaterVersion?: string;
    targetVersion?: string;
    commands?: readonly string[];
    matches?: readonly CronCliJobMatch[];
  };
};

export type CliGatewayRunFailure = { runId: string; origin: "gateway" };

const gatewayRunFailures = new WeakMap<Error, CliGatewayRunFailure>();

export function recordCliGatewayRunFailure(error: unknown, runId: string | undefined): void {
  if (error instanceof Error && runId) {
    gatewayRunFailures.set(error, { runId, origin: "gateway" });
  }
}

export function readCliGatewayRunFailure(error: unknown): CliGatewayRunFailure | undefined {
  return error instanceof Error ? gatewayRunFailures.get(error) : undefined;
}

export function isGatewayCredentialsCliError(
  error: unknown,
): error is Error & { method: string; configPath: string } {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === "GatewayCredentialsRequiredError" &&
    "method" in error &&
    typeof error.method === "string" &&
    "configPath" in error &&
    typeof error.configPath === "string"
  );
}

const EXPECTED_CLI_ERROR_NAMES = new Set([
  "GatewayExplicitAuthRequiredError",
  "AgentSelectionRequiredError",
  "ConfigReadOnlyError",
  "NixModeConfigMutationError",
  "LocalStateOwnerError",
  "CompletionCacheMissingError",
  "CompletionProfileEncodingError",
  "WorktreeSourceInspectionTimeoutError",
]);

export function isExpectedCliError(error: unknown): error is Error {
  return (
    error instanceof ExpectedCliError ||
    isGatewayCredentialsCliError(error) ||
    (error instanceof Error && EXPECTED_CLI_ERROR_NAMES.has(error.name)) ||
    isGatewayTransportError(error)
  );
}

export function toPluginCommandFailure(error: unknown): unknown {
  if (
    isExpectedCliError(error) ||
    (error instanceof Error && (error.name === "CommanderError" || error.name === "ExitError"))
  ) {
    return error;
  }
  const commanderCode =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("commander.");
  if (shouldShowDebugDetails() && !commanderCode) {
    return error;
  }
  const message = formatCliOperatorError(error);
  return new ExpectedCliError({
    message,
    humanOutput: message,
    machineOutput: message,
    cause: error,
  });
}

export function rethrowExpectedCliError(error: unknown): void {
  if (isExpectedCliError(error)) {
    throw error;
  }
}

function resolveExpectedCliOutput(error: Error) {
  return error instanceof ExpectedCliError
    ? error
    : {
        humanOutput: error.message,
        humanOutputWritten: false,
        machineOutput: error.message,
      };
}

export function formatCliJsonFailure(
  error: unknown,
  options: CliFailureDebugOptions = {},
): CliJsonFailure {
  if (error instanceof ReportedCliCommandError) {
    return formatCliJsonFailure(error.cause, options);
  }
  const message = isExpectedCliError(error)
    ? formatErrorMessage(resolveExpectedCliOutput(error).machineOutput.trimEnd())
    : formatCliOperatorError(error, options);
  return {
    ok: false,
    ...readCliGatewayRunFailure(error),
    error: {
      type: "cli_error",
      message,
      ...(error instanceof ExpectedCliError && error.matches ? { matches: error.matches } : {}),
      ...(error instanceof UpdateSchemaRefusalError
        ? {
            code: error.code,
            databases: error.databases,
            updaterVersion: error.updaterVersion,
            targetVersion: error.targetVersion,
            commands: error.commands,
          }
        : {}),
    },
  };
}

export function shouldShowDebugDetails(
  argv: string[] | undefined = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  for (const arg of argv ?? []) {
    if (arg === "--") {
      break;
    }
    if (arg === "--debug" || arg === "--verbose") {
      return true;
    }
  }
  return isTruthyEnvValue(env.OPENCLAW_DEBUG);
}

export function formatCliOperatorError(
  error: unknown,
  options: CliFailureDebugOptions = {},
): string {
  const includeCause = shouldShowDebugDetails(options.argv, options.env);
  const value =
    !includeCause &&
    error instanceof FailoverError &&
    error.providerAuthoredUserMessage &&
    error.userMessage
      ? error.userMessage
      : !includeCause && error instanceof Error
        ? error.message || error.name || "Error"
        : error;
  const values = [...captureSecretRedactionRegistrySnapshot().values];
  visitConfigValueTree(runtimeConfigPublication.current?.config, (candidate, path) => {
    if (path.at(-2) === "headers" && typeof candidate === "string") {
      values.push(candidate);
    }
    return true;
  });
  const credentials = collectPrefixedSecretValues(values);
  return createExactSecretValueRedactor(credentials)(formatErrorMessage(value), false);
}

export function formatCliFailureLines(options: FormatCliFailureOptions): string[] {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const showDebugDetails = shouldShowDebugDetails(options.argv, env);
  const commandPath = getRootOptionAwareCommandPath(argv, 2);
  const isUpdateCommand = commandPath[0] === "update";
  const isPluginUpdateCommand = commandPath[0] === "plugins" && commandPath[1] === "update";
  const isNodeRunCommand = commandPath[0] === "node" && commandPath[1] === "run";
  const showUpdateDiagnostics = ["0", "1"].includes(env.OPENCLAW_UPDATE_IN_PROGRESS ?? "");
  if (isGatewayTransportError(options.error) && !showUpdateDiagnostics && !isUpdateCommand) {
    const error = options.error;
    const showStartHint =
      error.requestDispatched === false &&
      error.socketCode === "ECONNREFUSED" &&
      error.matchesLocalGatewayConfig === true &&
      (commandPath[0] === "agent" || (commandPath[0] === "gateway" && commandPath[1] === "health"));
    const startHint = showStartHint
      ? [
          `Start it with \`${formatCliCommand("openclaw gateway run", env)}\`, or \`${formatCliCommand("openclaw gateway start", env)}\` for an installed background service.`,
        ]
      : [];
    if (showDebugDetails) {
      return [...resolveExpectedCliOutput(error).humanOutput.trimEnd().split("\n"), ...startHint];
    }
    return [
      error.kind === "timeout"
        ? "OpenClaw took too long to respond."
        : error.requestDispatched
          ? "Lost the connection to OpenClaw."
          : "Couldn't connect to OpenClaw.",
      ...(error.requestDispatched
        ? ["Your request may have completed. Check its result before trying again."]
        : []),
      ...startHint,
      `Check the Control UI or run \`${formatCliCommand("openclaw gateway status", options.env)}\` in your terminal.`,
    ];
  }
  if (isExpectedCliError(options.error)) {
    const output = resolveExpectedCliOutput(options.error);
    if (
      commandPath[0] === "agents" &&
      commandPath[1] === "add" &&
      options.error.name === "LocalStateOwnerError" &&
      extractErrorCode(options.error) === "OWNER_REFUSED"
    ) {
      return [sanitizeTerminalText(output.humanOutput.trimEnd())];
    }
    return output.humanOutputWritten ? [] : output.humanOutput.trimEnd().split("\n");
  }

  const errors = collectNestedErrorCandidates(options.error);
  const stateBusy = errors.some(
    (error) => error instanceof Error && error.name === "GatewayStateOwnerContentionError",
  );
  const credentialBusy = errors.some(
    (error) => error instanceof Error && error.name === "ClientCredentialBusyError",
  );
  const credentialBusyHint =
    "[openclaw] Another OpenClaw process is using the local client credentials. Wait for it to finish before trying again.";
  const stateRefusal =
    findStartupMaintenanceRequiredError(options.error) ??
    errors.find(
      (error): error is Error =>
        error instanceof Error &&
        (error.name === "StateDatabaseAccessError" ||
          error.name === "StateDatabaseMaintenanceScopeError"),
    );
  const reason = (error: unknown) =>
    `[openclaw] Reason: ${formatCliOperatorError(error, { argv, env })}`;
  if (!showDebugDetails && !showUpdateDiagnostics) {
    if (
      options.error instanceof UpdateSchemaRefusalError ||
      (options.error instanceof Error &&
        (options.error.name === "DoctorUnreadableStateDatabaseError" ||
          options.error.name === "OpenClawDatabaseSchemaPreflightError"))
    ) {
      return ["[openclaw] OpenClaw needs a manual recovery step.", reason(options.error)];
    }
    if (stateRefusal) {
      return [`[openclaw] ${options.title}`, reason(stateRefusal)];
    }
    if (extractErrorCode(options.error) === "CONFIG_READ_FAILED") {
      return [`[openclaw] ${options.title}`, reason(options.error)];
    }
    if (
      commandPath[0] === "status" &&
      errors.some(
        (error) =>
          error instanceof Error && error.message.startsWith("Cannot open PostgreSQL connection:"),
      )
    ) {
      return [
        `[openclaw] ${options.title}`,
        reason(
          "Cannot open the PostgreSQL writer. Check database.postgres.connection and server availability.",
        ),
      ];
    }
    if (commandPath[0] === "setup" || commandPath[0] === "onboard") {
      const blocked = errors.find(
        (error): error is Error =>
          error instanceof Error &&
          /^PostgreSQL reader blocked: [a-z-]+\. Check database\.postgres\.readConnection and replication\.$/u.test(
            error.message,
          ),
      );
      if (blocked) {
        return [`[openclaw] ${options.title}`, reason(blocked)];
      }
      if (errors.some((error) => extractErrorCode(error) === "SECRET_STORE_UNAVAILABLE")) {
        return [
          `[openclaw] ${options.title}`,
          reason("Secret store unavailable. Restore database access before running setup again."),
        ];
      }
    }
    const secretFailure = errors.map(readCommandSecretFailure).find(Boolean);
    const showReason = isInvalidConfigError(options.error)
      ? !options.error.diagnosticEmitted
      : isUpdateCommand ||
        isPluginUpdateCommand ||
        (options.error instanceof Error && options.error.name === "GatewayClientRequestError") ||
        isNodeRunCommand ||
        ((commandPath[0] === "gateway" || commandPath[0] === "daemon") &&
          commandPath[1] === "start") ||
        commandPath[0] === "connect" ||
        isForegroundGatewayRunArgv(argv);
    let nextStep = `[openclaw] For help, run \`${formatCliCommand("openclaw doctor", env)}\`.`;
    if (stateBusy) {
      nextStep =
        "[openclaw] Another OpenClaw process is using your data. Wait for it to finish before trying again.";
    } else if (credentialBusy) {
      nextStep = credentialBusyHint;
    }
    return [
      `[openclaw] ${options.title}`,
      ...(secretFailure
        ? [reason(secretFailure.reason)]
        : showReason
          ? [reason(options.error)]
          : []),
      nextStep,
    ];
  }
  const lines = [`[openclaw] ${options.title}`, reason(options.error)];

  if (showDebugDetails) {
    lines.push("[openclaw] Stack:");
    for (const line of formatUncaughtError(options.error).split("\n")) {
      if (line.trim().length > 0) {
        lines.push(`[openclaw] ${line}`);
      }
    }
  }

  if (!stateBusy && !credentialBusy) {
    lines.push(`[openclaw] Try: ${formatCliCommand("openclaw doctor", env)}`);
  }
  if (credentialBusy) {
    lines.push(credentialBusyHint);
  }
  lines.push(`[openclaw] Help: ${formatCliCommand("openclaw --help", env)}`);
  return lines;
}
