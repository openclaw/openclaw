import { collectErrorGraphCandidates, extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { SsrFBlockedError, type SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CHROME_REACHABILITY_TIMEOUT_MS, CHROME_WS_READY_TIMEOUT_MS } from "./cdp-timeouts.js";
import { CdpSocketError } from "./cdp-websocket.js";
import {
  appendCdpPath,
  assertCdpEndpointAllowed,
  classifyCdpFailure,
  fetchCdpChecked,
  isDirectCdpWebSocketEndpoint,
  isWebSocketUrl,
  normalizeCdpHttpBaseForJsonEndpoints,
  normalizeCdpWsUrl,
  redactCdpUrl,
  scopeCdpPolicyToConfiguredEndpoint,
  withCdpSocket,
  type CdpBlockReason,
  type CdpEndpointPin,
} from "./cdp.helpers.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";
import { normalizeBrowserTimerDelayMs } from "./timer-delay.js";

type ChromeCdpDiagnosticCode =
  | "ssrf_blocked"
  | "dns_resolution_failed"
  | "http_unreachable"
  | "http_status_failed"
  | "invalid_json"
  | "missing_websocket_debugger_url"
  | "websocket_ssrf_blocked"
  | "websocket_handshake_failed"
  | "websocket_health_command_failed"
  | "websocket_health_command_timeout";

export type ChromeCdpDiagnostic =
  | {
      ok: true;
      cdpUrl: string;
      wsUrl: string;
      browser?: string;
      elapsedMs: number;
    }
  | {
      ok: false;
      code: ChromeCdpDiagnosticCode;
      cdpUrl: string;
      wsUrl?: string;
      message: string;
      elapsedMs: number;
      connectionRefused?: true;
      policyReason?: CdpBlockReason;
      dnsTerminal?: boolean;
      /** The policy denial was observed during discovery, not on the configured endpoint itself. */
      discoveryPhase?: true;
      /** Hostname the denial names, when the policy message includes it (redirect destination). */
      redirectDestination?: string;
    };

export type ChromeVersion = {
  webSocketDebuggerUrl?: string;
  Browser?: string;
  "User-Agent"?: string;
};

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

export function safeChromeCdpErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  const causeMessage =
    cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined;
  if (message && causeMessage && !message.includes(causeMessage)) {
    return redactSensitiveText(`${message}: ${causeMessage}`);
  }
  return redactSensitiveText(message || "unknown error");
}

function isConnectionRefused(error: unknown): boolean {
  return collectErrorGraphCandidates(error, ({ cause, errors }) => [
    cause,
    ...(Array.isArray(errors) ? errors : []),
  ]).some((candidate) => extractErrorCode(candidate) === "ECONNREFUSED");
}

async function readChromeVersion(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
  versionPath = "/json/version",
  signal?: AbortSignal,
): Promise<ChromeVersion> {
  signal?.throwIfAborted();
  const versionUrl = appendCdpPath(cdpUrl, versionPath);
  const { response, release } = await fetchCdpChecked(
    versionUrl,
    timeoutMs,
    { signal },
    ssrfPolicy,
  );
  try {
    const data = await readProviderJsonResponse<ChromeVersion>(response, "cdp-version");
    signal?.throwIfAborted();
    if (!data || typeof data !== "object") {
      throw new Error("CDP /json/version returned non-object JSON");
    }
    return data;
  } finally {
    await release();
  }
}

export async function readChromeVersionWithCredentialFallback(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
  signal?: AbortSignal,
): Promise<ChromeVersion> {
  let primaryVersion: ChromeVersion | undefined;
  let primaryError: unknown;
  try {
    primaryVersion = await readChromeVersion(cdpUrl, timeoutMs, ssrfPolicy, undefined, signal);
    signal?.throwIfAborted();
    if (normalizeOptionalString(primaryVersion.webSocketDebuggerUrl)) {
      return primaryVersion;
    }
  } catch (error) {
    signal?.throwIfAborted();
    primaryError = error;
  }
  try {
    return await readChromeVersion(cdpUrl, timeoutMs, ssrfPolicy, "/json/version/", signal);
  } catch {
    signal?.throwIfAborted();
    if (primaryVersion) {
      return primaryVersion;
    }
    throw primaryError;
  }
}

function readObjectString(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return normalizeOptionalString((value as Record<string, unknown>)[key]);
}

function chromeVersionFromCdpResult(result: unknown): ChromeVersion | undefined {
  const browser = readObjectString(result, "Browser") ?? readObjectString(result, "product");
  return browser ? { Browser: browser } : undefined;
}

