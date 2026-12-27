#!/usr/bin/env node
import { existsSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveOpenClawCliInvocation, resolveOpenClawCliRespawn } from "../cli-invocation.mjs";
import {
  enableOpenClawCompileCache,
  resolveOpenClawCompileCacheDirectory,
  resolveOpenClawCompileCacheRespawnEnv,
} from "../node-compile-cache.mjs";
import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";
import {
  AGENT_EXEC_WORKER_ARG,
  isStandaloneAgentExec,
  resolveCliArgvInvocation,
} from "./cli/argv-invocation.js";
import { resolveCliDatabaseProcessRole } from "./cli/database-process-role.js";
import { isForegroundGatewayRunArgv } from "./cli/gateway-run-argv.js";
import {
  isForegroundGmailRunArgv,
  shouldKeepNativeHookRelayInProcess,
} from "./cli/respawn-policy.js";
import { tryRunUpdateAdmissionBeforeStartup } from "./cli/run-main-update-admission.js";
import {
  configureGatewayStartupTraceConsoleFormatting,
  createGatewayDispatchStartupTrace,
} from "./cli/startup-trace.js";
import { normalizeWindowsArgv } from "./cli/windows-argv.js";
import { installDatabaseProcessRole } from "./infra/database-engine/admission-scope.js";
import { isMainModule } from "./infra/is-main.js";
import "./shared/detached-async-context.js";

const isMain = isMainModule({
  currentFile: fileURLToPath(import.meta.url),
});
const packageRootUrl = new URL("../", import.meta.url);
const forwarded = isMain && (await forwardToReleaseLauncher(packageRootUrl));
const reportRetained =
  isMain && !forwarded && process.argv[2] === AGENT_EXEC_WORKER_ARG
    ? await (await import("./cli/agent-exec-process.js")).admitAgentExecWorker(process.argv)
    : undefined;
if (isMain && !forwarded) {
  installDatabaseProcessRole(resolveCliDatabaseProcessRole(normalizeWindowsArgv(process.argv)));
}
const handledAdmission =
  isMain &&
  (forwarded || (await tryRunUpdateAdmissionBeforeStartup(resolveCliArgvInvocation(process.argv))));
