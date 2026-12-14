import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureRepoNodeModulesLink } from "./local-check-runtime.mts";
import { hasManagedCleanupParent } from "./managed-cleanup-handoff.mts";

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const DEFAULT_FORCE_KILL_DELAY_MS = 5_000;
const FORWARDED_COMPILER_FLAGS = new Set([
  "--maglev",
  "--no-maglev",
  "--concurrent-sparkplug",
  "--no-concurrent-sparkplug",
]);
const SHIM_CHECKOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function resolveForwardedNodeCompilerArgs(execArgv = process.execArgv) {
  return execArgv.filter((arg) => FORWARDED_COMPILER_FLAGS.has(arg));
}

export function resolveConfiguredModulesDir(checkoutRoot) {
  const modulesDir =
    (process.env.PNPM_CONFIG_MODULES_DIR ?? process.env.pnpm_config_modules_dir) ||
    process.env.npm_config_modules_dir;
  return modulesDir ? path.resolve(checkoutRoot, modulesDir) : undefined;
}

export function resolveTsxImport(checkoutRoot) {
  const localModulesDir = path.resolve(checkoutRoot, "node_modules");
  const configuredModulesDir = resolveConfiguredModulesDir(checkoutRoot);
  const candidates = configuredModulesDir
    ? [configuredModulesDir, localModulesDir]
    : [localModulesDir];
  for (const selectedModulesDir of candidates) {
    const tsxManifest = path.join(selectedModulesDir, "tsx", "package.json");
    if (!existsSync(tsxManifest)) {
      continue;
    }
    const require = createRequire(tsxManifest);
    const importUrl = pathToFileURL(require.resolve("tsx/esm")).href;
    if (selectedModulesDir === configuredModulesDir) {
      ensureRepoNodeModulesLink(selectedModulesDir, { cwd: checkoutRoot });
    }
    return importUrl;
  }
  throw new Error(
    `Repository dependencies are missing from ${localModulesDir}. Run pnpm install --frozen-lockfile in an independently owned checkout.`,
  );
}

function configureToolingTsx() {
  process.env.TSX_DISABLE_CACHE = "1";
  const checkoutTsconfig = path.join(SHIM_CHECKOUT_ROOT, "tsconfig.json");
  if (
    process.env.TSX_TSCONFIG_PATH === undefined &&
    !existsSync(path.join(process.cwd(), "tsconfig.json")) &&
    existsSync(checkoutTsconfig)
  ) {
    process.env.TSX_TSCONFIG_PATH = checkoutTsconfig;
  }
}

export async function registerToolingTsx() {
  configureToolingTsx();
  await import(resolveTsxImport(SHIM_CHECKOUT_ROOT));
}

