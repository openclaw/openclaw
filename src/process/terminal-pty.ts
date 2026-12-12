import path from "node:path";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { resolveNodeRuntimeExecutableAsync } from "../infra/node-runtime-executable.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsExecutablePath,
  resolveWindowsSpawnProgram,
} from "../plugin-sdk/windows-spawn.js";
import { signalPtySessionTree } from "./kill-tree.js";
import { prepareAgentCoreDumpLimit } from "./linux-core-dump.js";
import { getAgentExecCgroup, type ProcessExecutionIntent } from "./linux-exec-cgroup.js";
import { recordUnobservedProcessExecution } from "./process-execution-witness.js";
import { resolvePtyTerminalName, setPtyTerminalName } from "./pty-terminal-name.js";
import { getSpawnBroker } from "./spawn-broker/context.js";
import { prepareChildProcessSpawnRecorder } from "./spawn-diagnostics.js";
import type { SpawnInitiation } from "./spawn-initiation.js";
import {
  buildWindowsCmdExeCommandLine,
  isWindowsBatchCommand,
  resolveTrustedWindowsCmdExe,
} from "./windows-command.js";

/** Live PTY handle shared by gateway terminals and node-host commands. */
export type TerminalPtySubscription = { dispose(): void };

export type TerminalPtyHandle = {
  pid: number;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  onData(listener: (chunk: string) => void): TerminalPtySubscription | void;
  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): TerminalPtySubscription | void;
  kill(signal?: string): void;
};

function resolveTerminalNodeExecutable(env: NodeJS.ProcessEnv): string {
  // Packaged OpenClaw/Bun hosts cannot interpret npm's JavaScript entrypoint.
  // Use the running binary only when it is Node; otherwise require PATH node.exe.
  const candidate =
    path.win32.basename(process.execPath).toLowerCase() === "node.exe"
      ? process.execPath
      : resolveWindowsExecutablePath("node", env);
  if (path.win32.basename(candidate).toLowerCase() === "node.exe") {
    return candidate;
  }
  throw new Error(
    "A Node executable is required to launch this Windows npm wrapper; add node.exe to PATH.",
  );
}

export type TerminalPtySpawnParams = {
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  file: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  name?: string;
  cols: number;
  rows: number;
};

type BunTerminalCapability = { Terminal?: { prototype?: { pause?: unknown } } };

function bunTerminalHasFlowControl(): boolean {
  // SAFETY: Bun is an optional runtime global; only the pause capability is inspected.
  const bun = (globalThis as typeof globalThis & { Bun?: BunTerminalCapability }).Bun;
  return typeof bun?.Terminal?.prototype?.pause === "function";
}

/** A standalone image runs its own helper; other installs need Node for node-pty. */
export async function resolveTerminalPtyHelper(): Promise<
  { executable: string; worker: URL } | undefined
> {
  const worker = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.terminalPty);
  const executable = isEmbeddedStandaloneModule(worker.href)
    ? process.execPath
    : await resolveNodeRuntimeExecutableAsync();
  return executable ? { executable, worker } : undefined;
}

export async function spawnTerminalPty(
  params: TerminalPtySpawnParams,
  lifecycle?: {
    abortSignal?: AbortSignal;
    assertCurrent?: () => void;
    prepareCurrent?: () => Promise<void>;
    initiateSpawn?: SpawnInitiation;
  },
): Promise<TerminalPtyHandle> {
  const assertCurrent = () => {
    lifecycle?.assertCurrent?.();
    if (lifecycle?.abortSignal?.aborted) {
      throw new Error("PTY construction aborted");
    }
  };
  assertCurrent();
  const needsNodeFlowControl =
    process.versions.bun && process.platform !== "win32" && !bunTerminalHasFlowControl();
  const execCgroup =
    params.executionIntent === "agent-tool"
      ? getAgentExecCgroup(params.executionScopeKey)
      : undefined;
  const canIsolate = execCgroup && (needsNodeFlowControl || (await resolveTerminalPtyHelper()));
  if (execCgroup && !canIsolate) {
    process.emitWarning(
      "Agent exec isolation is partial: Node is unavailable for the terminal helper; native PTY commands remain in the Gateway cgroup. Add node to PATH to isolate them.",
    );
  }
  if (getSpawnBroker() || canIsolate || needsNodeFlowControl) {
    const recordSpawn = prepareChildProcessSpawnRecorder(params.file, params.args);
    // The broker launches the existing helper, which owns PTY I/O and exec cgroup placement.
    const { spawnNodeTerminalPty } = await import("./terminal-pty-node.js");
    assertCurrent();
    recordUnobservedProcessExecution();
    const pty = await spawnNodeTerminalPty(
      params,
      assertCurrent,
      lifecycle?.initiateSpawn,
      lifecycle?.prepareCurrent,
    );
    if (pty.pid > 0) {
      recordSpawn?.();
    }
    return pty;
  }
  const launch = await prepareTerminalPty(params);
  await lifecycle?.prepareCurrent?.();
  assertCurrent();
  return lifecycle?.initiateSpawn ? lifecycle.initiateSpawn(launch) : launch();
}