async function diagnoseCdpHealthCommand(
  wsUrl: string,
  timeoutMs = CHROME_WS_READY_TIMEOUT_MS,
  lookup?: CdpEndpointPin["lookup"],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const timeout = normalizeBrowserTimerDelayMs(timeoutMs);
  const timerDelayMs = normalizeBrowserTimerDelayMs(timeout + Math.min(25, timeout));
  const handshake = new AbortController();
  const timer = setTimeout(
    () => handshake.abort(new Error(`WebSocket handshake did not complete within ${timeout}ms`)),
    timerDelayMs,
  );
  let opened = false;
  try {
    const result = await withCdpSocket(
      wsUrl,
      async (send) => {
        opened = true;
        clearTimeout(timer);
        return await send("Browser.getVersion");
      },
      {
        handshakeTimeoutMs: timeout,
        commandTimeoutMs: timerDelayMs,
        handshakeRetries: 0,
        lookup,
        signal: signal ? AbortSignal.any([signal, handshake.signal]) : handshake.signal,
        abortScope: "operation",
      },
    );
    return result && typeof result === "object"
      ? { ok: true as const, version: chromeVersionFromCdpResult(result) }
      : {
          ok: false as const,
          code: "websocket_health_command_failed" as const,
          message: "Browser.getVersion returned no result object",
        };
  } catch (error) {
    signal?.throwIfAborted();
    const kind = error instanceof CdpSocketError ? error.kind : undefined;
    return {
      ok: false,
      code: !opened
        ? "websocket_handshake_failed"
        : kind === "timeout"
          ? "websocket_health_command_timeout"
          : "websocket_health_command_failed",
      message:
        kind === "timeout"
          ? `Browser.getVersion did not respond within ${timeout}ms`
          : kind === "closed"
            ? opened
              ? "WebSocket closed before Browser.getVersion completed"
              : "WebSocket closed before handshake completed"
            : kind === "protocol"
              ? "Browser.getVersion returned no result object"
              : safeChromeCdpErrorMessage(error),
      error,
    } as const;
  } finally {
    clearTimeout(timer);
  }
}

export function classifyChromeVersionError(error: unknown) {
  const message = safeChromeCdpErrorMessage(error);
  if (error instanceof BrowserCdpEndpointBlockedError) {
    return { code: "ssrf_blocked", message } as const;
  }
  if (isCdpDnsResolutionError(error)) {
    return { code: "dns_resolution_failed", message } as const;
  }
  if (/^HTTP \d+/.test(message)) {
    return { code: "http_status_failed", message } as const;
  }
  if (
    error instanceof SyntaxError ||
    message.includes("cdp-version: malformed JSON response") ||
    message.includes("non-object JSON")
  ) {
    return { code: "invalid_json", message } as const;
  }
  return { code: "http_unreachable", message } as const;
}

/**
 * Builds a failure diagnostic from a reachability probe's own error without any
 * additional network I/O, so callers can reuse it instead of probing again.
 */
export function chromeReachabilityFailureDiagnostic(
  cdpUrl: string,
  startedAt: number,
  error: unknown,
  options?: { discoveryPhase?: boolean },
): ChromeCdpDiagnostic {
  const classification = classifyCdpFailure(error);
  const code =
    error instanceof CdpSocketError
      ? error.kind === "timeout"
        ? ("websocket_health_command_timeout" as const)
        : error.kind === "protocol"
          ? ("websocket_health_command_failed" as const)
          : ("websocket_handshake_failed" as const)
      : classification.kind === "dns"
        ? ("dns_resolution_failed" as const)
        : classifyChromeVersionError(error).code;
  const message =
    classification.kind === "dns"
      ? renderCdpResolverCause(error)
      : safeChromeCdpErrorMessage(error);
  return {
    ok: false,
    code,
    cdpUrl,
    message,
    elapsedMs: elapsedSince(startedAt),
    ...(isConnectionRefused(error) ? { connectionRefused: true as const } : {}),
    ...(classification.kind === "policy-blocked" ? { policyReason: classification.reason } : {}),
    ...(classification.kind === "dns" ? { dnsTerminal: classification.terminal } : {}),
    ...(options?.discoveryPhase ? { discoveryPhase: true as const } : {}),
    ...(options?.discoveryPhase ? { redirectDestination: renderCdpPolicyTarget(error) } : {}),
  };
}

export function isCdpDnsResolutionError(error: unknown): boolean {
  return collectErrorGraphCandidates(error, ({ cause, errors }) => [
    cause,
    ...(Array.isArray(errors) ? errors : []),
  ]).some((candidate) => {
    const code = extractErrorCode(candidate);
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ESERVFAIL") {
      return true;
    }
    // dns.lookup returning no usable addresses throws a code-less error.
    return candidate instanceof Error && candidate.message.startsWith("Unable to resolve hostname");
  });
}

