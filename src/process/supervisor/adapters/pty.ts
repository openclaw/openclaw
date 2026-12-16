import { resolveEnvironmentValue } from "../../../infra/process-env.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { prepareOomScoreAdjustedSpawn } from "../../linux-oom-score.js";
import { resolvePtyTerminalName, setPtyTerminalName } from "../../pty-terminal-name.js";
import type { TerminalPtySubscription } from "../../terminal-pty.js";
import type { ManagedRunStdin, ProcessAdapterConstruction, SpawnProcessAdapter } from "../types.js";
import { toStringEnv } from "./env.js";

const FORCE_KILL_WAIT_FALLBACK_MS = 4000;
declare const WORKER_DEPLOY_BUILD: boolean;

export async function createPtyAdapter(
  params: ProcessAdapterConstruction & {
    shell: string;
    args: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    cols?: number;
    rows?: number;
    name?: string;
  },
): Promise<SpawnProcessAdapter> {
  // Worker deploys are portable JavaScript artifacts; exec falls back to the child adapter
  // instead of binding the Gateway host's native PTY binary into the bundle.
  if (typeof WORKER_DEPLOY_BUILD === "boolean" && WORKER_DEPLOY_BUILD) {
    throw new Error("PTY is unavailable in the portable worker runtime");
  }
  const { signalTerminalPtyTree, spawnTerminalPty } = await import("../../terminal-pty.js");
  const baseEnv = params.env ? toStringEnv(params.env) : undefined;
  const preparedSpawn = prepareOomScoreAdjustedSpawn(params.shell, params.args, { env: baseEnv });
  const terminalName = resolvePtyTerminalName(
    params.name ??
      resolveEnvironmentValue(preparedSpawn.env, "TERM", process.platform) ??
      resolveEnvironmentValue(process.env, "TERM", process.platform),
  );
  const spawnEnv = preparedSpawn.env
    ? toStringEnv(preparedSpawn.env)
    : process.platform === "win32"
      ? toStringEnv(process.env)
      : undefined;
  // Unix node-pty rewrites child TERM from name; Windows forwards env unchanged.
  if (spawnEnv) {
    setPtyTerminalName({ env: spawnEnv, name: terminalName, platform: process.platform });
  }
  const pty = await spawnTerminalPty(
    {
      executionIntent: params.executionIntent,
      executionScopeKey: params.executionScopeKey,
      file: preparedSpawn.command,
      args: preparedSpawn.args,
      cwd: params.cwd,
      env: spawnEnv,
      name: terminalName,
      cols: params.cols ?? 120,
      rows: params.rows ?? 30,
    },
    {
      abortSignal: params.abortSignal,
      initiateSpawn: params.initiateSpawn,
      assertCurrent: () => {
        params.assertCurrent?.();
        params.beforeSpawn?.();
      },
    },
  );
  try {
    params.assertCurrent?.();
    if (params.abortSignal?.aborted) {
      throw new Error("PTY construction aborted");
    }
  } catch (error) {
    try {
      pty.kill();
    } catch {
      // The stale PTY may already have exited while the ownership check ran.
    }
    throw error;
  }
  const cleanup = createDeferredCore();
  void cleanup.promise.catch(() => {});
  params.onSpawnCleanup?.(cleanup.promise);
  let dataListener: TerminalPtySubscription | null = null;
  let exitListener: TerminalPtySubscription | null = null;
  const completion = createDeferredCore<{
    code: number | null;
    signal: NodeJS.Signals | number | null;
  }>();
  let waitSettled = false;
  let forceKillWaitFallbackTimer: NodeJS.Timeout | null = null;
  let stdinDestroyed = false;
  let stdinEnded = false;

  const clearForceKillWaitFallback = () => {
    if (!forceKillWaitFallbackTimer) {
      return;
    }
    clearTimeout(forceKillWaitFallbackTimer);
    forceKillWaitFallbackTimer = null;
  };

  const settleWait = (value: { code: number | null; signal: NodeJS.Signals | number | null }) => {
    if (waitSettled) {
      return;
    }
    waitSettled = true;
    clearForceKillWaitFallback();
    stdinDestroyed = true;
    stdinEnded = true;
    completion.resolve(value);
  };

  const scheduleForceKillWaitFallback = (signal: NodeJS.Signals) => {
    clearForceKillWaitFallback();
    // Some PTY hosts fail to emit onExit after kill; use a delayed fallback
    // so callers can still unblock without marking termination immediately.
    forceKillWaitFallbackTimer = setTimeout(() => {
      cleanup.reject(new Error("PTY cleanup could not be confirmed before the kill deadline"));
      settleWait({ code: null, signal });
    }, FORCE_KILL_WAIT_FALLBACK_MS);
    forceKillWaitFallbackTimer.unref();
  };

  exitListener =
    pty.onExit((event) => {
      cleanup.resolve();
      const signal = event.signal && event.signal !== 0 ? event.signal : null;
      settleWait({ code: event.exitCode ?? null, signal });
    }) ?? null;

  let partialLine = false;
  const stdin: ManagedRunStdin = {
    terminalName,
    get destroyed() {
      return stdinDestroyed;
    },
    get writable() {
      return !stdinDestroyed && !stdinEnded;
    },
    get writableEnded() {
      return stdinEnded;
    },
    get writableFinished() {
      return stdinEnded;
    },
    write: (data, cb) => {
      try {
        pty.write(data);
        if (data.length > 0) {
          const last = typeof data === "string" ? data.charCodeAt(data.length - 1) : data.at(-1);
          partialLine = last !== 0x0a && last !== 0x0d;
        }
        cb?.(null);
      } catch (err) {
        cb?.(err as Error);
      }
    },
    end: () => {
      stdinEnded = true;
      // Canonical EOF releases a partial line; a second EOF ends the next read.
      const eof = process.platform === "win32" ? "\x1a" : partialLine ? "\x04\x04" : "\x04";
      pty.write(eof);
    },
    destroy: () => {
      stdinDestroyed = true;
      stdinEnded = true;
    },
  };

  return {
    pid: pty.pid || undefined,
    stdin,
    oomScoreWrapperSelected: preparedSpawn.wrapped,
    supportsRawOutput: false,
    onStdout: (listener) => {
      dataListener = pty.onData(listener) ?? null;
    },
    onStderr: () => {}, // PTY output is unified.
    wait: () => completion.promise,
    kill: (signal = "SIGKILL") => {
      signalTerminalPtyTree(pty.pid, signal, (directSignal) => pty.kill(directSignal));

      if (signal === "SIGKILL") {
        scheduleForceKillWaitFallback(signal);
      }
    },
    dispose: () => {
      stdinDestroyed = true;
      stdinEnded = true;
      for (const listener of [dataListener, exitListener]) {
        try {
          listener?.dispose();
        } catch {
          // Both subscriptions must be released even if one disposal fails.
        }
      }
      clearForceKillWaitFallback();
      dataListener = null;
      exitListener = null;
      settleWait({ code: null, signal: null });
    },
  };
}
