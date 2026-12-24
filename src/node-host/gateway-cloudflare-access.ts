import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  normalizeRequiredSecretInput,
  normalizeSecretInputString,
  type SecretInput,
} from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { materializeSecretInput } from "../secrets/resolve-secret-input-string.js";

const CF_ACCESS_CLIENT_ID_ENV = "CF_ACCESS_CLIENT_ID";
const CF_ACCESS_CLIENT_SECRET_ENV = "CF_ACCESS_CLIENT_SECRET";

export type NodeHostCloudflareAccessConfig = {
  clientId: SecretInput;
  clientSecret: SecretInput;
};

export function normalizeNodeHostCloudflareAccessConfig(
  value: unknown,
): NodeHostCloudflareAccessConfig | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    !("clientId" in value) ||
    !("clientSecret" in value)
  ) {
    throw new Error(
      "invalid node-host gateway.cloudflareAccess: expected clientId and clientSecret",
    );
  }
  return {
    clientId: normalizeRequiredSecretInput(
      value.clientId,
      "node-host gateway.cloudflareAccess.clientId",
    ),
    clientSecret: normalizeRequiredSecretInput(
      value.clientSecret,
      "node-host gateway.cloudflareAccess.clientSecret",
    ),
  };
}

/** Persist conventional environment fallback as refs, never as copied plaintext. */
export function nodeHostCloudflareAccessConfigFromEnv(
  env: NodeJS.ProcessEnv,
): NodeHostCloudflareAccessConfig | undefined {
  const clientId = normalizeSecretInputString(env[CF_ACCESS_CLIENT_ID_ENV]);
  const clientSecret = normalizeSecretInputString(env[CF_ACCESS_CLIENT_SECRET_ENV]);
  if (!clientId && !clientSecret) {
    return undefined;
  }
  if (!clientId || !clientSecret) {
    throw new Error(
      `${CF_ACCESS_CLIENT_ID_ENV} and ${CF_ACCESS_CLIENT_SECRET_ENV} must be configured together`,
    );
  }
  return {
    clientId: { source: "env", provider: "default", id: CF_ACCESS_CLIENT_ID_ENV },
    clientSecret: { source: "env", provider: "default", id: CF_ACCESS_CLIENT_SECRET_ENV },
  };
}

export function retainNodeHostCloudflareAccessEnv(params: {
  value: NodeHostCloudflareAccessConfig;
  gateway: { host: string; port: number; contextPath?: string; tlsFingerprint?: string };
  environment: Record<string, string | undefined>;
  installed: { programArguments: string[]; environment?: Record<string, string | undefined> };
}): void {
  const args = params.installed.programArguments;
  const endpoint = ["--host", params.gateway.host, "--port", String(params.gateway.port), "--tls"];
  if (params.gateway.tlsFingerprint) {
    endpoint.push("--tls-fingerprint", params.gateway.tlsFingerprint);
  }
  if (params.gateway.contextPath) {
    endpoint.push("--context-path", params.gateway.contextPath);
  }
  const run = args.findIndex((arg, index) => arg === "node" && args[index + 1] === "run");
  if (run < 0 || !endpoint.every((arg, index) => args[run + 2 + index] === arg)) {
    return;
  }
  // Only accept the non-routing suffix emitted by resolveNodeProgramArguments.
  // A display name may itself look like a flag.
  for (let i = run + 2 + endpoint.length; i < args.length; i++) {
    const arg = args[i]!;
    if (["--node-id", "--display-name", "--commands"].includes(arg)) {
      if (++i >= args.length) {
        return;
      }
    } else if (
      ![
        "--share-installed-apps",
        "--no-share-installed-apps",
        "--all-commands",
        "--auth-from-env",
      ].includes(arg)
    ) {
      return;
    }
  }
  for (const input of [params.value.clientId, params.value.clientSecret]) {
    const ref = coerceSecretRef(input);
    if (
      ref?.source === "env" &&
      (ref.id === CF_ACCESS_CLIENT_ID_ENV || ref.id === CF_ACCESS_CLIENT_SECRET_ENV)
    ) {
      params.environment[ref.id] ??= normalizeSecretInputString(
        params.installed.environment?.[ref.id],
      );
    }
  }
}

export async function resolveNodeHostCloudflareAccess(params: {
  value?: NodeHostCloudflareAccessConfig;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<CloudflareAccessCredentials | undefined> {
  if (!params.value) {
    return undefined;
  }
  const [clientId, clientSecret] = await Promise.all(
    [params.value.clientId, params.value.clientSecret].map((value) =>
      materializeSecretInput({ config: params.config, value, env: params.env }),
    ),
  );
  if (!clientId || !clientSecret) {
    throw new Error("node-host Cloudflare Access credentials resolved empty");
  }
  registerSecretValueForRedaction(clientId);
  registerSecretValueForRedaction(clientSecret);
  return { clientId, clientSecret };
}

function nodeHostGatewayOrigin(gateway: { host?: string; port?: number; tls?: boolean }): URL {
  const host = gateway.host ?? "127.0.0.1";
  const urlHost =
    host.includes(":") && !(host.startsWith("[") && host.endsWith("]")) ? `[${host}]` : host;
  const protocol = gateway.tls ? "https:" : "http:";
  const port = gateway.port ?? (gateway.tls ? 443 : 80);
  return new URL(`${protocol}//${urlHost}:${port}`);
}

export function nodeHostGatewayMatchesUrl(
  gateway: { host?: string; port?: number; tls?: boolean },
  target: URL,
): boolean {
  const configured = nodeHostGatewayOrigin(gateway);
  return configured.protocol === target.protocol && configured.host === target.host;
}

export function nodeHostGatewaysShareOrigin(
  left: { host?: string; port?: number; tls?: boolean },
  right: { host?: string; port?: number; tls?: boolean },
): boolean {
  return nodeHostGatewayMatchesUrl(left, nodeHostGatewayOrigin(right));
}
