import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isRecord,
  normalizeBoundedOptionalString as readBoundedString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

function piHome(env: NodeJS.ProcessEnv): string {
  const configured = process.platform === "win32" ? env.USERPROFILE?.trim() : env.HOME?.trim();
  return configured || os.homedir();
}

function isPiSessionCatalogPathAbsolute(value: string): boolean {
  if (process.platform !== "win32") {
    return path.posix.isAbsolute(value);
  }
  const root = path.win32.parse(value).root;
  return path.win32.isAbsolute(value) && root !== "\\" && root !== "/";
}

function resolveConfiguredPath(
  value: string,
  env: NodeJS.ProcessEnv,
  relativeBase?: string,
): string {
  const home = piHome(env);
  let resolved = value;
  if (value === "~") {
    resolved = home;
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    resolved = path.join(home, value.slice(2));
  }
  if (!isPiSessionCatalogPathAbsolute(resolved)) {
    if (relativeBase) {
      return path.resolve(relativeBase, resolved);
    }
    throw new Error("Pi session catalog requires absolute or home-relative storage paths");
  }
  return path.resolve(resolved);
}

function settingsSessionDir(file: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isRecord(value) ? readBoundedString(value.sessionDir, 4_096) : undefined;
  } catch {
    return undefined;
  }
}

export function piSessionStore(
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): { root: string; flat: boolean; usesProcessHomeFallback: boolean } {
  const customSessionDir = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (customSessionDir) {
    return {
      root: resolveConfiguredPath(customSessionDir, env),
      flat: true,
      usesProcessHomeFallback: false,
    };
  }
  const home = piHome(env);
  const customAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = customAgentDir
    ? resolveConfiguredPath(customAgentDir, env)
    : path.join(home, ".pi", "agent");
  const projectSessionDir = settingsSessionDir(path.join(cwd, ".pi", "settings.json"));
  if (projectSessionDir) {
    return {
      root: resolveConfiguredPath(projectSessionDir, env, path.join(cwd, ".pi")),
      flat: true,
      usesProcessHomeFallback: false,
    };
  }
  const globalSessionDir = settingsSessionDir(path.join(agentDir, "settings.json"));
  if (globalSessionDir) {
    return {
      root: resolveConfiguredPath(globalSessionDir, env, agentDir),
      flat: true,
      usesProcessHomeFallback: false,
    };
  }
  return {
    root: path.join(agentDir, "sessions"),
    flat: false,
    usesProcessHomeFallback: !customAgentDir,
  };
}

export function piAcpSessionStoreRoot(env: NodeJS.ProcessEnv): string | undefined {
  const configuredAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (configuredAgentDir && !isPiSessionCatalogPathAbsolute(configuredAgentDir)) {
    return undefined;
  }
  const agentDir = configuredAgentDir
    ? path.resolve(configuredAgentDir)
    : path.join(piHome(env), ".pi", "agent");
  return path.join(agentDir, "sessions");
}

export function piSessionStoreAvailable(
  env: NodeJS.ProcessEnv,
  store?: ReturnType<typeof piSessionStore>,
): boolean {
  try {
    return statSync((store ?? piSessionStore(env)).root).isDirectory();
  } catch {
    return false;
  }
}
