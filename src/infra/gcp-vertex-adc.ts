import { homedir, platform } from "node:os";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readSecretFileSync, tryReadSecretFileSync } from "./secret-file.js";

export const GCP_VERTEX_CREDENTIALS_MARKER = "gcp-vertex-credentials";
export const GCP_VERTEX_ADC_FILE_MAX_BYTES = 1024 * 1024;

function resolveGcpVertexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeOptionalString(env.HOME) || normalizeOptionalString(env.USERPROFILE) || homedir();
}

export function resolveGcpVertexAdcPath(
  env: NodeJS.ProcessEnv,
  options: { existsSync: (filePath: string) => boolean },
): string | undefined;
export function resolveGcpVertexAdcPath(env?: NodeJS.ProcessEnv): string;
export function resolveGcpVertexAdcPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: { existsSync?: (filePath: string) => boolean },
): string | undefined {
  const existsSync = options?.existsSync;
  const explicit = normalizeOptionalString(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (explicit) {
    return !existsSync || existsSync(explicit) ? explicit : undefined;
  }
  const cloudSdkDir = normalizeOptionalString(env.CLOUDSDK_CONFIG);
  if (cloudSdkDir) {
    const cloudSdkFallback = path.join(cloudSdkDir, "application_default_credentials.json");
    return !existsSync || existsSync(cloudSdkFallback) ? cloudSdkFallback : undefined;
  }
  const homeDir = resolveGcpVertexHomeDir(env);
  if (existsSync) {
    const homeFallback = path.join(
      homeDir,
      ".config",
      "gcloud",
      "application_default_credentials.json",
    );
    if (existsSync(homeFallback)) {
      return homeFallback;
    }
    const appDataDir = normalizeOptionalString(env.APPDATA);
    if (!appDataDir) {
      return undefined;
    }
    const appDataFallback = path.join(appDataDir, "gcloud", "application_default_credentials.json");
    return existsSync(appDataFallback) ? appDataFallback : undefined;
  }
  return platform() === "win32"
    ? path.join(
        normalizeOptionalString(env.APPDATA) ?? path.join(homeDir, "AppData", "Roaming"),
        "gcloud",
        "application_default_credentials.json",
      )
    : path.join(homeDir, ".config", "gcloud", "application_default_credentials.json");
}

export function readGcpVertexAdcCredentialsFile(
  filePath: string,
  options: {
    label: string;
    optional: true;
    readSecretFile?: typeof tryReadSecretFileSync;
  },
): Record<string, unknown> | undefined;
export function readGcpVertexAdcCredentialsFile(
  filePath: string,
  options: {
    label: string;
    optional?: false;
    readSecretFile?: typeof readSecretFileSync;
  },
): Record<string, unknown>;
export function readGcpVertexAdcCredentialsFile(
  filePath: string,
  options: {
    label: string;
    optional?: boolean;
    readSecretFile?: typeof readSecretFileSync | typeof tryReadSecretFileSync;
  },
): Record<string, unknown> | undefined {
  const secretOptions = {
    maxBytes: GCP_VERTEX_ADC_FILE_MAX_BYTES,
    rejectHardlinks: false,
  } as const;
  const text = options.optional
    ? (options.readSecretFile ?? tryReadSecretFileSync)(filePath, options.label, secretOptions)
    : (options.readSecretFile ?? readSecretFileSync)(filePath, options.label, secretOptions);
  if (!text) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${options.label} must be a JSON object: ${filePath}`);
  }
  return Object.fromEntries(Object.entries(parsed));
}
