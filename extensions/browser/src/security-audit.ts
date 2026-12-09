import type { OpenClawPluginSecurityAuditContext } from "openclaw/plugin-sdk/plugin-entry";
import { hasConfiguredSecretInput } from "openclaw/plugin-sdk/secret-input";
import { formatCliCommand } from "openclaw/plugin-sdk/setup-tools";
import { isPrivateNetworkOptInEnabled, isPrivateIpAddress } from "openclaw/plugin-sdk/ssrf-policy";
import {
  hasNonEmptyString,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { redactCdpUrl, resolveBrowserConfig, resolveProfile } from "./browser/config.js";
import {
  resolveBrowserControlAuth,
  shouldAutoGenerateBrowserAuth,
} from "./browser/control-auth.js";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
]);

function isTrustedPrivateHostname(hostname: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(hostname);
  return normalized.length > 0 && BLOCKED_HOSTNAMES.has(normalized);
}

const BROWSER_CONTROL_NO_AUTH_IMPACT =
  "Any local process (or SSRF to loopback) can call browser control endpoints.";

function resolveBrowserControlNoAuthGuidance(explicitAuthMode: string | undefined): {
  detail: string;
  remediation: string;
} {
  switch (explicitAuthMode) {
    case "password":
      return {
        detail: `Browser control HTTP routes are enabled under gateway.auth.mode="password", but no gateway.auth.password is configured. ${BROWSER_CONTROL_NO_AUTH_IMPACT}`,
        remediation:
          'Set gateway.auth.password (or OPENCLAW_GATEWAY_PASSWORD) so browser control HTTP routes require authentication under gateway.auth.mode="password".',
      };
    case "token":
    case "none":
      return {
        detail: `Browser control HTTP routes are enabled under gateway.auth.mode="${explicitAuthMode}", but no gateway.auth.token is configured. ${BROWSER_CONTROL_NO_AUTH_IMPACT}`,
        remediation:
          "Set gateway.auth.token (or OPENCLAW_GATEWAY_TOKEN) so browser control HTTP routes require authentication. Restarting the gateway will auto-generate gateway.auth.token when browser control is enabled.",
      };
    case "trusted-proxy":
      return {
        detail: `Browser control HTTP routes are enabled under gateway.auth.mode="trusted-proxy", but no browser control password is configured and process-local auto-generation will not run. ${BROWSER_CONTROL_NO_AUTH_IMPACT}`,
        remediation:
          "Ensure process-local browser auth auto-generation is enabled (not suppressed by test env or an unresolved gateway.auth.password input), or configure gateway.auth.password (or OPENCLAW_GATEWAY_PASSWORD).",
      };
    default:
      return {
        detail: `Browser control HTTP routes are enabled but no gateway.auth token/password is configured. ${BROWSER_CONTROL_NO_AUTH_IMPACT}`,
        remediation:
          "Set gateway.auth.token (recommended) or gateway.auth.password so browser control HTTP routes require authentication. Restarting the gateway will auto-generate gateway.auth.token when browser control is enabled.",
      };
  }
}

