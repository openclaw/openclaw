import { isDeepStrictEqual } from "node:util";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCanonicalConfiguredSecretInputString } from "../gateway/resolve-configured-secret-input-string.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { isSecretRef } from "../secrets/ref-contract.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { McpOAuthClientConfigError } from "./mcp-oauth-provider.js";
import {
  resolveMcpTransportConfig,
  type ResolvedHttpMcpTransportConfig,
} from "./mcp-transport-config.js";

export type McpOAuthClientSecretResolver = <Server extends Record<string, unknown>>(
  name: string,
  server: Server,
) => Promise<Server>;

export async function resolveMcpOAuthClientSecret<Server extends Record<string, unknown>>(
  config: OpenClawConfig,
  name: string,
  server: Server,
): Promise<Server> {
  const oauth = asRecord(server.oauth);
  if (oauth?.clientSecret === undefined) {
    return server;
  }
  const path = `${appendConfigPathSegment("mcp.servers", name)}.oauth.clientSecret`;
  const { value: clientSecret, unresolvedRefReason } =
    await resolveCanonicalConfiguredSecretInputString({
      config,
      env: process.env,
      path,
      value: oauth.clientSecret,
      unresolvedReasonStyle: "detailed",
    });
  if (!clientSecret) {
    const ref = oauth.clientSecret;
    throw new McpOAuthClientConfigError(
      isSecretRef(ref) && ref.source === "env" && !process.env[ref.id]?.trim()
        ? `Set the missing environment variable ${ref.id} to the app secret, then try signing in again. A running Gateway reads it after a restart.`
        : `${unresolvedRefReason ?? `${path} is empty.`} Check the saved app secret, then try again.`,
      "secret-unavailable",
    );
  }
  registerSecretValueForRedaction(clientSecret);
  return { ...server, oauth: { ...oauth, clientSecret } };
}

export async function resolveSessionMcpOAuthTransport(
  cfg: OpenClawConfig | undefined,
  name: string,
  selected: ResolvedHttpMcpTransportConfig,
): Promise<ResolvedHttpMcpTransportConfig> {
  const declared = cfg?.mcp?.servers?.[name];
  if (!cfg || declared?.enabled !== false || !selected.oauth?.clientSecret) {
    return selected;
  }
  return isDeepStrictEqual(
    selected,
    resolveMcpTransportConfig(name, declared, { logWarnings: false }),
  )
    ? await resolveMcpOAuthClientSecret(cfg, name, selected)
    : selected;
}
