import { isRedactedSecretValue } from "../config/redact-sentinel.js";
import type { ResolvedGatewayAuth } from "./auth-resolve.js";

// Published Gateway auth examples, including markers from older docs.
const GATEWAY_SECRET_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "change-me-to-a-long-random-token",
  "change-me-now",
  "change-me-to-a-strong-password",
  "gateway-token",
  "replace-me",
  "replace-with-a-long-random-token",
  "replace-with-long-random-token",
  "your-long-random-token",
  "your-password",
  "your-token",
]);

export function isPublishedGatewaySecretPlaceholder(value: unknown): boolean {
  return typeof value === "string" && GATEWAY_SECRET_PLACEHOLDERS.has(value.trim());
}

/** Known non-secret values left by blank input or JavaScript string coercion. */
export function isInvalidGatewaySecret(value: unknown): boolean {
  return typeof value === "string" && ["", "undefined", "null"].includes(value.trim());
}

/** Optional proxy passwords remain diagnosable without owning proxy startup. */
export function getTrustedProxyPasswordRedactionWarning(
  auth: Pick<ResolvedGatewayAuth, "mode" | "password">,
): string | undefined {
  if (auth.mode !== "trusted-proxy" || !isRedactedSecretValue(auth.password)) {
    return undefined;
  }
  return "Gateway optional password is a known redaction sentinel. Trusted-proxy authentication remains available, but local password fallback is unavailable. Replace or remove gateway.auth.password / OPENCLAW_GATEWAY_PASSWORD and restart the Gateway.";
}

export function assertGatewayAuthNotKnownWeak(
  auth: ResolvedGatewayAuth,
  rawToken?: unknown,
  rawPassword?: unknown,
): void {
  if (auth.mode !== "token" && auth.mode !== "password") {
    return;
  }
  const credentialKind = auth.mode;
  const credential = auth[credentialKind] ?? (credentialKind === "token" ? rawToken : rawPassword);
  if (isRedactedSecretValue(credential)) {
    throw new Error(
      `Gateway auth ${credentialKind} is a known redaction sentinel, not a credential. ` +
        (credentialKind === "password"
          ? "Replace gateway.auth.password, OPENCLAW_GATEWAY_PASSWORD, or its external secret source with a real password, then restart the Gateway."
          : "Run `openclaw doctor --fix` to repair the Gateway token or replace the external secret, then restart and re-pair devices."),
    );
  }
  if (isInvalidGatewaySecret(credential) || isPublishedGatewaySecretPlaceholder(credential)) {
    throw new Error(
      `Invalid config: gateway auth ${credentialKind} is blank, a published example placeholder, or the literal string undefined/null. ` +
        "Generate a real secret (for example, `openssl rand -hex 32`) and " +
        (credentialKind === "token"
          ? "update gateway.auth.token or its external source. " +
            "For blank or undefined/null inline tokens, `openclaw doctor --fix --generate-gateway-token` can generate one."
          : "set OPENCLAW_GATEWAY_PASSWORD " +
            "or gateway.auth.password (or its external source) before starting the gateway."),
    );
  }
}