export function isTerminalDnsResolutionMessage(message: string): boolean {
  return !message.includes("EAI_AGAIN");
}

/**
 * Renders the resolver-level cause of a failed CDP hostname resolution without the
 * "browser endpoint blocked by policy" wrapper, so DNS advice is unambiguous.
 */
export function renderCdpResolverCause(error: unknown): string {
  const candidates = collectErrorGraphCandidates(error, ({ cause, errors }) => [
    cause,
    ...(Array.isArray(errors) ? errors : []),
  ]);
  const causeNode = candidates.find((candidate) => {
    if (
      candidate instanceof BrowserCdpEndpointBlockedError ||
      candidate instanceof SsrFBlockedError
    ) {
      return false;
    }
    if (!(candidate instanceof Error)) {
      return false;
    }
    const message = candidate.message;
    return (
      message.startsWith("Unable to resolve hostname") ||
      ["ENOTFOUND", "EAI_AGAIN", "ESERVFAIL"].includes(extractErrorCode(candidate) ?? "")
    );
  });
  if (causeNode instanceof Error && causeNode.message) {
    return redactSensitiveText(causeNode.message);
  }
  return safeChromeCdpErrorMessage(error);
}

/**
 * Extracts the hostname a policy denial names, when its message includes one
 * (blocklist and allowlist denials embed the rejected hostname).
 */
export function renderCdpPolicyTarget(error: unknown): string | undefined {
  const candidates = collectErrorGraphCandidates(error, ({ cause, errors }) => [
    cause,
    ...(Array.isArray(errors) ? errors : []),
  ]);
  for (const candidate of candidates) {
    if (!(candidate instanceof Error)) {
      continue;
    }
    const blocklistMatch = candidate.message.match(
      /(?:configured blocklist|not in allowlist)\)?: ((?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+)/,
    );
    if (blocklistMatch?.[1]) {
      return blocklistMatch[1];
    }
  }
  return undefined;
}

export function formatChromeCdpDiagnostic(diagnostic: ChromeCdpDiagnostic): string {
  const redactedCdpUrl = redactCdpUrl(diagnostic.cdpUrl) ?? diagnostic.cdpUrl;
  const redactedWsUrl = redactCdpUrl(diagnostic.wsUrl) ?? diagnostic.wsUrl;
  if (diagnostic.ok) {
    const browser = diagnostic.browser ? ` browser=${diagnostic.browser}` : "";
    return `CDP diagnostic: ready after ${diagnostic.elapsedMs}ms; cdp=${redactedCdpUrl}; websocket=${redactedWsUrl}.${browser}`;
  }
  const websocket = redactedWsUrl ? `; websocket=${redactedWsUrl}` : "";
  const wslPortproxyHint =
    diagnostic.code === "http_unreachable" &&
    /empty reply|other side closed|socket closed|connection reset|econnreset|terminated before response/i.test(
      diagnostic.message,
    )
      ? WSL_EMPTY_REPLY_PORTPROXY_HINT
      : "";
  return `CDP diagnostic: ${diagnostic.code} after ${diagnostic.elapsedMs}ms; cdp=${redactedCdpUrl}${websocket}; ${diagnostic.message}.${wslPortproxyHint}`;
}

const WSL_EMPTY_REPLY_PORTPROXY_HINT =
  " In WSL2-to-Windows Chrome setups, an empty CDP reply can mean netsh is forwarding to the" +
  " wrong loopback address. On Windows, inspect `netstat -ano | findstr :9222` and" +
  " `netsh interface portproxy show all`, then curl both 127.0.0.1 and [::1]. Chromium prefers" +
  " 127.0.0.1 and falls back to [::1] only when the IPv4 bind fails. If svchost/iphlpsvc owns" +
  " 127.0.0.1:9222, remove the 127.0.0.1:9222 -> 127.0.0.1:9222 self-loop; if chrome.exe" +
  " listens only on [::1], use v4tov6 with connectaddress=::1 for the WSL2-reachable listener.";

