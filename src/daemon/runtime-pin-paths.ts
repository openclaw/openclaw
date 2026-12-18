import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";

export function resolveDaemonRuntimePinStorePath(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "control", "services.sqlite");
}
