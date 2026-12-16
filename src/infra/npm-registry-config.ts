import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PUBLIC_NPM_PACKAGE_NAME = "openclaw";

function unquoteNpmrcValue(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

function readRegistryFromNpmrc(file: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let registry: string | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0 || line.slice(0, eq).trim() !== "registry") {
      continue;
    }
    const value = unquoteNpmrcValue(line.slice(eq + 1));
    if (value) {
      registry = value;
    }
  }
  return registry;
}

/**
 * Resolve the npm registry the updater should query for openclaw release
 * metadata, mirroring npm's own override precedence (env vars, then the user
 * `.npmrc`). Returns no registryUrl when nothing is configured so the caller
 * keeps the public npmjs default.
 */
export function resolveConfiguredNpmRegistry(env: NodeJS.ProcessEnv = process.env): {
  registryUrl?: string;
  packageName: string;
} {
  const fromEnv = env.NPM_CONFIG_REGISTRY?.trim() || env.npm_config_registry?.trim();
  const userConfig = env.npm_config_userconfig?.trim() || path.join(os.homedir(), ".npmrc");
  const registryUrl = fromEnv || readRegistryFromNpmrc(userConfig);
  return registryUrl
    ? { registryUrl, packageName: PUBLIC_NPM_PACKAGE_NAME }
    : { packageName: PUBLIC_NPM_PACKAGE_NAME };
}