export async function diagnoseChromeCdp(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  handshakeTimeoutMs = CHROME_WS_READY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
  signal?: AbortSignal,
): Promise<ChromeCdpDiagnostic> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const failure = (
    code: ChromeCdpDiagnosticCode,
    message: string,
    wsUrl?: string,
    error?: unknown,
  ): ChromeCdpDiagnostic => ({
    ok: false,
    cdpUrl,
    wsUrl,
    code,
    message: redactSensitiveText(message),
    elapsedMs: elapsedSince(startedAt),
    ...(isConnectionRefused(error) ? { connectionRefused: true as const } : {}),
  });
  const diagnoseEndpoint = async (
    wsUrl: string,
    lookup?: CdpEndpointPin["lookup"],
    version?: ChromeVersion,
  ): Promise<ChromeCdpDiagnostic> => {
    const health = await diagnoseCdpHealthCommand(wsUrl, handshakeTimeoutMs, lookup, signal);
    signal?.throwIfAborted();
    return health.ok
      ? {
          ok: true,
          cdpUrl,
          wsUrl,
          browser: version?.Browser ?? health.version?.Browser,
          elapsedMs: elapsedSince(startedAt),
        }
      : failure(health.code, health.message, wsUrl, health.error);
  };
  let configuredPin: CdpEndpointPin | undefined;
  try {
    configuredPin = await assertCdpEndpointAllowed(cdpUrl, ssrfPolicy);
  } catch (err) {
    signal?.throwIfAborted();
    const classification = classifyCdpFailure(err);
    return {
      ...failure(
        isCdpDnsResolutionError(err) ? "dns_resolution_failed" : "ssrf_blocked",
        classification.kind === "dns"
          ? renderCdpResolverCause(err)
          : safeChromeCdpErrorMessage(err),
      ),
      ...(classification.kind === "policy-blocked" ? { policyReason: classification.reason } : {}),
      ...(classification.kind === "dns" ? { dnsTerminal: classification.terminal } : {}),
    };
  }
  const classifyValidationError = (err: unknown): ChromeCdpDiagnosticCode =>
    isCdpDnsResolutionError(err) ? "dns_resolution_failed" : "websocket_ssrf_blocked";
  signal?.throwIfAborted();
  const cdpControlPolicy = scopeCdpPolicyToConfiguredEndpoint(cdpUrl, ssrfPolicy);
  const webSocket = isWebSocketUrl(cdpUrl);

  if (isDirectCdpWebSocketEndpoint(cdpUrl)) {
    return await diagnoseEndpoint(cdpUrl, configuredPin?.lookup);
  }

  const discoveryUrl = webSocket ? normalizeCdpHttpBaseForJsonEndpoints(cdpUrl) : cdpUrl;
  let version: ChromeVersion;
  try {
    version = await readChromeVersionWithCredentialFallback(
      discoveryUrl,
      timeoutMs,
      cdpControlPolicy,
      signal,
    );
  } catch (err) {
    signal?.throwIfAborted();
    if (webSocket) {
      return await diagnoseEndpoint(cdpUrl, configuredPin?.lookup);
    }
    const classified = classifyChromeVersionError(err);
    const discoveryClassification = classifyCdpFailure(err);
    return {
      ...failure(classified.code, classified.message, undefined, err),
      ...(discoveryClassification.kind === "policy-blocked"
        ? {
            policyReason: discoveryClassification.reason,
            discoveryPhase: true as const,
            redirectDestination: renderCdpPolicyTarget(err),
          }
        : {}),
      ...(discoveryClassification.kind === "dns"
        ? { dnsTerminal: discoveryClassification.terminal, discoveryPhase: true as const }
        : {}),
    };
  }

  signal?.throwIfAborted();
  const wsUrlRaw = normalizeOptionalString(version.webSocketDebuggerUrl) ?? "";
  if (!wsUrlRaw) {
    if (webSocket) {
      return await diagnoseEndpoint(cdpUrl, configuredPin?.lookup, version);
    }
    return failure(
      "missing_websocket_debugger_url",
      "CDP /json/version did not include webSocketDebuggerUrl",
    );
  }
  let wsUrl: string;
  try {
    wsUrl = normalizeCdpWsUrl(wsUrlRaw, discoveryUrl);
  } catch (err) {
    return failure("websocket_handshake_failed", safeChromeCdpErrorMessage(err));
  }
  let discoveredPin: CdpEndpointPin | undefined;
  try {
    discoveredPin = await assertCdpEndpointAllowed(wsUrl, cdpControlPolicy, {
      source: "discovered",
      configuredUrl: cdpUrl,
    });
  } catch (err) {
    signal?.throwIfAborted();
    const classification = classifyCdpFailure(err);
    return {
      ...failure(
        classifyValidationError(err),
        classification.kind === "dns"
          ? renderCdpResolverCause(err)
          : safeChromeCdpErrorMessage(err),
        wsUrl,
      ),
      ...(classification.kind === "policy-blocked" ? { policyReason: classification.reason } : {}),
      ...(classification.kind === "dns" ? { dnsTerminal: classification.terminal } : {}),
    };
  }

  const diagnostic = await diagnoseEndpoint(wsUrl, discoveredPin?.lookup, version);
  if (!diagnostic.ok && webSocket && wsUrl !== cdpUrl) {
    const directDiagnostic = await diagnoseEndpoint(cdpUrl, configuredPin?.lookup, version);
    if (directDiagnostic.ok) {
      return directDiagnostic;
    }
  }
  return diagnostic;
}
