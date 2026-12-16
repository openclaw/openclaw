import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PUBLIC_NPM_PACKAGE_NAME = "openclaw";

function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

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

function npmrcDeclaresRegistry(file: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    // Scoped keys such as `@scope:registry` only apply to that scope, not to `openclaw`.
    if (line.slice(0, eq).trim().toLowerCase() !== "registry") {
      continue;
    }
    if (unquoteNpmrcValue(line.slice(eq + 1))) {
      return true;
    }
  }
  return false;
}

function resolveGlobalNpmrcPath(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = readEnvValue(env, "npm_config_globalconfig");
  if (explicit) {
    return explicit;
  }
  const prefix = readEnvValue(env, "npm_config_prefix");
  return prefix ? path.join(prefix, "etc", "npmrc") : undefined;
}

/**
 * npm resolves the effective registry (user/global npmrc files,
 * `NPM_CONFIG_USERCONFIG`, `${VAR}` interpolation and registry auth) on its
 * own. When any of those npm configuration sources declare a registry, the
 * updater must not re-implement that resolution: it returns `command: "npm"`
 * so callers run metadata lookups through the npm command (`npm view`) and see
 * the same registry and credentials as `npm install`. Without a declared
 * registry the plain public npmjs metadata lookup stays in use.
 */
export function resolveConfiguredNpmRegistry(env: NodeJS.ProcessEnv = process.env): {
  command?: "npm";
  packageName: string;
} {
  if (readEnvValue(env, "npm_config_registry")) {
    return { command: "npm", packageName: PUBLIC_NPM_PACKAGE_NAME };
  }
  const userConfig =
    readEnvValue(env, "npm_config_userconfig") ?? path.join(os.homedir(), ".npmrc");
  if (npmrcDeclaresRegistry(userConfig)) {
    return { command: "npm", packageName: PUBLIC_NPM_PACKAGE_NAME };
  }
  const globalConfig = resolveGlobalNpmrcPath(env);
  if (globalConfig && npmrcDeclaresRegistry(globalConfig)) {
    return { command: "npm", packageName: PUBLIC_NPM_PACKAGE_NAME };
  }
  return { packageName: PUBLIC_NPM_PACKAGE_NAME };
}