export function collectBrowserSecurityAuditFindings(ctx: OpenClawPluginSecurityAuditContext) {
  const findings: Array<{
    checkId: string;
    severity: "warn" | "critical";
    title: string;
    detail: string;
    remediation?: string;
  }> = [];

  let resolved: ReturnType<typeof resolveBrowserConfig>;
  try {
    resolved = resolveBrowserConfig(ctx.config.browser, ctx.config);
  } catch (err) {
    findings.push({
      checkId: "browser.control_invalid_config",
      severity: "warn" as const,
      title: "Browser control config looks invalid",
      detail: String(err),
      remediation: `Fix browser.cdpUrl in ${ctx.configPath} and re-run "${formatCliCommand("openclaw security audit --deep")}".`,
    });
    return findings;
  }

  if (!resolved.enabled) {
    return findings;
  }

  if (resolved.extensionRelay.allowLegacyAuth) {
    findings.push({
      checkId: "browser.extension_relay_legacy_auth",
      severity: "warn" as const,
      title: "Legacy browser extension relay authentication is enabled",
      detail:
        "browser.extensionRelay.allowLegacyAuth defaults to true for one migration window, so old relay Bearer, Basic, and token-subprotocol clients can still authenticate.",
      remediation:
        "Update paired Chrome extensions and external CDP clients to Browser Relay Authentication v2, then set browser.extensionRelay.allowLegacyAuth=false.",
    });
  }

  const browserAuth = resolveBrowserControlAuth(ctx.config, ctx.env);
  const explicitAuthMode = ctx.config.gateway?.auth?.mode;
  const tokenCanWin = explicitAuthMode !== "password" && explicitAuthMode !== "trusted-proxy";
  const tokenConfigured =
    Boolean(browserAuth.token) ||
    (tokenCanWin &&
      (hasNonEmptyString(ctx.env.OPENCLAW_GATEWAY_TOKEN) ||
        hasConfiguredSecretInput(ctx.config.gateway?.auth?.token, ctx.config.secrets?.defaults)));
  const passwordCanWin =
    explicitAuthMode === "password" ||
    explicitAuthMode === "trusted-proxy" ||
    (explicitAuthMode !== "token" && explicitAuthMode !== "none" && !tokenConfigured);
  const passwordConfigured =
    Boolean(browserAuth.password) ||
    (passwordCanWin &&
      (hasNonEmptyString(ctx.env.OPENCLAW_GATEWAY_PASSWORD) ||
        hasConfiguredSecretInput(
          ctx.config.gateway?.auth?.password,
          ctx.config.secrets?.defaults,
        )));
  const rawPassword = ctx.config.gateway?.auth?.password;
  const trustedProxyAutoAuth =
    explicitAuthMode === "trusted-proxy" &&
    shouldAutoGenerateBrowserAuth(ctx.env) &&
    (rawPassword == null || typeof rawPassword === "string");
  if (!tokenConfigured && !passwordConfigured && !trustedProxyAutoAuth) {
    const { detail, remediation } = resolveBrowserControlNoAuthGuidance(explicitAuthMode);
    findings.push({
      checkId: "browser.control_no_auth",
      severity: "critical" as const,
      title: "Browser control has no auth",
      detail,
      remediation,
    });
  }

  for (const name of Object.keys(resolved.profiles)) {
    const profile = resolveProfile(resolved, name);
    if (!profile || profile.cdpIsLoopback) {
      continue;
    }
    const url = URL.parse(profile.cdpUrl);
    if (!url) {
      continue;
    }
    const redactedCdpUrl = redactCdpUrl(profile.cdpUrl) ?? profile.cdpUrl;
    if (url.protocol === "http:") {
      findings.push({
        checkId: "browser.remote_cdp_http",
        severity: "warn" as const,
        title: "Remote CDP uses HTTP",
        detail: `browser profile "${name}" uses http CDP (${redactedCdpUrl}); this is OK only if it's tailnet-only or behind an encrypted tunnel.`,
        remediation: "Prefer HTTPS/TLS or a tailnet-only endpoint for remote CDP.",
      });
    }
    if (
      isPrivateNetworkOptInEnabled(resolved.ssrfPolicy) &&
      (isTrustedPrivateHostname(url.hostname) || isPrivateIpAddress(url.hostname))
    ) {
      findings.push({
        checkId: "browser.remote_cdp_private_host",
        severity: "warn" as const,
        title: "Remote CDP targets a private/internal host",
        detail:
          `browser profile "${name}" points at a private/internal CDP host (${redactedCdpUrl}). ` +
          "This is expected for LAN/tailnet/WSL-style setups, but treat it as a trusted-network endpoint.",
        remediation:
          "Prefer a tailnet or tunnel for remote CDP. If you want strict blocking, set browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=false and allow only explicit hosts.",
      });
    }
  }

  return findings;
}
