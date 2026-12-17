import childProcess from "node:child_process";
import { createRespawnSignalEscalation } from "../../respawn-signal-escalation.mjs";
import { isUpdateCommandArgv } from "../infra/cli-root-options.js";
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

  const signalExitGraceMs =
    resolveLauncherStopTimeoutMs({
      platform: process.platform,
      foreground: false,
      update: isUpdateCommandArgv(process.argv),
    }) - RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS;
  let childExited = false;
  const signalChild = (signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (detachForProcessTree && typeof child.pid === "number" && child.pid > 0) {
        signalProcessTree(child.pid, signal, { detached: true });
      } else {
        child.kill(signal === "SIGKILL" && process.platform === "win32" ? "SIGTERM" : signal);
      }
    } catch {}
  };
  const escalation = createRespawnSignalEscalation(
    signalExitGraceMs,
    RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS,
    signalChild,
  );
  const bridge = attachChildProcessBridge(child, (signal) => {
    if (!childExited) {
      escalation.schedule(signal);
    }
  });

  child.once("exit", () => {
    childExited = true;
    if (escalation.wasSignaled() && detachForProcessTree) {
      signalChild("SIGKILL");
    }
    escalation.clear();
  });

  return new Promise<number>((resolve) => {
    let failed = false;
    let reporting = Promise.resolve();
    child.on("error", (error) => {
      if (child.pid !== undefined || failed) {
        return;
      }
      failed = true;
      escalation.clear();
      try {
        reporting = Promise.resolve(onError(error)).catch(() => undefined);
      } catch {}
    });
    child.once("close", (code, signal) => {
      childExited = true;
      escalation.clear();
      const { exitCode, reSignal } = escalation.resolveCloseOutcome(code, signal, failed);
      resolve(
        reporting.then(() => {
          bridge.detach();
          // Supervisors distinguish Unix signal termination from explicit numeric failures.
          if (reSignal && signal) {
            process.kill(process.pid, signal);
          }
          return exitCode;
        }),
      );
    });
  });
}
