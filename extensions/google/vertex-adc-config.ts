import { existsSync } from "node:fs";
import type { GoogleAuthOptions } from "google-auth-library";
import {
  GCP_VERTEX_CREDENTIALS_MARKER,
  readGcpVertexAdcCredentialsFile,
  readSecretFileSync,
  resolveGcpVertexAdcPath,
} from "openclaw/plugin-sdk/secret-file-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function isGoogleVertexCredentialsMarker(
  apiKey: string | undefined,
): apiKey is undefined | typeof GCP_VERTEX_CREDENTIALS_MARKER {
  return apiKey === undefined || apiKey === GCP_VERTEX_CREDENTIALS_MARKER;
}

function hasGoogleVertexProjectEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    normalizeOptionalString(env.GOOGLE_CLOUD_PROJECT) ||
    normalizeOptionalString(env.GCLOUD_PROJECT),
  );
}

function hasGoogleVertexLocationEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(normalizeOptionalString(env.GOOGLE_CLOUD_LOCATION));
}

export function resolveGoogleApplicationCredentialsPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return resolveGcpVertexAdcPath(env, { existsSync });
}

export type GoogleAdcConfig = NonNullable<GoogleAuthOptions["credentials"]>;

export function readGoogleAdcCredentials(adcPath: string): GoogleAdcConfig {
  const credentials = readGcpVertexAdcCredentialsFile(adcPath, {
    label: "Google Vertex ADC credentials",
    readSecretFile: readSecretFileSync,
  });
  // SAFETY: Discovery needs an object; the token/auth owner interprets its ADC fields.
  return credentials as GoogleAdcConfig;
}

function readGoogleAdcCredentialsTypeSync(credentialsPath: string): string | undefined {
  try {
    const type = readGoogleAdcCredentials(credentialsPath).type;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}

function hasGoogleVertexAdcSync(env: NodeJS.ProcessEnv = process.env): boolean {
  const credentialsPath = resolveGoogleApplicationCredentialsPath(env);
  if (credentialsPath) {
    const type = readGoogleAdcCredentialsTypeSync(credentialsPath);
    if (type === "authorized_user" || type === "external_account" || type === "service_account") {
      return true;
    }
  }
  return false;
}

export function resolveGoogleVertexConfigApiKey(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return hasGoogleVertexProjectEnv(env) &&
    hasGoogleVertexLocationEnv(env) &&
    hasGoogleVertexAdcSync(env)
    ? GCP_VERTEX_CREDENTIALS_MARKER
    : undefined;
}
