import fs from "node:fs";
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

const LEGACY_DARWIN_CA_BUNDLE_PATH = "/etc/ssl/cert.pem";

type EnvMap = Record<string, string | undefined>;

type NodeStartupTlsEnvironment = {
  NODE_EXTRA_CA_CERTS?: string;
  NODE_USE_SYSTEM_CA?: string;
};

export function resolveRetainedNodeCaEnvironment(
  current: EnvMap,
  installed: EnvMap,
  platform: NodeJS.Platform = process.platform,
): NodeStartupTlsEnvironment {
  const read = (env: EnvMap, key: keyof NodeStartupTlsEnvironment) =>
    resolveEnvironmentValue(env, key, platform);
  const currentCa = read(current, "NODE_EXTRA_CA_CERTS");
  const installedCa = read(installed, "NODE_EXTRA_CA_CERTS");
  const addedByCli =
    isTruthyEnvValue(current[OPENCLAW_NODE_EXTRA_CA_CERTS_READY]) &&
    LINUX_CA_BUNDLE_PATHS.some((bundle) => bundle === currentCa);
  return {
    NODE_EXTRA_CA_CERTS: addedByCli ? (installedCa ?? currentCa) : (currentCa ?? installedCa),
    NODE_USE_SYSTEM_CA:
      read(current, "NODE_USE_SYSTEM_CA") ?? read(installed, "NODE_USE_SYSTEM_CA"),
  };
}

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
