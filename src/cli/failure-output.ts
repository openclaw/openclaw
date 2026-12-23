import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { FailoverError } from "../agents/failover/error.js";
import { isInvalidConfigError } from "../config/io.invalid-config.js";
import { isGatewayTransportError } from "../gateway/transport-error.js";
import { getRootOptionAwareCommandPath } from "../infra/cli-root-options.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { extractErrorCode, formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { runFatalErrorHooks } from "../infra/fatal-error-hooks.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  isBenignUncaughtExceptionError,
  isUncaughtExceptionHandled,
} from "../infra/unhandled-rejections.js";
import { defaultRuntime, restoreRuntimeTerminalState } from "../runtime.js";
import {
  UpdateSchemaRefusalError,
  type UpdateSchemaRefusalDatabase,
} from "../state/openclaw-update-schema-refusal.js";
import { formatCliCommand } from "./command-format.js";
import type { CronCliJobMatch } from "./cron-cli/cron-cli-error.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { getCliFailureContext, installProcessFailureListener } from "./failure-context.js";
import { isJsonOutputModeActive } from "./json-output-mode.js";
import { resolveCliParentCommandPath } from "./parent-command-path.js";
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

const MODELS_STATUS_SECRET_FAILURE_RE =
  /failed to resolve (?:secrets|command secrets)|is unresolved in the active runtime snapshot/i;
// The resolver composes "<commandName>: <field> is unresolved ...". The field is
// a concrete config path built by appendConfigPathSegment: bare keys keep their
// spelling, while keys with spaces or `]` become JSON-quoted brackets, e.g.
// providers.openai.headers["X.Trace"] or providers["local lab"].apiKey. Match the
// full path grammar instead of a whitespace-bounded token so quoted segments with
// spaces survive; the trailing marker pins the capture to the field.
const UNRESOLVED_SECRET_PATH_RE =
  /([A-Za-z_$][A-Za-z0-9_$:-]*(?:(?:\.[A-Za-z_$][A-Za-z0-9_$:-]*)|\[(?:\d+|"(?:[^"\\]|\\.)*")\])*) is unresolved in the active runtime snapshot/i;

// `models` (bare `models`, `models status`, and the root action such as
// `models --agent main`) resolves provider secrets before building its report.
// The resolver's failure embeds a Gateway-connection fix (`--token`/`--password`)
// that this command never accepts, so lead with the unresolved field and a
// recovery the command actually supports (#163381: concise, actionable first).
// The formatter cannot see the config, so the recovery names every configured
// secret source rather than guessing env vs file vs exec vs store.
function formatModelsStatusSecretReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const message = formatErrorMessage(error);
  if (!MODELS_STATUS_SECRET_FAILURE_RE.test(message)) {
    return undefined;
  }
  const field = message.match(UNRESOLVED_SECRET_PATH_RE)?.[1]?.trim();
  const subject = field ? `the secret at ${field}` : "the secrets it needs";
  return `models status could not resolve ${subject}. Make its configured secret source (environment variable, file, exec provider, or secret store) provide the value for the shell that runs this command, then retry.`;
}

export function formatCliOperatorError(
  error: unknown,
  options: CliFailureDebugOptions = {},
): string {
  const includeCause = shouldShowDebugDetails(options.argv, options.env);
  if (
    !includeCause &&
    error instanceof FailoverError &&
    error.providerAuthoredUserMessage &&
    error.userMessage
  ) {
    return formatErrorMessage(error.userMessage);
  }
  const value =
    !includeCause && error instanceof Error ? error.message || error.name || "Error" : error;
  return formatErrorMessage(value);
}

export function formatCliFailureLines(options: FormatCliFailureOptions): string[] {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const showDebugDetails = shouldShowDebugDetails(options.argv, env);
  const commandPath = getRootOptionAwareCommandPath(argv, 2);
  const isUpdateCommand = commandPath[0] === "update";
  const isPluginUpdateCommand = commandPath[0] === "plugins" && commandPath[1] === "update";
  const isNodeRunCommand = commandPath[0] === "node" && commandPath[1] === "run";
  // Bare `models` (including the root `--agent <id>` form) runs the same status
  // handler as `models status`. Resolve the parent-aware child so a separate
  // `--agent main` value is not mistaken for the subcommand.
  const modelsCommandPath = resolveCliParentCommandPath(argv, "models");
  const isModelsStatusCommand =
    modelsCommandPath !== null &&
    (modelsCommandPath.length === 1 || modelsCommandPath[1] === "status");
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
    const modelsStatusReason = isModelsStatusCommand
      ? formatModelsStatusSecretReason(options.error)
      : undefined;
    return [
      `[openclaw] ${options.title}`,
      ...(modelsStatusReason
        ? [`[openclaw] Reason: ${modelsStatusReason}`]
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
