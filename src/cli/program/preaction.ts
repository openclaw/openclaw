import type { Command } from "commander";
import type { StartupConfigPreflightOptions } from "../../commands/startup-config-preflight.js";
import { setVerbose } from "../../globals.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import type { LogLevel } from "../../logging/levels.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isHelpOrVersionInvocation, resolveCliArgvInvocation } from "../argv-invocation.js";
import { getVerboseFlag } from "../argv.js";
import { CLI_NAME } from "../cli-name.js";
import {
  applyCliExecutionStartupPresentation,
  ensureCliExecutionBootstrap,
} from "../command-execution-startup.js";
import { inheritOptionFromParent } from "../command-options.js";
import { resolveCliCommandPathPolicy } from "../command-path-policy.js";
import { resolveCliStartupPolicy } from "../command-startup-policy.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { shouldPreserveGatewayProcessArgv } from "../gateway-run-argv.js";
import { applyResolvedCommandOutputMode } from "../json-output-mode.js";
import { isModelsPlainMachineOutput } from "../models-output-mode.js";
import { getCommanderCommandPath, hasCommanderOptionToken } from "./commander-parse-facts.js";
import { isCommandJsonOutputMode } from "./json-mode.js";
import { isParentDefaultHelpAction } from "./parent-default-help.js";

const HELP_OR_VERSION_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

function isBareParentDefaultHelpInvocation(actionCommand: Command, argv: string[]): boolean {
  if (!isParentDefaultHelpAction(actionCommand)) {
    return false;
  }
  const { commandPath } = resolveCliArgvInvocation(argv);
  const [primary, extra] = commandPath;
  if (extra !== undefined || !primary) {
    return false;
  }
  return primary === actionCommand.name() || actionCommand.aliases().includes(primary);
}

async function runStateStoreGuard(commandPath: string[]): Promise<void> {
  if (resolveCliCommandPathPolicy(commandPath).stateStoreGuard !== "run") {
    return;
  }
  let outcome: import("../state-dir-gateway-check.js").CliGatewayStateDirOutcome;
  try {
    const { checkCliGatewayStateDir } = await import("../state-dir-gateway-check.js");
    outcome = await checkCliGatewayStateDir({ command: `openclaw ${commandPath.join(" ")}` });
  } catch (error) {
    // A cancelled guard read is the CLI stopping, not a guard failure to diagnose.
    getAsyncWorkSignal()?.throwIfAborted();
    const { formatErrorMessage } = await import("../../infra/errors.js");
    const { logDebug } = await import("../../logger.js");
    logDebug(`state-store guard unavailable: ${formatErrorMessage(error)}`);
    return;
  }
  if (outcome.kind === "warn") {
    defaultRuntime.log(outcome.message);
  } else if (outcome.kind === "refuse") {
    throwExpectedCliError(outcome.message);
  }
}