/** Load the native backend before a remote host grants the final synchronous launch. */
export async function prepareTerminalPty(
  params: TerminalPtySpawnParams,
): Promise<() => TerminalPtyHandle> {
  const recordSpawn = prepareChildProcessSpawnRecorder(params.file, params.args);
  const limited = prepareAgentCoreDumpLimit(params.file, params.args, params.executionIntent);
  const env = params.env ? { ...params.env } : undefined;
  // Ambient TERM=dumb describes the gateway/node host, not this real PTY.
  // Passing it through makes interactive CLIs refuse to start in the web terminal.
  const terminalName = resolvePtyTerminalName(
    params.name ?? resolveEnvironmentValue(env ?? process.env, "TERM", process.platform),
  );
  if (env) {
    setPtyTerminalName({ env, name: terminalName, platform: process.platform });
  }
  if (process.versions.bun && process.platform !== "win32") {
    // Bun closes node-pty's nonblocking tty.ReadStream on EAGAIN; use its native PTY.
    const { spawnBunTerminalPty } = await import("./terminal-pty-bun.js");
    const bunEnv = env ?? inheritedTerminalEnv(terminalName);
    // node-pty always exports the child's working directory as PWD.
    bunEnv.PWD = params.cwd ?? process.cwd();
    return () => {
      recordUnobservedProcessExecution();
      const pty = spawnBunTerminalPty({
        ...params,
        file: limited.command,
        args: limited.args,
        env: bunEnv,
        name: terminalName,
      });
      if (pty.pid > 0) {
        recordSpawn?.();
      }
      return pty;
    };
  }
  const { spawn } = await import("@lydell/node-pty");
  const { command: file, args } = limited;
  const invocationEnv = env ?? process.env;
  const invocation = ((): { file: string; args: string[] | string } => {
    if (!isWindowsBatchCommand(file)) {
      return { file, args };
    }
    const program = resolveWindowsSpawnProgram({
      command: file,
      platform: process.platform,
      env: invocationEnv,
      execPath: process.execPath,
      allowShellFallback: true,
    });
    if (program.resolution !== "shell-fallback") {
      const resolvedInvocation = materializeWindowsSpawnProgram(
        program.resolution === "node-entrypoint"
          ? { ...program, command: resolveTerminalNodeExecutable(invocationEnv) }
          : program,
        args,
      );
      return { file: resolvedInvocation.command, args: resolvedInvocation.argv };
    }
    return {
      file:
        resolveEnvironmentValue(invocationEnv, "COMSPEC")?.trim() || resolveTrustedWindowsCmdExe(),
      // node-pty preserves string tails verbatim; arrays would escape the prepared cmd quotes again.
      args: `/d /s /c ${buildWindowsCmdExeCommandLine(file, args)}`,
    };
  })();
  return () => {
    recordUnobservedProcessExecution();
    const pty = spawn(invocation.file, invocation.args, {
      name: terminalName,
      cols: params.cols,
      rows: params.rows,
      cwd: params.cwd,
      env,
    });
    if (pty.pid > 0) {
      recordSpawn?.();
    } else if (recordSpawn && process.platform === "win32") {
      // ConPTY assigns its PID asynchronously. Silent open terminals are attributed
      // at their first data or exit; telemetry never delays the admitted handle.
      let settled = false;
      const observe = (exited = false) => {
        if (settled || (pty.pid <= 0 && !exited)) {
          return;
        }
        settled = true;
        if (pty.pid > 0) {
          recordSpawn();
        }
        dataSubscription.dispose();
        exitSubscription.dispose();
      };
      const dataSubscription = pty.onData(() => observe());
      const exitSubscription = pty.onExit(() => observe(true));
    }
    return {
      get pid() {
        return pty.pid;
      },
      // SAFETY: node-pty accepts Buffer input at runtime although its declaration exposes string.
      write: (data) => pty.write(data as string),
      resize: (cols, rows) => pty.resize(cols, rows),
      pause: () => pty.pause(),
      resume: () => pty.resume(),
      onData: (listener) => pty.onData(listener),
      onExit: (listener) => pty.onExit(listener),
      kill: (signal) =>
        signalTerminalPtyTree(pty.pid, signal, (sig) =>
          process.platform === "win32" ? pty.kill() : pty.kill(sig),
        ),
    } satisfies TerminalPtyHandle;
  };
}

// node-pty inherits process.env without host terminal-multiplexer state.
const HOST_TERMINAL_ENV_KEYS = new Set([
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "WINDOWID",
  "TERMCAP",
  "COLUMNS",
  "LINES",
]);

function inheritedTerminalEnv(terminalName: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !HOST_TERMINAL_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  env.TERM = terminalName;
  return env;
}

// A long-running child of the interactive shell must not survive terminal
// close. Signal the process tree, matching the process supervisor contract.
export function signalTerminalPtyTree(
  pid: number,
  signal: string | undefined,
  signalDirect: (signal: NodeJS.Signals) => void,
): void {
  const sig = (signal ?? "SIGKILL") as NodeJS.Signals;
  try {
    if ((sig === "SIGKILL" || sig === "SIGTERM") && pid > 0) {
      // The PTY child leads a new session/process group; retain descendant
      // cleanup after the shell exits and only its group remains.
      signalPtySessionTree(pid, sig);
    } else {
      signalDirect(sig);
    }
  } catch {
    // Process may already be gone; teardown is best-effort.
  }
}
