import childProcess from "node:child_process";
import {
  createRespawnEscalation as createEscalation,
  resolveRespawnChildExitCode as resolveExitCode,
} from "../../node-runtime-recovery.mjs";
import { isUpdateCommandArgv } from "../infra/cli-root-options.js";
import { resolveLauncherStopTimeoutMs } from "../infra/gateway-shutdown-budget.js";
import { attachChildProcessBridge } from "./child-process-bridge.js";
import { signalProcessTree } from "./kill-tree.js";

declare module "../../node-runtime-recovery.mjs" {
  export function createRespawnEscalation(params: {
    stopTimeoutMs: number;
    signalChild: (signal: "SIGTERM" | "SIGKILL") => void;
  }): {
    schedule: (signal: NodeJS.Signals) => void;
    clear: () => void;
    state: {
      readonly firstForwardedSignal: NodeJS.Signals | null;
      readonly hardKillBackstopStarted: boolean;
    };
  };
  export function resolveRespawnChildExitCode(params: {
    code: number | null;
    signal: NodeJS.Signals | null;
    failed: boolean;
    firstForwardedSignal: NodeJS.Signals | null | undefined;
    hardKillBackstopStarted: boolean;
  }): number;
}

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

  const stopTimeoutMs = resolveLauncherStopTimeoutMs({
    platform: process.platform,
    foreground: false,
    update: isUpdateCommandArgv(process.argv),
  });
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
  const escalation = createEscalation({ stopTimeoutMs, signalChild });
  const bridge = attachChildProcessBridge(child, (signal) => {
    if (!childExited) {
      escalation.schedule(signal);
    }
  });

  child.once("exit", () => {
    childExited = true;
    if (escalation.state.firstForwardedSignal && detachForProcessTree) {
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
      const exitCode = resolveExitCode({
        code,
        signal,
        failed,
        ...escalation.state,
      });
      resolve(
        reporting.then(() => {
          bridge.detach();
          if (!failed && signal && process.platform !== "win32") {
            process.kill(process.pid, signal);
          }
          return exitCode;
        }),
      );
    });
  });
}
