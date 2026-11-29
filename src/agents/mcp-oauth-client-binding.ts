import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type McpOAuthConfig = {
  scope?: unknown;
  redirectUrl?: unknown;
  clientId?: unknown;
  issuer?: unknown;
  allowUnadvertisedPkce?: boolean;
  clientMetadataUrl?: unknown;
};

/** Bind a grant and pending consent to the exact operator-configured public registration. */
export function resolveMcpOAuthPublicClient(config: McpOAuthConfig | undefined) {
  const clientId = normalizeOptionalString(config?.clientId);
  const issuer = normalizeOptionalString(config?.issuer);
  if (!clientId && !issuer) {
    return undefined;
  }
  const redirectUrl = normalizeOptionalString(config?.redirectUrl);
  if (!clientId || !issuer || !redirectUrl) {
    throw new Error(
      "MCP OAuth public clients require clientId, issuer, and the registered redirectUrl.",
    );
  }
  return {
    clientId,
    issuer,
    redirectUrl,
    allowUnadvertisedPkce: config?.allowUnadvertisedPkce === true,
    binding: JSON.stringify([clientId, issuer, redirectUrl]),
  };
}
