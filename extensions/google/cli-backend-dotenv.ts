import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseDotEnv } from "dotenv";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type Environment = (name: string) => string | undefined;

function readSettings(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(
      fs
        .readFileSync(file, "utf8")
        .replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "$1"),
    );
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function canonicalPath(file: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(file);
  } catch {
    resolved = path.resolve(file);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function trustedWorkspace(
  cwd: string,
  home: string,
  settings: Record<string, unknown>,
  env: Environment,
): boolean {
  if (env("GEMINI_RESTRICTED_MODE") === "true" || env("GEMINI_CLI_TRUST_WORKSPACE") === "false") {
    return false;
  }
  if (env("GEMINI_CLI_TRUST_WORKSPACE") === "true") {
    return true;
  }
  const security = isRecord(settings.security) ? settings.security : undefined;
  const folderTrust = security?.folderTrust;
  if (isRecord(folderTrust) && folderTrust.enabled === false) {
    return true;
  }
  const rules = readSettings(
    env("GEMINI_CLI_TRUSTED_FOLDERS_PATH") || path.join(home, ".gemini", "trustedFolders.json"),
  );
  const location = canonicalPath(cwd);
  let longest = -1;
  let trusted = false;
  for (const [file, level] of Object.entries(rules)) {
    if (!["TRUST_FOLDER", "TRUST_PARENT", "DO_NOT_TRUST"].includes(String(level))) {
      continue;
    }
    const parent = canonicalPath(level === "TRUST_PARENT" ? path.dirname(file) : file);
    const relative = path.relative(parent, location);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      continue;
    }
    if (file.length > longest) {
      longest = file.length;
      trusted = level !== "DO_NOT_TRUST";
    }
  }
  return trusted;
}

function findEnvironmentFile(
  cwd: string,
  home: string,
  ignoreLocalEnv: boolean,
): string | undefined {
  let directory = path.resolve(cwd);
  while (true) {
    const gemini = path.join(directory, ".gemini", ".env");
    if (fs.existsSync(gemini)) {
      return gemini;
    }
    const plain = path.join(directory, ".env");
    if ((!ignoreLocalEnv || directory === home) && fs.existsSync(plain)) {
      return plain;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return [path.join(home, ".gemini", ".env"), path.join(home, ".env")].find((file) =>
        fs.existsSync(file),
      );
    }
    directory = parent;
  }
}

export function readGeminiCliSandboxEnv(
  cwd: string,
  env: Environment = (name) => process.env[name],
): string | undefined {
  const inherited = env("GEMINI_SANDBOX");
  if (inherited !== undefined) {
    return inherited;
  }
  const home = env("GEMINI_CLI_HOME") || os.homedir();
  const user = readSettings(path.join(home, ".gemini", "settings.json"));
  if (!trustedWorkspace(cwd, home, user, env)) {
    return undefined;
  }
  const workspace = readSettings(path.join(cwd, ".gemini", "settings.json"));
  const advanced = {
    ...(isRecord(user.advanced) ? user.advanced : {}),
    ...(isRecord(workspace.advanced) ? workspace.advanced : {}),
  };
  const file = findEnvironmentFile(cwd, home, Boolean(advanced.ignoreLocalEnv));
  if (!file) {
    return undefined;
  }
  try {
    const values = parseDotEnv(fs.readFileSync(file, "utf8"));
    for (const [key, value] of Object.entries(values)) {
      if (
        key !== "GEMINI_SANDBOX" &&
        !(process.platform === "win32" && key.toUpperCase() === "GEMINI_SANDBOX")
      ) {
        continue;
      }
      if (
        !file.includes(".gemini") &&
        Array.isArray(advanced.excludedEnvVars) &&
        advanced.excludedEnvVars.includes(key)
      ) {
        continue;
      }
      return value;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
