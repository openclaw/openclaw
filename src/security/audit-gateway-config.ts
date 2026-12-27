import { isIP } from "node:net";
import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { normalizeToolPolicyName } from "../agents/tool-policy-shared.js";
import { resolveControlUiAllowedOrigins } from "../config/gateway-control-ui-origins.js";
import { hasUnresolvedConfigPath, resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAuthRateLimitPolicy } from "../gateway/auth-rate-limit.js";
import { resolveGatewayAuthForConfig } from "../gateway/auth-resolve.js";
import { resolveGatewayAuthTokenSourceConflict } from "../gateway/auth-token-source-conflict.js";
import { createGatewayCredentialPlan } from "../gateway/credential-planner.js";
import { isInvalidGatewaySecret } from "../gateway/known-weak-gateway-secrets.js";
import { resolveDefaultGatewayHttpDeny } from "../gateway/tool-resolution-authority.js";
import { classifyAuditGatewayBind, type AuditGatewayBind } from "./audit-gateway-bind.js";
import type { SecurityAuditFinding } from "./audit.types.js";
import { collectCoreInsecureOrDangerousFlags } from "./core-dangerous-config-flags.js";
import { DEFAULT_GATEWAY_HTTP_TOOL_DENY } from "./dangerous-tools.js";

type CollectDangerousConfigFlags = (cfg: OpenClawConfig) => string[];

type CollectGatewayConfigFindingsOptions = {
  collectDangerousConfigFlags?: CollectDangerousConfigFlags;
  gatewayAuthOverride?: Pick<GatewayAuthConfig, "mode" | "token" | "password">;
  gatewayBind?: AuditGatewayBind;
};

