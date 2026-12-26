#!/usr/bin/env node
import process from "node:process";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { formatErrorStackWithMessage } from "@openclaw/normalization-core/error-coercion";
import {
  recoverWindowsNpmLauncherRuntime,
  watchCliRespawnParent,
} from "../node-runtime-recovery.mjs";
import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";
import { normalizeRootHelpTargetArgv, resolveCliArgvInvocation } from "./cli/argv-invocation.js";
import { hasFlag, isRootHelpInvocation, normalizeRootNoColorArgv } from "./cli/argv.js";
import {
  parseCliContainerArgs,
  resolveActiveCliContainerTarget,
  resolveCliContainerTarget,
} from "./cli/container-target.js";
import { resolveCliDatabaseProcessRole } from "./cli/database-process-role.js";
import { CliArgumentError } from "./cli/expected-cli-error.js";
import { shouldPreserveGatewayProcessArgv } from "./cli/gateway-run-argv.js";
import { tryOutputPrecomputedCommandHelp } from "./cli/precomputed-help.js";
import {
  applyCliProfileEnv,
  dropInvalidCliProfileEnv,
  parseCliProfileArgs,
  resolveCliProfileEnvError,
} from "./cli/profile.js";
import { isNativeHookRelayArgv } from "./cli/respawn-policy.js";
import {
  isUpdateAdmissionInvocation,
  tryRunUpdateAdmissionBeforeStartup,
} from "./cli/run-main-update-admission.js";
import {
  configureGatewayStartupTraceConsoleFormatting,
  createGatewayDispatchStartupTrace,
  prepareGatewayStartupTraceConsoleFormatting,
} from "./cli/startup-trace.js";
import { normalizeWindowsArgv } from "./cli/windows-argv.js";
import {
  enableOpenClawCompileCache,
  resolveEntryInstallRoot,
  respawnWithoutOpenClawCompileCacheIfNeeded,
} from "./entry.compile-cache.js";
import { buildCliRespawnPlan, runCliRespawnPlan } from "./entry.respawn.js";
import { tryHandleRootVersionFastPath } from "./entry.version-fast-path.js";
import { installDatabaseProcessRole } from "./infra/database-engine/admission-scope.js";
import { normalizeEnv } from "./infra/env.js";
import { fsSafeEnvInput } from "./infra/fs-safe-env.js";
import { isMainModule } from "./infra/is-main.js";
import { ensureOpenClawExecMarkerOnProcess } from "./infra/openclaw-exec-env.js";
import "./shared/detached-async-context.js";
import { installProcessWarningFilter } from "./infra/warning-filter.js";
import {
  getManagedNodeHostStatePath,
  isNodeHostLauncherChild,
  requestNodeHostLauncherBootstrap,
} from "./node-host/launcher-client.js";
import { defaultRuntime, ExitError } from "./runtime.js";

const inheritedRuntimeEnv = { ...process.env };

const ENTRY_WRAPPER_PAIRS = [
  { wrapperBasename: "openclaw.mjs", entryBasename: "entry.js" },
  { wrapperBasename: "openclaw.mjs", entryBasename: "entry.mjs" },
  { wrapperBasename: "openclaw.js", entryBasename: "entry.js" },
] as const;

async function writeCapturedCliArgumentError(message: string): Promise<void> {
  dropInvalidCliProfileEnv();
  const { loadCliDotEnv } = await import("./cli/dotenv.js");
  loadCliDotEnv();
  await configureGatewayStartupTraceConsoleFormatting(gatewayEntryStartupTrace);
  const { enableConsoleCapture } = await import("./logging.js");
  const { withoutFileLogging } = await import("./logging/state.js");
  enableConsoleCapture();
  const [{ formatCliJsonFailure }, { isJsonOutputModeActive }] = await Promise.all([
    import("./cli/failure-output.js"),
    import("./cli/json-output-mode.js"),
  ]);
  if (isJsonOutputModeActive(process.argv)) {
    defaultRuntime.writeJson(formatCliJsonFailure(message));
  }
  withoutFileLogging(() => console.error(`[openclaw] ${message}`));
}

async function prepareCliDiagnosticBlockWriter(): Promise<
  (message: string, error?: unknown) => void | Promise<void>
> {
  const loadWriter = async (): Promise<(message: string, error?: unknown) => void> => {
    const { loadCliDotEnv } = await import("./cli/dotenv.js");
    loadCliDotEnv();
    await configureGatewayStartupTraceConsoleFormatting(gatewayEntryStartupTrace);
    const { formatConsoleDiagnosticBlock } = await import("./logging/json-console-line.js");
    return (message, error) => {
      const formatted = error === undefined ? message : format(message, error);
      process.stderr.write(
        formatConsoleDiagnosticBlock({
          message: formatted.endsWith("\n") ? formatted : `${formatted}\n`,
        }),
      );
    };
  };
  return gatewayEntryStartupTrace.enabled
    ? loadWriter()
    : async (message, error) => (await loadWriter())(message, error);
}

