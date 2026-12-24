import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { resolveDiagnosticProcessEnv } from "./process-env.js";

export function spawnPsSync(args: readonly string[], timeoutMs: number): SpawnSyncReturns<string> {
  return spawnSync("ps", args, {
    env: resolveDiagnosticProcessEnv(),
    encoding: "utf8",
    killSignal: "SIGKILL",
    timeout: timeoutMs,
  });
}
