import fs from "node:fs";
import path from "node:path";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { isTruthyEnvValue } from "../infra/env.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { matchesVersionManagerPath } from "../shared/version-manager-path.js";

export const LINUX_CA_BUNDLE_PATHS = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
] as const;

export const OPENCLAW_NODE_EXTRA_CA_CERTS_READY = "OPENCLAW_NODE_EXTRA_CA_CERTS_READY";

// Earlier releases wrote this into macOS services. Apple no longer updates it, so it
// still carries roots the macOS trust store distrusts; NODE_USE_SYSTEM_CA replaces it.
const LEGACY_DARWIN_CA_BUNDLE_PATH = "/etc/ssl/cert.pem";

type EnvMap = Record<string, string | undefined>;

// Startup TLS environment defaults for child Node processes. macOS needs
// explicit system-CA env in launch-style contexts; Linux uses version-manager heuristics.
type NodeStartupTlsEnvironment = {
  NODE_EXTRA_CA_CERTS?: string;
  NODE_USE_SYSTEM_CA?: string;
};

export function anchorShellNodeExtraCaCerts<T extends EnvMap>(
  env: T,
  shellCa: string | undefined,
  cwd = process.cwd(),
): T {
  const ca = env.NODE_EXTRA_CA_CERTS;
  if (shellCa === undefined || ca !== shellCa || !ca.trim() || path.isAbsolute(ca)) {
    return env;
  }
  const leadingDot = path.sep === "\\" ? /^(?:\.[\\/]+)+/u : /^(?:\.\/+)+/u;
  const anchored = `${cwd}${path.sep}${ca.replace(leadingDot, "")}`;
  return fs.existsSync(anchored) ? { ...env, NODE_EXTRA_CA_CERTS: anchored } : env;
}

export function resolveRetainedNodeExtraCaCerts(
  current: EnvMap,
  installed: EnvMap,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const currentCa = resolveEnvironmentValue(current, "NODE_EXTRA_CA_CERTS", platform);
  const installedCa = resolveEnvironmentValue(installed, "NODE_EXTRA_CA_CERTS", platform);
  const addedByCli =
    isTruthyEnvValue(current[OPENCLAW_NODE_EXTRA_CA_CERTS_READY]) &&
    LINUX_CA_BUNDLE_PATHS.some((bundle) => bundle === currentCa);
  return addedByCli ? (installedCa ?? currentCa) : (currentCa ?? installedCa);
}

/** Resolves NODE_* TLS env values without overwriting user-provided settings. */
export function resolveNodeStartupTlsEnvironment(
  params: {
    env?: EnvMap;
    platform?: NodeJS.Platform;
    execPath?: string;
    includeDarwinDefaults?: boolean;
  } = {},
): NodeStartupTlsEnvironment {
  const env = params.env ?? (process.env as EnvMap);
  const platform = params.platform ?? process.platform;
  const includeDarwinDefaults = params.includeDarwinDefaults ?? true;

  let nodeExtraCaCerts = readNonBlankString(env.NODE_EXTRA_CA_CERTS);
  if (platform === "darwin" && nodeExtraCaCerts?.trim() === LEGACY_DARWIN_CA_BUNDLE_PATH) {
    nodeExtraCaCerts = undefined;
  }
  if (nodeExtraCaCerts === undefined) {
    if (platform === "linux") {
      const execPath = params.execPath ?? process.execPath;
      // Version-manager Node may not inherit system CAs; supply NODE_EXTRA_CA_CERTS.
      const isVersionManagerRuntime =
        Boolean(env.NVM_DIR?.trim()) || matchesVersionManagerPath(execPath, "linux-ca");
      if (isVersionManagerRuntime) {
        for (const candidate of LINUX_CA_BUNDLE_PATHS) {
          try {
            fs.accessSync(candidate, fs.constants.R_OK);
            nodeExtraCaCerts = candidate;
            break;
          } catch {
            continue;
          }
        }
      }
    }
  }
  const nodeUseSystemCa =
    env.NODE_USE_SYSTEM_CA ?? (platform === "darwin" && includeDarwinDefaults ? "1" : undefined);

  return {
    NODE_EXTRA_CA_CERTS: nodeExtraCaCerts,
    NODE_USE_SYSTEM_CA: nodeUseSystemCa,
  };
}