async function flushEntryStartupTraceForEarlyReturn(argv: string[]): Promise<void> {
  if (!gatewayEntryStartupTrace.enabled) {
    return;
  }
  const { loadCliDotEnvForEarlyDiagnostic } = await import("./cli/dotenv.js");
  await loadCliDotEnvForEarlyDiagnostic(argv);
  await configureGatewayStartupTraceConsoleFormatting(gatewayEntryStartupTrace);
}

function shouldForceReadOnlyAuthStore(argv: string[]): boolean {
  const tokens = argv.slice(2).filter((token) => token.length > 0 && !token.startsWith("-"));
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index] === "secrets" && tokens[index + 1] === "audit") {
      return true;
    }
  }
  return false;
}

const gatewayEntryStartupTrace = createGatewayDispatchStartupTrace(process.argv, "entry");

const isEntryMain = isMainModule({
  currentFile: fileURLToPath(import.meta.url),
  wrapperEntryPairs: [...ENTRY_WRAPPER_PAIRS],
});
if (isEntryMain && !(await forwardToReleaseLauncher(new URL("../", import.meta.url)))) {
  try {
    await runEntryMain();
  } catch (error) {
    if (!(error instanceof ExitError)) {
      throw error;
    }
    process.exitCode = error.code;
  }
}

async function runEntryMain(): Promise<void> {
  installDatabaseProcessRole(resolveCliDatabaseProcessRole(normalizeWindowsArgv(process.argv)));
  watchCliRespawnParent();
  if (isUpdateAdmissionInvocation(resolveCliArgvInvocation(process.argv))) {
    await tryRunUpdateAdmissionBeforeStartup(resolveCliArgvInvocation(process.argv));
    return;
  }
  const entryFile = fileURLToPath(import.meta.url);
  const installRoot = resolveEntryInstallRoot(entryFile);
  ensureOpenClawExecMarkerOnProcess();
  installProcessWarningFilter();
  normalizeEnv();
  process.argv = normalizeWindowsArgv(process.argv);
  const earlyProfile = parseCliProfileArgs(process.argv);
  if (earlyProfile.ok && earlyProfile.profile) {
    dropInvalidCliProfileEnv();
    applyCliProfileEnv({ profile: earlyProfile.profile });
  }
  const startupEnv = { ...fsSafeEnvInput(process.env) };
  const { assertSupportedRuntime, isCurrentRuntimeSupported } =
    await import("./infra/runtime-guard.js");
  if (!(await isCurrentRuntimeSupported())) {
    const { loadCliDotEnv } = await import("./cli/dotenv.js");
    loadCliDotEnv();
    await configureGatewayStartupTraceConsoleFormatting(gatewayEntryStartupTrace);
  } else if (
    process.platform === "win32" &&
    !process.connected &&
    (await recoverWindowsNpmLauncherRuntime(inheritedRuntimeEnv))
  ) {
    return;
  }
  await assertSupportedRuntime(undefined, undefined, process.argv, false, inheritedRuntimeEnv);
  const { runNodeHostLauncher } = await import(
    new URL("../node-host-launcher.mjs", import.meta.url).href
  );
  if (await runNodeHostLauncher({ entryPath: entryFile, packageRoot: installRoot })) {
    process.exitCode ??= 0;
    return;
  }
  gatewayEntryStartupTrace.mark("bootstrap");

  const waitingForCompileCacheRespawn =
    !isNodeHostLauncherChild() &&
    (await respawnWithoutOpenClawCompileCacheIfNeeded({
      currentFile: entryFile,
      env: startupEnv,
      prepareWriteError: async () => {
        const writeError = await prepareCliDiagnosticBlockWriter();
        return (message) => writeError(message);
      },
    }));
  if (!waitingForCompileCacheRespawn) {
    enableOpenClawCompileCache({
      currentFile: entryFile,
      installRoot,
    });

    if (shouldForceReadOnlyAuthStore(process.argv)) {
      process.env.OPENCLAW_AUTH_STORE_READONLY = "1";
    }

    if (process.argv.includes("--no-color")) {
      process.env.NO_COLOR = "1";
      process.env.FORCE_COLOR = "0";
    }

    async function ensureCliRespawnReady(): Promise<boolean> {
      const plan = buildCliRespawnPlan({ env: startupEnv });
      if (!plan) {
        return false;
      }
      if (isNodeHostLauncherChild()) {
        await requestNodeHostLauncherBootstrap({
          execArgv: plan.argv.slice(0, plan.argv.length - process.argv.length + 1),
          env: plan.env,
        });
        process.exitCode = 0;
        return true;
      }

      const writeError = await prepareCliDiagnosticBlockWriter();
      await runCliRespawnPlan(plan, writeError);
      return true;
    }

    if (!(await ensureCliRespawnReady())) {
      await assertSupportedRuntime(undefined, undefined, process.argv, true, inheritedRuntimeEnv);
      if (!shouldPreserveGatewayProcessArgv(process.argv)) {
        process.title = "openclaw";
      }
      const parsedContainer = parseCliContainerArgs(process.argv);
      if (!parsedContainer.ok) {
        await writeCapturedCliArgumentError(parsedContainer.error);
        process.exitCode = 2;
        return;
      }

      const containerTargetName = resolveCliContainerTarget(process.argv);
      const parsed = parseCliProfileArgs(parsedContainer.argv, containerTargetName);
      if (!parsed.ok) {
        await writeCapturedCliArgumentError(parsed.error);
        process.exitCode = 2;
        return;
      }

      if (parsed.profile) {
        applyCliProfileEnv({ profile: parsed.profile });
        process.argv = parsed.argv;
      }
      if (containerTargetName && parsed.profile) {
        await writeCapturedCliArgumentError("--container cannot be combined with --profile/--dev");
        process.exitCode = 2;
        return;
      }
      gatewayEntryStartupTrace.mark("argv");

      if (!tryHandleRootVersionFastPath(process.argv)) {
        const run = async (finalize?: () => Promise<void>) => {
          const { withCliProcessScope } = await import("./cli/runtime-cleanup-scope.js");
          return withCliProcessScope(() => runMainOrRootHelp(process.argv, { finalize }));
        };
        const managedNodeStatePath = getManagedNodeHostStatePath();
        if (managedNodeStatePath) {
          const { withExistingOpenClawStateSchema } =
            await import("./state/openclaw-state-db-schema-policy.js");
          await withExistingOpenClawStateSchema({ path: managedNodeStatePath }, async () => {
            const { openOpenClawStateDatabase, closeOpenClawStateDatabaseByPathAsync } =
              await import("./state/openclaw-state-db.js");
            openOpenClawStateDatabase({ path: managedNodeStatePath });
            await run(async () => {
              await closeOpenClawStateDatabaseByPathAsync(managedNodeStatePath);
            });
          });
        } else {
          await run();
        }
      }
    }
  }
}

