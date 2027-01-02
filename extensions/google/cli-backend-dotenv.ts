import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseDotEnv } from "dotenv";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type Environment = (name: string) => string | undefined;

export function readGeminiCliSettingsText(file: string): string {
  return fs
    .readFileSync(file, "utf8")
    .replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "$1");
}

export function canonicalPath(file: string, cwd: string): string {
  const absolute = path.resolve(cwd, file);
  let resolved: string;
  try {
    resolved = fs.realpathSync(absolute);
  } catch {
    resolved = absolute;
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function mayTrustSingleUseWorkspace(cwd: string, home: string, env: Environment): boolean {
  if (env("GEMINI_RESTRICTED_MODE") === "true" || env("GEMINI_CLI_TRUST_WORKSPACE") === "false") {
    return false;
  }
  if (env("GEMINI_CLI_TRUST_WORKSPACE") === "true") {
    return true;
  }
  try {
    const file = path.resolve(
      cwd,
      env("GEMINI_CLI_TRUSTED_FOLDERS_PATH") || path.join(home, ".gemini", "trustedFolders.json"),
    );
    const rules: unknown = JSON.parse(readGeminiCliSettingsText(file));
    if (!isRecord(rules)) {
      return false;
    }
    const location = canonicalPath(cwd, cwd);
    return Object.entries(rules).some(([folder, level]) => {
      if (level !== "TRUST_FOLDER" && level !== "TRUST_PARENT") {
        return false;
      }
      const parent = canonicalPath(level === "TRUST_PARENT" ? path.dirname(folder) : folder, cwd);
      const relative = path.relative(parent, location);
      return (
        relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
      );
    });
  } catch {
    return false;
  }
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

export function mayLoadGeminiCliSandboxEnv(
  workspace: string,
  env: Environment = (name) => process.env[name],
): boolean {
  if (env("GEMINI_SANDBOX") !== undefined || env("SANDBOX")) {
    return false;
  }
  const cwd = canonicalPath(workspace, workspace);
  const home = path.resolve(cwd, env("GEMINI_CLI_HOME") || os.homedir());
  if (!mayTrustSingleUseWorkspace(cwd, home, env)) {
    return false;
  }
  const candidates = new Set([
    findEnvironmentFile(cwd, home, false),
    findEnvironmentFile(cwd, home, true),
  ]);
  return [...candidates].some((file) => {
    if (!file) {
      return false;
    }
    try {
      const values = parseDotEnv(fs.readFileSync(file, "utf8"));
      for (const [key, value] of Object.entries(values)) {
        if (
          key === "GEMINI_SANDBOX" ||
          (process.platform === "win32" && key.toUpperCase() === "GEMINI_SANDBOX")
        ) {
          const sandbox = value.trim().toLowerCase();
          return sandbox !== "" && sandbox !== "false" && sandbox !== "0";
        }
      }
    } catch {
      return false;
    }
    return false;
  });
}
