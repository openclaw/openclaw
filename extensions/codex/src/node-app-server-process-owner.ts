import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { killProcessTree } from "openclaw/plugin-sdk/process-runtime";
import type { CodexStdioChild } from "./app-server/stdio-worker.js";
import { closeCodexAppServerTransportAndWait } from "./app-server/transport.js";

export function createCodexNodeAppServerProcessOwner(params: {
  config?: OpenClawConfig;
  child: () => CodexStdioChild | undefined;
  unsubscribe: () => void;
  release: () => Promise<void> | void;
  activeProcesses: Set<() => Promise<void>>;
}) {
  let settled = false;
  let settling: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const settle = async (confirmedExit = false) => {
    if (settled) {
      return;
    }
    const child = params.child();
    if (!confirmedExit && child && child.exitCode === null && child.signalCode === null) {
      return;
    }
    if (settling) {
      return await settling;
    }
    settling = (async () => {
      await params.release();
      params.activeProcesses.delete(stop);
      settled = true;
    })();
    try {
      await settling;
    } catch (error) {
      settling = undefined;
      throw error;
    }
  };
  const stop = async () => {
    if (stopping) {
      return await stopping;
    }
    stopping = (async () => {
      params.unsubscribe();
      const child = params.child();
      let confirmedExit = false;
      if (child && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          killProcessTree(child.pid, {
            graceMs: resolveTimeoutMs(
              "plugin.codex.node.app-server-termination-grace",
              1_000,
              params.config,
            ),
          });
        }
        const result = await closeCodexAppServerTransportAndWait(child, {
          exitTimeoutMs: resolveTimeoutMs(
            "plugin.codex.node.app-server-exit",
            5_000,
            params.config,
          ),
        });
        if (!result.exited) {
          throw new Error("Codex node app-server process did not terminate");
        }
        confirmedExit = true;
      }
      await settle(confirmedExit);
    })();
    try {
      await stopping;
    } catch (error) {
      stopping = undefined;
      throw error;
    }
  };
  const observe = () => {
    params.activeProcesses.add(stop);
  };
  return { stop, observe };
}
