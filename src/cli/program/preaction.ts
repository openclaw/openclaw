import type { Command, Option } from "commander";
import type { StartupConfigPreflightOptions } from "../../commands/startup-config-preflight.js";
import { setVerbose } from "../../globals.js";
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
import { getCommandHierarchy } from "./command-tree.js";
import { getCommanderCommandPath, hasCommanderOptionToken } from "./commander-parse-facts.js";
import { isCommandJsonOutputMode } from "./json-mode.js";
import { isParentDefaultHelpAction } from "./parent-default-help.js";

const HELP_OR_VERSION_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

function optionRequiresValue(token: string, options: readonly Option[]): boolean {
  if (token.includes("=") || !token.startsWith("-")) {
    return false;
  }
  const exact = options.find((option) => option.short === token || option.long === token);
  if (exact) {
    return exact.required;
  }
  if (token.startsWith("--")) {
    return false;
  }
  const shortGroup = token.slice(1);
  for (let index = 0; index < shortGroup.length; index += 1) {
    const option = options.find((candidate) => candidate.short === `-${shortGroup[index]}`);
    if (!option) {
      return false;
    }
    if (option.required || option.optional) {
      return option.required && index === shortGroup.length - 1;
    }
  }
  return false;
}

function matchesParentDefaultHelpHierarchy(
  hierarchy: Command[],
  hierarchyCommandOptions: Command[],
  argv: readonly string[],
): boolean {
  const args = argv.slice(2);
  let depth = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg === "--") {
      return false;
    }
    const nextCommand = hierarchy[depth];
    if (nextCommand && (arg === nextCommand.name() || nextCommand.aliases().includes(arg))) {
      depth += 1;
      continue;
    }
    if (optionRequiresValue(arg, hierarchyCommandOptions[depth]?.options ?? [])) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return false;
  }
  return depth === hierarchy.length;
}

function isBareParentDefaultHelpInvocation(actionCommand: Command, argv: string[]): boolean {
  if (!isParentDefaultHelpAction(actionCommand)) {
    return false;
  }
  const allCommands = getCommandHierarchy(actionCommand);
  const hierarchy = allCommands.slice(1);
  if (hierarchy.length === 0) {
    return false;
  }
  const { commandPath } = resolveCliArgvInvocation(argv);
  if (commandPath.length === hierarchy.length) {
    return hierarchy.every((command, index) => {
      const token = commandPath[index];
      return token === command.name() || command.aliases().includes(token ?? "");
    });
  }
  if (commandPath.length < hierarchy.length) {
    return matchesParentDefaultHelpHierarchy(hierarchy, allCommands, argv);
  }
  return false;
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
    getAsyncWorkSignal()?.throwIfAborted();
    const { formatErrorMessage } = await import("../../infra/errors.js");
    const { logDebug } = await import("../../logger.js");
    logDebug(`state-store guard unavailable: ${formatErrorMessage(error)}`);
    return;
  }
  if (outcome.kind === "warn") {
    console.warn(outcome.message);
  } else if (outcome.kind === "refuse") {
    throwExpectedCliError(outcome.message);
  }
}

export function registerPreActionHooks(program: Command, programVersion: string) {
  program.hook("preAction", async (_thisCommand, actionCommand) => {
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
    await runStateStoreGuard(commandPath);
    if (startupPolicy.skipConfigGuard) {
      await ensureCliExecutionBootstrap({
        runtime: defaultRuntime,
        commandPath,
        startupPolicy,
        options,
      });
      return;
    }
    let beforeStatePreparation: StartupConfigPreflightOptions["beforeStatePreparation"];
    let allowInvalid = primary === "update";
    if (primary === "plugins" && secondary === "install") {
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
      options,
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