async function normalizeHelpArgv(argv: string[]): Promise<string[]> {
  const { shouldUseRootHelpFastPath } = await import("./cli/run-main-policy.js");
  const normalized = normalizeRootHelpTargetArgv(normalizeRootNoColorArgv(argv));
  return !resolveCliContainerTarget(argv) && shouldUseRootHelpFastPath(normalized)
    ? [...argv.slice(0, 2), "--help"]
    : normalized;
}

export async function tryHandleRootHelpFastPath(argv: string[]): Promise<boolean> {
  const env = process.env;
  if (
    env.OPENCLAW_DISABLE_CLI_STARTUP_HELP_FAST_PATH === "1" ||
    resolveCliContainerTarget(argv, env)
  ) {
    return false;
  }
  if (!isRootHelpInvocation(argv)) {
    return false;
  }
  try {
    const { loadRootHelpRenderOptionsForConfigSensitivePlugins } =
      await import("./cli/root-help-live-config.js");
    const liveRootHelpOptions = await loadRootHelpRenderOptionsForConfigSensitivePlugins(env);
    if (!liveRootHelpOptions) {
      const { outputPrecomputedRootHelpText } = await import("./cli/root-help-metadata.js");
      if (outputPrecomputedRootHelpText()) {
        return true;
      }
    }
    const { outputRootHelp } = await import("./cli/program/root-help.js");
    await outputRootHelp(liveRootHelpOptions ?? undefined);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? formatErrorStackWithMessage(error) : String(error);
    const writeError = await prepareCliDiagnosticBlockWriter();
    await writeError(`[openclaw] Failed to display help: ${detail}\n`);
    process.exitCode = 1;
    return true;
  }
}

export async function tryHandlePrecomputedCommandHelpFastPath(argv: string[]): Promise<boolean> {
  if (resolveCliContainerTarget(argv)) {
    return false;
  }

  try {
    return await tryOutputPrecomputedCommandHelp(argv);
  } catch {
    return false;
  }
}

