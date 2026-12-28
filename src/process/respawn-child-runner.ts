import childProcess from "node:child_process";
import os from "node:os";
import {
  bindAgentExecParentSignals,
  forwardAgentExecSignal,
  createAgentExecLauncherBackstop,
} from "../../cli-parent-lifetime.mjs";
import { isLocalAgentExecCommandArgv, isUpdateCommandArgv } from "../infra/cli-root-options.js";
import {
  RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS,
  resolveLauncherStopTimeoutMs,
} from "../infra/gateway-shutdown-budget.js";
import { attachChildProcessBridge } from "./child-process-bridge.js";
import { signalProcessTree } from "./kill-tree.js";

export function runRespawnChildWithSignalBridge(params: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  detachForProcessTree?: boolean;
  onError: (error: unknown) => void | Promise<void>;
}): Promise<number> {
  const { command, args, env, onError } = params;
  const stdioIsTerminal = process.stdin.isTTY || process.stdout.isTTY;
  const detachForProcessTree =
    params.detachForProcessTree === true && process.platform !== "win32" && !stdioIsTerminal;
  const child = childProcess.spawn(command, args, {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env,
    detached: detachForProcessTree,
    windowsHide: !stdioIsTerminal,
  });

  const agentExec = isLocalAgentExecCommandArgv(process.argv);
  const signalExitGraceMs =
    resolveLauncherStopTimeoutMs({
      platform: process.platform,
      foreground: false,
      agentExec,
      update: isUpdateCommandArgv(process.argv),
    }) - RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS;
  let signalExitTimer: NodeJS.Timeout | undefined;
  let signalForceKillTimer: NodeJS.Timeout | undefined;
  let firstForwardedSignal: NodeJS.Signals | undefined;
  let hardKillBackstopStarted = false;
  let childExited = false;
  const clearSignalTimers = (): void => {
    backstop?.dispose();
    clearTimeout(signalExitTimer);
    clearTimeout(signalForceKillTimer);
    signalExitTimer = undefined;
    signalForceKillTimer = undefined;
  };
  const signalChild = (signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (detachForProcessTree && typeof child.pid === "number" && child.pid > 0) {
        signalProcessTree(child.pid, signal, { detached: true });
      } else {
        child.kill(signal === "SIGKILL" && process.platform === "win32" ? "SIGTERM" : signal);
      }
    } catch {}
  };
  const requestChildTermination = () => {
    signalChild("SIGTERM");
    signalForceKillTimer = setTimeout(() => {
      hardKillBackstopStarted = true;
      signalChild("SIGKILL");
    }, RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS);
    signalForceKillTimer.unref?.();
  };
  const backstop = agentExec
    ? createAgentExecLauncherBackstop(child, signalExitGraceMs, requestChildTermination, true)
    : undefined;
  const scheduleParentExit = (signal: NodeJS.Signals): void => {
    if (childExited) {
      return;
    }
    firstForwardedSignal ??= signal;
    if (backstop) {
      backstop.start();
      return;
    }
    if (signalExitTimer) {
      return;
    }
    signalExitTimer = setTimeout(requestChildTermination, signalExitGraceMs);
    signalExitTimer.unref?.();
  };

  const forward = agentExec
    ? (signal: NodeJS.Signals) => forwardAgentExecSignal(child, signal)
    : undefined;
  const bridge = attachChildProcessBridge(child, scheduleParentExit, forward);
  const unbindParent =
    forward &&
    bindAgentExecParentSignals((signal) => {
      if (!childExited) {
        scheduleParentExit(signal);
        forward(signal);
      }
    });

  child.once("exit", () => {
    childExited = true;
    if (firstForwardedSignal && detachForProcessTree) {
      signalChild("SIGKILL");
    }
    clearSignalTimers();
  });

  return new Promise<number>((resolve) => {
    let failed = false;
    let reporting = Promise.resolve();
    child.on("error", (error) => {
      if (child.pid !== undefined || failed) {
        return;
      }
      failed = true;
      clearSignalTimers();
      try {
        reporting = Promise.resolve(onError(error)).catch(() => undefined);
      } catch {}
    });
    child.once("close", (code, signal) => {
      childExited = true;
      clearSignalTimers();
      const signalCode = signal && os.constants.signals[signal];
      const forwardedSignalExitCode =
        !hardKillBackstopStarted && signal === firstForwardedSignal
          ? signal === "SIGINT"
            ? 130
            : signal === "SIGTERM"
              ? 143
              : undefined
          : undefined;
      const exitCode = failed
        ? 1
        : signal
          ? process.platform === "win32"
            ? (forwardedSignalExitCode ?? 1)
            : signalCode
              ? 128 + signalCode
              : 1
          : (code ?? 1);
      resolve(
        reporting.then(() => {
          bridge.detach();
          unbindParent?.();
          if (!failed && signal && process.platform !== "win32") {
            process.kill(process.pid, signal);
          }
          return exitCode;
        }),
      );
    });
  });
}