if (
  !handledAdmission &&
  !existsSync(new URL("entry.ts", import.meta.url)) &&
  (existsSync(new URL(".openclaw-lifecycle-pending", packageRootUrl)) ||
    existsSync(new URL("dist/openclaw-install-guard", packageRootUrl)))
) {
  const { completePendingPackageLifecycle } = await import("./infra/package-lifecycle.js");
  try {
    await completePendingPackageLifecycle({ packageRoot: fileURLToPath(packageRootUrl) });
  } catch (error) {
    throw new Error(
      `OpenClaw package lifecycle is incomplete. Reinstall with package scripts enabled, then retry. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

type LegacyCliDeps = {
  runCli: (
    argv: string[],
    options?: {
      retainConsoleRoutingUntilProcessExit?: boolean;
    },
  ) => Promise<void>;
};

type LibraryExports = typeof import("./library.js");

export let applyTemplate: LibraryExports["applyTemplate"];
export let createDefaultDeps: LibraryExports["createDefaultDeps"];
export let deriveSessionKey: LibraryExports["deriveSessionKey"];
export let describePortOwner: LibraryExports["describePortOwner"];
export let ensureBinary: LibraryExports["ensureBinary"];
export let ensurePortAvailable: LibraryExports["ensurePortAvailable"];
export let getReplyFromConfig: LibraryExports["getReplyFromConfig"];
export let handlePortError: LibraryExports["handlePortError"];
export let loadConfig: LibraryExports["loadConfig"];
export let monitorWebChannel: LibraryExports["monitorWebChannel"];
export let normalizeE164: LibraryExports["normalizeE164"];
export let PortInUseError: LibraryExports["PortInUseError"];
export let promptYesNo: LibraryExports["promptYesNo"];
export let resolveSessionKey: LibraryExports["resolveSessionKey"];
export let resolveStorePath: LibraryExports["resolveStorePath"];
export let runCommandWithTimeout: LibraryExports["runCommandWithTimeout"];
export let runExec: LibraryExports["runExec"];
export let waitForever: LibraryExports["waitForever"];

async function loadLegacyCliDeps(argv: string[]): Promise<LegacyCliDeps> {
  const startupTrace = createGatewayDispatchStartupTrace(argv, "entry");
  await configureGatewayStartupTraceConsoleFormatting(startupTrace);
  const { runCli } = await startupTrace.measure(
    "run-main-import",
    () => import("./cli/run-main.js"),
  );
  return { runCli };
}

export async function runLegacyCliEntry(
  argv: string[] = process.argv,
  deps?: LegacyCliDeps,
  options?: {
    retainConsoleRoutingUntilProcessExit?: boolean;
  },
): Promise<void> {
  const { runCli } = deps ?? (await loadLegacyCliDeps(argv));
  await runCli(argv, options);
}

const handledRootVersion =
  isMain &&
  !handledAdmission &&
  (await import("./entry.version-fast-path.js")).tryHandleRootVersionFastPath(process.argv);
if (!isMain) {
  ({
    applyTemplate,
    createDefaultDeps,
    deriveSessionKey,
    describePortOwner,
    ensureBinary,
    ensurePortAvailable,
    getReplyFromConfig,
    handlePortError,
    loadConfig,
    monitorWebChannel,
    normalizeE164,
    PortInUseError,
    promptYesNo,
    resolveSessionKey,
    resolveStorePath,
    runCommandWithTimeout,
    runExec,
    waitForever,
  } = await import("./library.js"));
}

const shouldRunCli = isMain && !handledRootVersion && !handledAdmission;
const compileCacheDirectory = shouldRunCli
  ? resolveOpenClawCompileCacheDirectory({
      installRoot: fileURLToPath(packageRootUrl),
      foregroundGateway: isForegroundGatewayRunArgv(process.argv),
    })
  : undefined;
const compileCacheRespawnEnv =
  shouldRunCli &&
  !reportRetained &&
  !isForegroundGmailRunArgv(process.argv) &&
  !shouldKeepNativeHookRelayInProcess(process.argv, process.platform)
    ? resolveOpenClawCompileCacheRespawnEnv({
        directory: compileCacheDirectory,
        foregroundGateway: isForegroundGatewayRunArgv(process.argv),
      })
    : undefined;
if (compileCacheRespawnEnv) {
  const { command, args } = resolveOpenClawCliInvocation({
    entryPath: fileURLToPath(import.meta.url),
  });
  if (process.platform !== "win32" && process.execve && isForegroundGatewayRunArgv(process.argv)) {
    process.execve(command, [command, ...args], compileCacheRespawnEnv);
  }
  const { runRespawnedChild } = await import("../node-runtime-recovery.mjs");
  await runRespawnedChild(
    resolveOpenClawCliRespawn({
      entryPath: fileURLToPath(import.meta.url),
      env: compileCacheRespawnEnv,
    }),
  );
}
if (
  shouldRunCli &&
  !compileCacheRespawnEnv &&
  !reportRetained &&
  isStandaloneAgentExec(process.argv)
) {
  const { runSupervisedAgentExec } = await import("./cli/agent-exec-process.js");
  process.exitCode = await runSupervisedAgentExec(process.argv);
} else if (shouldRunCli && !compileCacheRespawnEnv) {
  enableOpenClawCompileCache({
    directory: compileCacheDirectory,
    foregroundGateway: isForegroundGatewayRunArgv(process.argv),
  });
  const [
    {
      formatCliFailureLines,
      formatCliJsonFailure,
      installCliUncaughtExceptionHandler,
      isExpectedCliError,
    },
    { isJsonOutputModeActive },
    { runCliWithExitFinalization },
    { withCliProcessScope },
    { runFatalErrorHooks },
    { installUnhandledRejectionHandler },
  ] = await Promise.all([
    import("./cli/failure-output.js"),
    import("./cli/json-output-mode.js"),
    import("./cli/one-shot-exit.js"),
    import("./cli/runtime-cleanup-scope.js"),
    import("./infra/fatal-error-hooks.js"),
    import("./infra/unhandled-rejections.js"),
  ]);

  const { defaultRuntime, restoreRuntimeTerminalState } = await import("./runtime.js");

  installUnhandledRejectionHandler();

  installCliUncaughtExceptionHandler();

  void runCliWithExitFinalization({
    reportRetained,
    run: () =>
      withCliProcessScope(() =>
        runLegacyCliEntry(process.argv, undefined, {
          retainConsoleRoutingUntilProcessExit: true,
        }),
      ),
    onError: (err) => {
      if (isJsonOutputModeActive(process.argv)) {
        defaultRuntime.writeJson(formatCliJsonFailure(err));
      }
      for (const line of formatCliFailureLines({
        title: "The CLI command failed.",
        error: err,
        argv: process.argv,
      })) {
        console.error(line);
      }
      if (!isExpectedCliError(err)) {
        for (const message of runFatalErrorHooks({ reason: "legacy_cli_failure", error: err })) {
          console.error("[openclaw]", message);
        }
      }
      restoreRuntimeTerminalState("legacy cli failure");
      process.exitCode = 1;
    },
  });
}