function signalExitCode(signal) {
  const signalNumber = osConstants.signals[signal];
  return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

function writeFailureTrailer(tool, exitCode) {
  if (tool && exitCode !== 0) {
    console.error(`[${tool}] FAILED (exit ${exitCode})`);
  }
}

function signalChild(child, signal, detached) {
  if (!child?.pid) {
    return;
  }
  try {
    if (detached && process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ESRCH") {
      console.error(error);
    }
  }
}

async function runCliShimProcess(moduleUrl, options, nodeArgs, onReady) {
  if (nodeArgs.length === 0) {
    const modulesDir = resolveConfiguredModulesDir(SHIM_CHECKOUT_ROOT);
    if (modulesDir) {
      ensureRepoNodeModulesLink(modulesDir, { cwd: SHIM_CHECKOUT_ROOT });
    }
  }
  const nodeExecutable = options.executable ?? (process.versions.bun ? "node" : process.execPath);
  const commandArgs = [
    ...nodeArgs,
    ...resolveForwardedNodeCompilerArgs(),
    ...(options.execArgv ?? []),
    ...(options.workerRun
      ? [
          path.join(SHIM_CHECKOUT_ROOT, "scripts/lib/vitest-worker-bootstrap.mts"),
          options.workerRun.descriptor.directory,
          ...(options.workerRun.descriptor.preset && options.workerRun.descriptor.preset !== "full"
            ? [`--worker-preset=${options.workerRun.descriptor.preset}`]
            : []),
        ]
      : []),
    fileURLToPath(new URL(options.implementation, moduleUrl)),
    ...process.argv.slice(2),
  ];
  if (
    options.terminationOwner === "implementation" &&
    options.detached !== false &&
    hasManagedCleanupParent()
  ) {
    const { runManagedCommand } = await import("./managed-child-process.mts");
    let childSignal;
    let interrupted = false;
    const exitCode = await runManagedCommand({
      bin: nodeExecutable,
      args: commandArgs,
      cwd: process.cwd(),
      env: process.env,
      stdio: options.workerRun
        ? ["inherit", "inherit", "inherit", "ipc"]
        : (options.stdio ?? "inherit"),
      signalKillGraceMs: options.forceKillDelayMs,
      requireProcessTreeExit: true,
      waitForCleanupRelease: true,
      shell: false,
      onSignal() {
        interrupted = true;
      },
      onReady(child) {
        onReady?.(child);
        child.once("exit", (_code, signal) => {
          childSignal = signal;
        });
      },
    });
    writeFailureTrailer(options.failureTool, exitCode);
    if (childSignal && !interrupted) {
      process.kill(process.pid, childSignal);
      return { interrupted };
    }
    process.exitCode = exitCode;
    return { interrupted };
  }
  const detached = options.detached ?? (process.platform !== "win32" && !process.stdin.isTTY);
  const forceKillDelayMs = options.forceKillDelayMs ?? DEFAULT_FORCE_KILL_DELAY_MS;
  let child = null;
  let forceKillTimer = null;
  let interrupted = false;
  const signalHandlers = new Map();
  const cleanup = () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    for (const [signal, handler] of signalHandlers) {
      process.off(signal, handler);
    }
    process.off("exit", exitHandler);
  };
  const exitHandler = () => signalChild(child, "SIGTERM", detached);

  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      interrupted = true;
      signalChild(child, signal, detached);
      if (options.terminationOwner !== "implementation") {
        forceKillTimer ??= setTimeout(
          () => signalChild(child, "SIGKILL", detached),
          forceKillDelayMs,
        );
        forceKillTimer.unref();
      }
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  process.on("exit", exitHandler);

  try {
    child = childProcess.spawn(nodeExecutable, commandArgs, {
      cwd: process.cwd(),
      detached,
      env: process.env,
      stdio: options.workerRun
        ? ["inherit", "inherit", "inherit", "ipc"]
        : (options.stdio ?? "inherit"),
    });
    onReady?.(child);
    const result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    cleanup();

    if (result.signal) {
      writeFailureTrailer(options.failureTool, signalExitCode(result.signal));
      process.kill(process.pid, result.signal);
      return { interrupted };
    }
    const exitCode = result.code ?? options.failureExitCode ?? 1;
    writeFailureTrailer(options.failureTool, exitCode);
    process.exitCode = exitCode;
    return { interrupted };
  } catch (error) {
    cleanup();
    if (options.workerRun) {
      throw error;
    }
    console.error(error);
    const exitCode = options.failureExitCode ?? 1;
    writeFailureTrailer(options.failureTool, exitCode);
    process.exitCode = exitCode;
    return { interrupted };
  }
}

async function runCliShimInner(moduleUrl, options, nodeArgs) {
  if (!options.workerRun) {
    return runCliShimProcess(moduleUrl, options, nodeArgs);
  }
  return options.workerRun.withBorrower((onReady) =>
    runCliShimProcess(moduleUrl, options, nodeArgs, onReady),
  );
}

async function runCliShim(moduleUrl, options, nodeArgs) {
  try {
    return await runCliShimInner(moduleUrl, options, nodeArgs);
  } catch (error) {
    console.error(error);
    const exitCode = options.failureExitCode ?? 1;
    writeFailureTrailer(options.failureTool, exitCode);
    process.exitCode = exitCode;
    return { interrupted: false };
  }
}

export function runNodeCliShim(moduleUrl, options = {}) {
  return runCliShim(moduleUrl, options, []);
}

export async function runTsxCliShim(moduleUrl, options = {}) {
  if (options.toolingDependencies) {
    try {
      const { toolingDependencyOptions } = await import("./tooling-dependencies.mjs");
      const tooling = toolingDependencyOptions(SHIM_CHECKOUT_ROOT, options.toolingDependencies, {
        tsx: true,
      });
      if (tooling.tsxImport) {
        configureToolingTsx();
        return runCliShim(moduleUrl, options, [...tooling.execArgv, "--import", tooling.tsxImport]);
      }
    } catch (error) {
      console.error(error);
      writeFailureTrailer(options.failureTool, 1);
      process.exitCode = 1;
      return { interrupted: false };
    }
  }
  return runCliShim(moduleUrl, options, ["--import", new URL("../tsx.mjs", import.meta.url).href]);
}
