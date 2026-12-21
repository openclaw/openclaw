import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveEnvironmentValue } from "../../../infra/process-env.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { prepareOomScoreAdjustedSpawn } from "../../linux-oom-score.js";
import { resolvePtyTerminalName, setPtyTerminalName } from "../../pty-terminal-name.js";
import type { TerminalPtySubscription } from "../../terminal-pty.js";
import type { ManagedRunStdin, ProcessAdapterConstruction, SpawnProcessAdapter } from "../types.js";
import { toStringEnv } from "./env.js";

const FORCE_KILL_WAIT_FALLBACK_MS = 4000;
const LINUX_CANONICAL_LINE_BYTES = 4095;
const UNIX98_PTY_SLAVE_MAJOR = 136;
declare const WORKER_DEPLOY_BUILD: boolean;

function linuxTerminalSettings(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const tty = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ", 5)[4]);
    if (((tty >>> 8) & 0xfff) !== UNIX98_PTY_SLAVE_MAJOR) {
      return undefined;
    }
    const minor = (tty & 0xff) | ((tty >>> 12) & 0xfff00);
    const result = spawnSync("stty", ["-F", `/dev/pts/${minor}`, "-a"], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      encoding: "utf8",
      timeout: 500,
    });
    return result.status === 0 ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

function linuxPtyLineShape(
  pid: number,
  pending: { line: string; literalNext: boolean },
  data: string | Buffer,
) {
  if (!data.length) {
    return pending;
  }
  const settings = linuxTerminalSettings(pid);
  const flags = new Set(settings?.split(/\s+/));
  if (!settings || !flags.has("icanon")) {
    return { line: "", literalNext: false };
  }
  const controls = new Map<number, string>();
  for (const [, name, key] of settings.matchAll(/\b(\w+) = (\^.|.);/gu)) {
    if (name && key) {
      controls.set(key.length === 2 ? key.charCodeAt(1) ^ 0x40 : key.charCodeAt(0), name);
    }
  }
  let { line, literalNext } = pending;
  for (const byte of typeof data === "string" ? Buffer.from(data) : data) {
    const quoted = literalNext;
    literalNext = false;
    const control = quoted ? undefined : controls.get(byte);
    if (flags.has("iexten") && control === "lnext") {
      literalNext = true;
      continue;
    }
    if (flags.has("ixon") && (control === "start" || control === "stop")) {
      continue;
    }
    if (flags.has("isig") && (control === "intr" || control === "quit" || control === "susp")) {
      if (!flags.has("noflsh")) {
        line = "";
      }
      continue;
    }
    if (control === "erase") {
      line = line.slice(0, -1);
      continue;
    }
    if (flags.has("iexten") && control === "werase") {
      const lastWord = line.lastIndexOf("w");
      line = lastWord < 0 ? "" : line.slice(0, line.lastIndexOf(".", lastWord) + 1);
      continue;
    }
    if (!quoted && byte === 0x0d && flags.has("igncr")) {
      continue;
    }
    const newline = byte === 0x0a ? !flags.has("inlcr") : byte === 0x0d && flags.has("icrnl");
    if ((!quoted && newline) || control === "kill" || control === "eof") {
      line = "";
      continue;
    }
    if (line.length >= LINUX_CANONICAL_LINE_BYTES) {
      throw new Error(
        `OpenClaw rejected this entire write because Linux truncates lines over ${LINUX_CANONICAL_LINE_BYTES} bytes in canonical mode. Use a file for longer lines.`,
      );
    }
    line += /\w/u.test(String.fromCharCode(byte)) ? "w" : ".";
  }
  return { line, literalNext };
}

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
    } catch {}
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
  let pendingLineShape = { line: "", literalNext: false };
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
        const nextLineShape =
          process.platform === "linux"
            ? linuxPtyLineShape(pty.pid, pendingLineShape, data)
            : pendingLineShape;
        pty.write(data);
        pendingLineShape = nextLineShape;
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
    onStderr: () => {},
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
        } catch {}
      }
      clearForceKillWaitFallback();
      dataListener = null;
      exitListener = null;
      settleWait({ code: null, signal: null });
    },
  };
}