async function prepareCliFailureHandler(argv: string[], commandStarted: () => boolean) {
  const { commandPath, hasHelpOrVersion } = resolveCliArgvInvocation(argv);
  const nodeRun = commandPath[0] === "node" && commandPath[1] === "run" && !hasHelpOrVersion;
  const pluginUpdatePreview =
    (commandPath[0] === "plugins" || commandPath[0] === "hooks") &&
    commandPath[1] === "update" &&
    hasFlag(argv, "--dry-run");
  const [
    { loadCliDotEnvForEarlyDiagnostic },
    { enableConsoleCapture },
    { formatCliFailureLines, formatCliJsonFailure },
    { findStartupMaintenanceRequiredError },
    { isJsonOutputModeActive },
    { withoutFileLogging },
    configureTrace,
  ] = await Promise.all([
    import("./cli/dotenv.js"),
    import("./logging.js"),
    import("./cli/failure-output.js"),
    import("./infra/startup-maintenance-required.js"),
    import("./cli/json-output-mode.js"),
    import("./logging/state.js"),
    prepareGatewayStartupTraceConsoleFormatting(gatewayEntryStartupTrace),
  ]);
  return async (error: unknown) => {
    await loadCliDotEnvForEarlyDiagnostic(argv);
    configureTrace();
    enableConsoleCapture();
    if (isJsonOutputModeActive(argv)) {
      defaultRuntime.writeJson(formatCliJsonFailure(error));
    }
    const report = () => {
      for (const line of formatCliFailureLines({
        title: commandStarted() ? "The CLI command failed." : "Could not start the CLI.",
        error,
        argv,
      })) {
        console.error(line);
      }
    };
    if (error instanceof CliArgumentError || pluginUpdatePreview) {
      withoutFileLogging(report);
    } else {
      report();
    }
    process.exitCode =
      nodeRun && findStartupMaintenanceRequiredError(error)?.kind === "newer-schema" ? 78 : 1;
  };
}

export async function runMainOrRootHelp(
  argv: string[],
  options: { finalize?: () => Promise<void> } = {},
): Promise<void> {
  let commandStarted = false;
  let failureHandler: Awaited<ReturnType<typeof prepareCliFailureHandler>> | undefined;
  const { runCliWithExitFinalization, requestExitAfterOneShotOutput } =
    await import("./cli/one-shot-exit.js");
  await runCliWithExitFinalization({
    finalize: options.finalize,
    run: async () => {
      if (isNativeHookRelayArgv(argv) && !argv.includes("--help") && !argv.includes("-h")) {
        const { runNativeHookRelayCliFromArgv } = await import("./cli/native-hook-relay-cli.js");
        const exitCode = await runNativeHookRelayCliFromArgv(argv);
        process.exitCode = exitCode;
        requestExitAfterOneShotOutput(defaultRuntime, exitCode);
        return;
      }
      const activeContainer = resolveActiveCliContainerTarget(argv);
      const containerDispatchActive = activeContainer.ok && activeContainer.container !== null;
      const profileEnvError = containerDispatchActive ? null : resolveCliProfileEnvError();
      let helpArgv = argv;
      if (containerDispatchActive || profileEnvError) {
        dropInvalidCliProfileEnv();
      }
      if (profileEnvError) {
        helpArgv = await normalizeHelpArgv(argv);
      }
      if (await tryHandleRootHelpFastPath(helpArgv)) {
        await flushEntryStartupTraceForEarlyReturn(argv);
        requestExitAfterOneShotOutput(defaultRuntime);
        return;
      }
      if (await tryHandlePrecomputedCommandHelpFastPath(helpArgv)) {
        await flushEntryStartupTraceForEarlyReturn(argv);
        requestExitAfterOneShotOutput(defaultRuntime);
        return;
      }
      if (profileEnvError) {
        await writeCapturedCliArgumentError(profileEnvError);
        process.exitCode = 2;
        requestExitAfterOneShotOutput(defaultRuntime, 2);
        return;
      }
      const { runCli } = await gatewayEntryStartupTrace.measure(
        "run-main-import",
        () => import("./cli/run-main.js"),
      );
      failureHandler = await prepareCliFailureHandler(argv, () => commandStarted);
      commandStarted = true;
      await runCli(argv, {
        additionalStartupTrace: gatewayEntryStartupTrace,
        runtimeRecoveryEnv: inheritedRuntimeEnv,
        retainConsoleRoutingUntilProcessExit: true,
      });
    },
    onError: async (error) =>
      (failureHandler ?? (await prepareCliFailureHandler(argv, () => commandStarted)))(error),
  });
}
