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

/** Materialize just one selected server's client registration, never its siblings. */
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
        ? `Set the missing environment variable ${ref.id} to the app secret, then try signing in again.`
        : `${unresolvedRefReason ?? `${path} is empty.`} Check the saved app secret, then try again.`,
    );
  }
  registerSecretValueForRedaction(clientSecret);
  return { ...server, oauth: { ...oauth, clientSecret } };
}

/** Global startup materializes enabled definitions, but not a session's opt-in server. */
export async function resolveSessionMcpOAuthTransport(
  cfg: OpenClawConfig | undefined,
  name: string,
  selected: ResolvedHttpMcpTransportConfig,
): Promise<ResolvedHttpMcpTransportConfig> {
  const declared = cfg?.mcp?.servers?.[name];
  if (!cfg || declared?.enabled !== false || !selected.oauth?.clientSecret) {
    return selected;
  }
  // Native CLI file overlays cannot borrow a secret for a different endpoint or registration.
  return isDeepStrictEqual(
    selected,
    resolveMcpTransportConfig(name, declared, { logWarnings: false }),
  )
    ? await resolveMcpOAuthClientSecret(cfg, name, selected)
    : selected;
}