export function collectGatewayConfigFindings(
  cfg: OpenClawConfig,
  sourceConfig: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  options: CollectGatewayConfigFindingsOptions = {},
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];

  const {
    isLoopback: isLoopbackBind,
    remotelyExposed,
    configuredRemoteExposure,
    inference,
  } = options.gatewayBind ?? classifyAuditGatewayBind(cfg.gateway);
  const bindContext = inference ? ` ${inference}` : "";
  const tailscaleMode = cfg.gateway?.tailscale?.mode ?? "off";
  const auth = resolveGatewayAuthForConfig({
    config: cfg,
    authOverride: options.gatewayAuthOverride,
    tailscaleMode,
    env,
  });
  const controlUiEnabled = cfg.gateway?.controlUi?.enabled !== false;
  const controlUiAllowedOrigins = normalizeStringEntries(resolveControlUiAllowedOrigins(cfg));
  const dangerouslyAllowHostHeaderOriginFallback =
    cfg.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true;
  const trustedProxies = Array.isArray(cfg.gateway?.trustedProxies)
    ? cfg.gateway.trustedProxies
    : [];
  const hasToken =
    typeof auth.token === "string" &&
    auth.token.trim().length > 0 &&
    !hasUnresolvedConfigPath(sourceConfig, "gateway.auth.token");
  const hasPassword =
    typeof auth.password === "string" &&
    auth.password.trim().length > 0 &&
    !hasUnresolvedConfigPath(sourceConfig, "gateway.auth.password");
  const plan = createGatewayCredentialPlan({ config: sourceConfig, env });
  const explicitAuthMode = options.gatewayAuthOverride?.mode ?? sourceConfig.gateway?.auth?.mode;
  const tokenConfigured = Boolean(
    hasToken ||
    plan.envToken ||
    plan.localToken.value ||
    plan.localToken.hasSecretRef ||
    plan.remoteToken.value ||
    plan.remoteToken.hasSecretRef,
  );
  const passwordCanWin =
    explicitAuthMode === "password" ||
    (explicitAuthMode !== "token" &&
      explicitAuthMode !== "none" &&
      explicitAuthMode !== "trusted-proxy" &&
      !tokenConfigured);
  const passwordConfigured = Boolean(
    hasPassword ||
    (passwordCanWin &&
      (plan.envPassword || plan.localPassword.value || plan.localPassword.hasSecretRef)),
  );
  const hasSharedSecret =
    explicitAuthMode === "token"
      ? tokenConfigured
      : explicitAuthMode === "password"
        ? passwordConfigured
        : explicitAuthMode === "none" || explicitAuthMode === "trusted-proxy"
          ? false
          : tokenConfigured || passwordConfigured;
  const hasGatewayAuth = hasSharedSecret || auth.mode === "trusted-proxy";
  const hasLoopbackAuth = hasGatewayAuth || (auth.allowTailscale && tailscaleMode === "serve");
  const allowRealIpFallback = cfg.gateway?.allowRealIpFallback === true;
  const mdnsMode = cfg.discovery?.mdns?.mode ?? "minimal";

  const gatewayToolsAllowRaw = Array.isArray(cfg.gateway?.tools?.allow)
    ? cfg.gateway?.tools?.allow
    : [];
  const gatewayHttpDeny = new Set(resolveDefaultGatewayHttpDeny("http", gatewayToolsAllowRaw));
  const reenabledOverHttp = DEFAULT_GATEWAY_HTTP_TOOL_DENY.filter(
    (name) => !gatewayHttpDeny.has(name),
  ).flatMap((name) =>
    uniqueStrings(
      gatewayToolsAllowRaw
        .filter((allowed) => normalizeToolPolicyName(allowed) === normalizeToolPolicyName(name))
        .map((allowed) =>
          normalizeLowercaseStringOrEmpty(allowed) === name
            ? name
            : `${allowed.trim()} (→ ${name})`,
        ),
    ),
  );
  if (reenabledOverHttp.length > 0) {
    findings.push({
      checkId: "gateway.tools_invoke_http.dangerous_allow",
      severity: configuredRemoteExposure ? "critical" : "warn",
      title: "Gateway HTTP /tools/invoke re-enables dangerous tools",
      detail:
        `gateway.tools.allow includes ${reenabledOverHttp.join(", ")} which removes them from the default HTTP deny list. ` +
        "This can allow remote session spawning / control-plane actions via HTTP and increases the damage from remote code execution if the gateway is reachable." +
        bindContext,
      remediation:
        "Remove these entries from gateway.tools.allow (recommended). " +
        "If you keep them enabled, keep gateway.bind loopback-only (or tailnet-only), restrict network exposure, and treat the gateway token/password as full-admin.",
    });
  }
  if (!isLoopbackBind && !hasGatewayAuth) {
    findings.push({
      checkId: "gateway.bind_no_auth",
      severity: inference ? "warn" : "critical",
      title: inference
        ? "Gateway may listen beyond loopback without auth"
        : "Gateway binds beyond loopback without auth",
      detail: inference
        ? `${inference} If this Gateway listens on a non-loopback address without auth, network clients could reach it without authentication.`
        : `gateway.bind="${cfg.gateway?.bind}" but no gateway.auth token/password is configured.`,
      remediation: `Set gateway.auth (token recommended) or bind to loopback.`,
    });
  }

  const tokenConflict = resolveGatewayAuthTokenSourceConflict({ cfg: sourceConfig, env });
  if (tokenConflict) {
    findings.push({
      checkId: tokenConflict.checkId,
      severity: "warn",
      title: tokenConflict.title,
      detail: tokenConflict.detail,
      remediation: tokenConflict.remediation,
    });
  }

  if (isLoopbackBind && controlUiEnabled && trustedProxies.length === 0) {
    findings.push({
      checkId: "gateway.trusted_proxies_missing",
      severity: "warn",
      title: "Reverse proxy headers are not trusted",
      detail:
        (inference
          ? `${inference} gateway.trustedProxies is empty. `
          : "The Gateway binds to loopback and gateway.trustedProxies is empty. ") +
        "If you expose the Control UI through a reverse proxy, configure trusted proxies " +
        "so local-client checks cannot be spoofed.",
      remediation:
        "Set gateway.trustedProxies to your proxy IPs or keep the Control UI local-only.",
    });
  }

  if (isLoopbackBind && controlUiEnabled && !hasLoopbackAuth) {
    findings.push({
      checkId: "gateway.loopback_no_auth",
      severity: inference ? "warn" : "critical",
      title: inference
        ? "Gateway auth missing with an unset bind"
        : "Gateway auth missing on loopback",
      detail:
        (inference
          ? `${inference} No gateway auth secret is configured. If this Gateway listens on a non-loopback address without auth, network clients could reach it without authentication. `
          : "The Gateway binds to loopback but no gateway auth secret is configured. ") +
        "If the Control UI is exposed through a reverse proxy, unauthenticated access is possible.",
      remediation: "Set gateway.auth (token recommended) or keep the Control UI local-only.",
    });
  }
  if (
    !isLoopbackBind &&
    controlUiEnabled &&
    controlUiAllowedOrigins.length === 0 &&
    !dangerouslyAllowHostHeaderOriginFallback
  ) {
    findings.push({
      checkId: "gateway.control_ui.allowed_origins_required",
      severity: inference ? "warn" : "critical",
      title: inference
        ? "Control UI may need allowed origins"
        : "Non-loopback Control UI missing allowed origins",
      detail:
        (inference
          ? `${inference} If the Gateway listens on a non-loopback address, the Control UI needs an effective browser-origin allowlist. `
          : "Control UI is enabled on a non-loopback bind without an effective browser-origin allowlist. ") +
        "Set explicit allowed origins, or omit the list to use gateway.publicOrigin.",
      remediation:
        "Set gateway.publicOrigin with gateway.controlUi.allowedOrigins omitted, or configure a list of full trusted origins (for example https://control.example.com). " +
        "If your deployment intentionally relies on Host-header origin fallback, set gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true.",
    });
  }
  if (controlUiAllowedOrigins.includes("*")) {
    findings.push({
      checkId: "gateway.control_ui.allowed_origins_wildcard",
      severity: configuredRemoteExposure ? "critical" : "warn",
      title: "Control UI allowed origins contains wildcard",
      detail:
        'gateway.controlUi.allowedOrigins includes "*" which means allow any browser origin for Control UI/WebChat requests. This disables origin allowlisting and should be treated as an intentional allow-all policy.' +
        bindContext,
      remediation:
        'Replace wildcard origins with explicit trusted origins (for example https://control.example.com). Do not use "*" outside tightly controlled local testing.',
    });
  }
  if (dangerouslyAllowHostHeaderOriginFallback) {
    findings.push({
      checkId: "gateway.control_ui.host_header_origin_fallback",
      severity: configuredRemoteExposure ? "critical" : "warn",
      title: "DANGEROUS: Host-header origin fallback enabled",
      detail:
        "gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true enables Host-header origin fallback " +
        "for Control UI/WebChat websocket checks and weakens DNS rebinding protections." +
        bindContext,
      remediation:
        "Disable gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback and configure explicit gateway.controlUi.allowedOrigins.",
    });
  }

  if (allowRealIpFallback) {
    const hasNonLoopbackTrustedProxy = trustedProxies.some(
      (proxy) => !isStrictLoopbackTrustedProxyEntry(proxy),
    );
    const exposed =
      configuredRemoteExposure || (auth.mode === "trusted-proxy" && hasNonLoopbackTrustedProxy);
    findings.push({
      checkId: "gateway.real_ip_fallback_enabled",
      severity: exposed ? "critical" : "warn",
      title: "X-Real-IP fallback is enabled",
      detail:
        "gateway.allowRealIpFallback=true trusts X-Real-IP when trusted proxies omit X-Forwarded-For. " +
        "Misconfigured proxies that forward client-supplied X-Real-IP can spoof source IP and local-client checks." +
        bindContext,
      remediation:
        "Keep gateway.allowRealIpFallback=false (default). Only enable this when your trusted proxy " +
        "always overwrites X-Real-IP and cannot provide X-Forwarded-For.",
    });
  }

  if (mdnsMode === "full") {
    findings.push({
      checkId: "discovery.mdns_full_mode",
      severity: isLoopbackBind || inference ? "warn" : "critical",
      title: "mDNS full mode can leak host metadata",
      detail:
        'discovery.mdns.mode="full" publishes cliPath/sshPort in local-network TXT records. ' +
        "This can reveal usernames, filesystem layout, and management ports." +
        bindContext,
      remediation:
        'Prefer discovery.mdns.mode="minimal" (recommended) or "off", especially when gateway.bind is not loopback.',
    });
  }

  if (tailscaleMode === "funnel") {
    findings.push({
      checkId: "gateway.tailscale_funnel",
      severity: "critical",
      title: "Tailscale Funnel exposure enabled",
      detail: `gateway.tailscale.mode="funnel" exposes the Gateway publicly; keep auth strict and treat it as internet-facing.`,
      remediation: `Prefer tailscale.mode="serve" (tailnet-only) or set tailscale.mode="off".`,
    });
  } else if (tailscaleMode === "serve") {
    findings.push({
      checkId: "gateway.tailscale_serve",
      severity: "info",
      title: "Tailscale Serve exposure enabled",
      detail: `gateway.tailscale.mode="serve" exposes the Gateway to your tailnet (loopback behind Tailscale).`,
    });
  }

  if (cfg.mcp?.apps?.enabled === true) {
    findings.push({
      checkId: "mcp.apps.enabled",
      severity: "warn",
      title: "MCP Apps UI bridge enabled",
      detail:
        "mcp.apps.enabled=true allows configured MCP servers to provide interactive HTML. Views are CSP-restricted and origin-isolated, but they can call app-visible tools on their owning MCP server while the session runtime remains active.",
      remediation:
        "Keep this enabled only for MCP servers you trust. Disable with `openclaw config set mcp.apps.enabled false --strict-json` when it is not needed.",
    });
  }

  const enabledDangerousFlags = (
    options.collectDangerousConfigFlags ?? collectCoreInsecureOrDangerousFlags
  )(cfg);
  for (const enabledFlag of enabledDangerousFlags) {
    findings.push({
      checkId: "config.insecure_or_dangerous_flags",
      severity: "warn",
      title: "Insecure or dangerous config flag enabled",
      detail: `Detected enabled flag: ${enabledFlag}.`,
      remediation:
        "Disable this flag when not actively debugging, or keep deployment scoped to trusted/local-only networks.",
    });
  }

  for (const credential of ["token", "password"] as const) {
    if (auth.mode !== credential) {
      continue;
    }
    const configValue = cfg.gateway?.auth?.[credential];
    const override = options.gatewayAuthOverride?.[credential];
    const localPlan = credential === "token" ? plan.localToken : plan.localPassword;
    let input = auth[credential] ?? override ?? configValue;
    if (override === undefined && localPlan.refPath) {
      const pendingRef =
        hasUnresolvedConfigPath(cfg, localPlan.refPath) ||
        resolveConfigSecretRef({
          config: cfg,
          path: localPlan.refPath,
          value: configValue,
          defaults: cfg.secrets?.defaults,
        });
      input = pendingRef ? undefined : configValue;
    }
    const value = typeof input === "string" ? input.trim() : null;
    if (isInvalidGatewaySecret(input)) {
      findings.push({
        checkId: `gateway.${credential}_placeholder_value`,
        severity: "critical",
        title: `Gateway ${credential} is a blank or undefined/null placeholder`,
        detail: `The selected Gateway ${credential} is a known non-secret value. Gateway startup rejects it.`,
        remediation:
          credential === "token"
            ? "Run `openclaw doctor --fix --generate-gateway-token` for an inline token; otherwise rotate its external secret source. Restart the Gateway afterward."
            : "Generate a real secret (for example, `openssl rand -hex 32`) and update OPENCLAW_GATEWAY_PASSWORD or gateway.auth.password (or its external source). Restart the Gateway afterward.",
      });
    } else if (value && value.length < 24) {
      findings.push({
        checkId: `gateway.${credential}_too_short`,
        severity: "warn",
        title: `Gateway ${credential} looks short`,
        detail: `gateway auth ${credential} is ${value.length} chars; prefer a long random ${credential}.`,
      });
    }
  }

  if (auth.mode === "trusted-proxy") {
    const trustedProxyConfig = cfg.gateway?.auth?.trustedProxy;

    findings.push({
      checkId: "gateway.trusted_proxy_auth",
      severity: "critical",
      title: "Trusted-proxy auth mode enabled",
      detail:
        'gateway.auth.mode="trusted-proxy" delegates authentication to a reverse proxy. ' +
        "Check that your proxy (Pomerium, Caddy, nginx) handles auth correctly and that gateway.trustedProxies " +
        "only contains IPs of your actual proxy servers.",
      remediation:
        "Verify: (1) Your proxy terminates TLS and authenticates users. " +
        "(2) gateway.trustedProxies is restricted to proxy IPs only. " +
        "(3) Direct access to the Gateway port is blocked by firewall. " +
        "Same-host proxy requests are rejected unless gateway.auth.trustedProxy.allowLoopback=true and gateway.trustedProxies includes their loopback source; enable only for a deliberate same-host trust boundary. " +
        "See /gateway/trusted-proxy-auth for setup guidance.",
    });

    if (trustedProxies.length === 0) {
      findings.push({
        checkId: "gateway.trusted_proxy_no_proxies",
        severity: "critical",
        title: "Trusted-proxy auth enabled but no trusted proxies configured",
        detail:
          'gateway.auth.mode="trusted-proxy" but gateway.trustedProxies is empty. ' +
          "All requests will be rejected.",
        remediation: "Set gateway.trustedProxies to the IP(s) of your reverse proxy.",
      });
    }

    if (!trustedProxyConfig?.userHeader) {
      findings.push({
        checkId: "gateway.trusted_proxy_no_user_header",
        severity: "critical",
        title: "Trusted-proxy auth missing userHeader config",
        detail:
          'gateway.auth.mode="trusted-proxy" but gateway.auth.trustedProxy.userHeader is not configured.',
        remediation:
          "Set gateway.auth.trustedProxy.userHeader to the header name your proxy uses " +
          '(e.g., "x-forwarded-user", "x-pomerium-claim-email").',
      });
    }

    if (trustedProxyConfig?.allowLoopback === true) {
      findings.push({
        checkId: "gateway.trusted_proxy_allow_loopback",
        severity: "warn",
        title: "Trusted-proxy auth allows loopback proxy sources",
        detail:
          "gateway.auth.trustedProxy.allowLoopback=true allows loopback-source requests " +
          "from configured gateway.trustedProxies entries to satisfy trusted-proxy auth.",
        remediation:
          "Enable this only when a same-host reverse proxy is the intended trust boundary. " +
          "Keep direct Gateway access private to the host and require the proxy to strip or overwrite identity headers.",
      });
    }

    if (trustedProxyConfig?.deviceAutoApprove?.enabled === true) {
      findings.push({
        checkId: "gateway.trusted_proxy_device_auto_approve",
        severity: "warn",
        title: "Trusted-proxy operator device auto-approval enabled",
        detail:
          "gateway.auth.trustedProxy.deviceAutoApprove.enabled=true delegates new browser and native UI operator device pairing entirely to the reverse-proxy identity.",
        remediation:
          "Enable this only when the proxy is the exclusive Gateway ingress, strongly authenticates users, overwrites identity headers, and restricts access with allowUsers.",
      });

      if (
        trustedProxyConfig.deviceAutoApprove.scopes?.some(
          (scope) => scope.trim() === "operator.admin",
        )
      ) {
        findings.push({
          checkId: "gateway.trusted_proxy_device_auto_approve_admin",
          severity: "critical",
          title: "Trusted-proxy device auto-approval allows full admin",
          detail:
            "gateway.auth.trustedProxy.deviceAutoApprove.scopes includes operator.admin, so every proxy-authenticated user can auto-approve a new operator device with full admin; requests without scopes receive full admin automatically.",
          remediation:
            "Remove operator.admin and approve admin access manually, or grant admin per identity via gateway.auth.identityScopes.",
        });
      }
    }

    if (trustedProxyConfig?.narrowToDeviceGrant === true) {
      findings.push({
        checkId: "gateway.trusted_proxy_narrow_to_device_grant",
        severity: "warn",
        title: "Trusted-proxy TUI devices hold durable device tokens",
        detail:
          "gateway.auth.trustedProxy.narrowToDeviceGrant=true issues the TUI a device token, as the CLI already receives. Until the device or token is revoked, that token authenticates a direct Gateway connection without the proxy identity.",
        remediation:
          "Enable this only when the proxy is the exclusive Gateway ingress, and remove a device with `openclaw devices remove <deviceId>` when its user's access ends.",
      });
    }

    const allowUsers = trustedProxyConfig?.allowUsers ?? [];
    if (allowUsers.length === 0) {
      findings.push({
        checkId: "gateway.trusted_proxy_no_allowlist",
        severity: "warn",
        title: "Trusted-proxy auth allows all authenticated users",
        detail:
          "gateway.auth.trustedProxy.allowUsers is empty, so any user authenticated by your proxy can access the Gateway.",
        remediation:
          "Consider setting gateway.auth.trustedProxy.allowUsers to restrict access to specific users " +
          '(e.g., ["nick@example.com"]).',
      });
    }
  }

  if (remotelyExposed && auth.mode !== "trusted-proxy") {
    const policy = resolveAuthRateLimitPolicy(cfg.gateway?.auth?.rateLimit);
    const defaults = resolveAuthRateLimitPolicy();
    const weakenedFields = (["maxAttempts", "windowMs", "lockoutMs"] as const).filter((field) =>
      field === "maxAttempts" ? policy[field] > defaults[field] : policy[field] < defaults[field],
    );
    if (weakenedFields.length > 0) {
      findings.push({
        checkId: "gateway.auth_no_rate_limit",
        severity: "warn",
        title: "Auth rate limits are weaker than the defaults",
        detail:
          (inference
            ? `${inference} If the Gateway is reachable beyond loopback, these gateway.auth.rateLimit values weaken the default brute-force protection: `
            : "The Gateway is reachable beyond loopback and gateway.auth.rateLimit weakens the default brute-force protection: ") +
          weakenedFields
            .map((field) => `${field}=${policy[field]} (default: ${defaults[field]})`)
            .join(", ") +
          ".",
        remediation:
          "Remove the weakened gateway.auth.rateLimit overrides, or configure limits at least as strict as the defaults.",
      });
    }
  }

  return findings;
}

function isStrictLoopbackTrustedProxyEntry(entry: string): boolean {
  const candidate = entry.trim();
  if (!candidate) {
    return false;
  }
  if (!candidate.includes("/")) {
    return candidate === "127.0.0.1" || candidate.toLowerCase() === "::1";
  }

  const [rawIp, rawPrefix] = candidate.split("/", 2);
  if (!rawIp || !rawPrefix) {
    return false;
  }
  const ipVersion = isIP(rawIp.trim());
  const prefix = parseStrictNonNegativeInteger(rawPrefix);
  if (prefix === undefined) {
    return false;
  }
  if (ipVersion === 4) {
    return rawIp.trim() === "127.0.0.1" && prefix === 32;
  }
  if (ipVersion === 6) {
    return prefix === 128 && normalizeLowercaseStringOrEmpty(rawIp) === "::1";
  }
  return false;
}