/** Register global pre-action bootstrap hooks for every non-help command invocation. */
export function registerPreActionHooks(program: Command, programVersion: string) {
  program.hook("preAction", async (_thisCommand, actionCommand) => {
    // Present ordinary commands as `openclaw`. Foreground Gateways can retain
    // their original Linux command line for installation ownership checks.
    if (process.title !== CLI_NAME && !shouldPreserveGatewayProcessArgv(process.argv)) {
      process.title = CLI_NAME;
    }
    const argv = process.argv;
    const helpOrVersionWasOptionValue = hasCommanderOptionToken(
      actionCommand,
      argv,
      HELP_OR_VERSION_FLAGS,
      "value",
    );
    if (
      (isHelpOrVersionInvocation(argv) && !helpOrVersionWasOptionValue) ||
      isBareParentDefaultHelpInvocation(actionCommand, argv)
    ) {
      return;
    }
    const commandPath = getCommanderCommandPath(actionCommand);
    const nativeUpdateExecutorCheck =
      commandPath.length === 2 &&
      (commandPath[0] === "gateway" || commandPath[0] === "daemon") &&
      ["install", "restart", "stop"].includes(commandPath[1] ?? "") &&
      actionCommand.args.length === 0 &&
      actionCommand.getOptionValueSource("updateExecutor") === "cli" &&
      actionCommand.getOptionValue("updateExecutor") === "check";
    const jsonOutputMode =
      nativeUpdateExecutorCheck || isCommandJsonOutputMode(actionCommand, argv);
    const machineOutputMode = jsonOutputMode || isModelsPlainMachineOutput(argv, actionCommand);
    applyResolvedCommandOutputMode(jsonOutputMode, machineOutputMode);
    const options = actionCommand.opts();
    const startupPolicy = resolveCliStartupPolicy({
      argv,
      options,
      commandPath,
      jsonOutputMode,
      machineOutputMode,
      env: process.env,
      nativeUpdateExecutorCheck,
    });
    await applyCliExecutionStartupPresentation({
      startupPolicy,
      version: programVersion,
    });
    const verbose = getVerboseFlag(argv);
    setVerbose(verbose);
    let cliLogLevel: LogLevel | undefined;
    if (actionCommand.getOptionValueSourceWithGlobals("logLevel") === "cli") {
      const logLevel = actionCommand.optsWithGlobals<{ logLevel?: unknown }>().logLevel;
      cliLogLevel = typeof logLevel === "string" ? (logLevel as LogLevel) : undefined;
    }
    if (cliLogLevel) {
      process.env.OPENCLAW_LOG_LEVEL = cliLogLevel;
    }
    if (!verbose) {
      process.env.NODE_NO_WARNINGS ??= "1";
    }
    // Capability discovery precedes staged-update admission and must not migrate live state.
    const [primary, secondary, extra] = commandPath;
    if (
      nativeUpdateExecutorCheck ||
      (primary === "config" &&
        extra === undefined &&
        secondary !== "get" &&
        secondary !== "set" &&
        secondary !== "patch" &&
        secondary !== "unset" &&
        secondary !== "file" &&
        secondary !== "schema" &&
        secondary !== "validate")
    ) {
      return;
    }
    const refreshService =
      (primary === "gateway" || primary === "daemon") &&
      secondary === "install" &&
      options.stageOnly !== true &&
      (options.force === true || inheritOptionFromParent<boolean>(actionCommand, "force") === true);
    const updateDoctor =
      primary === "doctor" &&
      (options.fix === true || options.repair === true) &&
      isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS);
    if (updateDoctor) {
      const { waitForServiceRepairState } =
        await import("../daemon-cli/service-start-maintenance.js");
      await waitForServiceRepairState();
    }
    await runStateStoreGuard(commandPath);
    if (startupPolicy.skipConfigGuard) {
      // Config validation and plugin activation are independent startup policies.
      // A cold config read must not suppress a plugin runtime explicitly required by the command.
      await ensureCliExecutionBootstrap({
        runtime: defaultRuntime,
        commandPath,
        startupPolicy,
      });
      return;
    }
    let beforeStatePreparation: StartupConfigPreflightOptions["beforeStatePreparation"];
    let allowInvalid = primary === "update";
    if (primary === "plugins" && secondary === "install") {
      // Only installation can recover an invalid config from the requested plugin's metadata.
      const { allowsPluginInstallConfigRecovery } =
        await import("../plugin-install-config-policy.js");
      allowInvalid = allowsPluginInstallConfigRecovery(actionCommand);
    }
    const isGatewayRun =
      commandPath[0] === "gateway" &&
      (commandPath.length === 1 || (commandPath.length === 2 && commandPath[1] === "run"));
    if (isGatewayRun) {
      const { prepareGatewayRunBootstrap, recheckGatewayRunBootstrap } =
        await import("../gateway-cli/pre-bootstrap.js");
      const { resolveGatewayRunOptions } = await import("../gateway-cli/run-options.js");
      const opts = resolveGatewayRunOptions(actionCommand.opts(), actionCommand);
      allowInvalid ||= opts.allowUnconfigured === true;
      const shouldBootstrap = await prepareGatewayRunBootstrap({ opts, runtime: defaultRuntime });
      if (!shouldBootstrap) {
        return;
      }
      beforeStatePreparation = (snapshot) =>
        recheckGatewayRunBootstrap({
          opts,
          runtime: defaultRuntime,
          ...(snapshot ? { snapshot } : {}),
        });
    }
    await ensureCliExecutionBootstrap({
      runtime: defaultRuntime,
      commandPath,
      startupPolicy,
      allowInvalid,
      ...(beforeStatePreparation ? { beforeStatePreparation } : {}),
      ...(refreshService ? { serviceRefresh: true } : {}),
    });
    if (beforeStatePreparation) {
      const { reloadTrustedGatewayRunEnvironment } =
        await import("../gateway-cli/pre-bootstrap.js");
      await reloadTrustedGatewayRunEnvironment({ runtime: defaultRuntime });
    }
  });
}
