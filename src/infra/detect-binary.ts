import path from "node:path";
import { resolveUserPath } from "../utils.js";
import { isSafeExecutableValue } from "./exec-safety.js";
import { isExecutableFileAsync, resolveExecutableFromPathEnvAsync } from "./executable-path.js";
import { resolveEnvironmentValue } from "./process-env.js";

export async function detectBinary(name: string): Promise<boolean> {
  if (!isSafeExecutableValue(name)) {
    return false;
  }
  const resolved = name.startsWith("~") ? resolveUserPath(name) : name;
  if (
    path.isAbsolute(resolved) ||
    resolved.startsWith(".") ||
    resolved.includes("/") ||
    resolved.includes("\\")
  ) {
    return isExecutableFileAsync(resolved);
  }

  try {
    const cwd = process.cwd();
    const pathEnv = resolveEnvironmentValue(process.env, "PATH") ?? "";
    const searchPath = process.platform === "win32" ? `${cwd};${pathEnv}` : pathEnv;
    const extension = process.platform === "win32" ? path.extname(name) : "";
    const lookupEnv = extension ? { PATHEXT: extension } : process.env;
    return Boolean(
      await resolveExecutableFromPathEnvAsync(name, searchPath, lookupEnv, {
        cwd,
        useCache: false,
      }),
    );
  } catch {
    return false;
  }
}
