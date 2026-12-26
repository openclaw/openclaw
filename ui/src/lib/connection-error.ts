import {
  GatewayProtocolRequestError,
  readMissingScopeError,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { redactToolDetail } from "./browser-redact.ts";

export class UserFacingError extends Error {}

const PROGRAMMING_ERROR_NAME = /^(?:Eval|Internal|Range|Reference|Type|URI)Error$/;
const BROWSER_NETWORK_FAILURE =
  /^(?:failed to fetch|load failed|networkerror when|network error|the network connection|the internet connection|importing a module script failed|error loading dynamically imported module)/i;
const GENERIC_FAILURE_MESSAGE = "Request failed";
const reportedProgrammingErrors = new WeakSet<object>();

const PROXY_AUTH_REASONS = new Set<string>([
  "trusted_proxy_no_request",
  "trusted_proxy_untrusted_source",
  "trusted_proxy_loopback_source",
  "trusted_proxy_local_interface_check_failed",
  "trusted_proxy_local_interface_source",
  "trusted_proxy_user_missing",
  "trusted_proxy_user_not_allowed",
  "trusted_proxy_config_missing",
  "trusted_proxy_no_proxies_configured",
  "proxy_attribution_required",
]);

export function isProxyAuthReason(value: unknown): value is string {
  return typeof value === "string" && PROXY_AUTH_REASONS.has(value);
}

export function readConnectionAuthReason(details: unknown): string | null {
  const reason = asNullableRecord(details)?.authReason;
  return isProxyAuthReason(reason) ? reason : null;
}

export function isProgrammingError(value: unknown): value is Error {
  const record = asNullableRecord(value);
  return (
    (value instanceof Error || Object.prototype.toString.call(value) === "[object Error]") &&
    PROGRAMMING_ERROR_NAME.test(readStringField(record, "name") ?? "") &&
    !BROWSER_NETWORK_FAILURE.test(readStringField(record, "message") ?? "")
  );
}

export function reportProgrammingError(error: object): void {
  if (!reportedProgrammingErrors.has(error)) {
    reportedProgrammingErrors.add(error);
    console.error("[control-ui] programming error hidden from the UI:", error);
  }
}

export function readErrorDisplayOverride(error: unknown, fallback = ""): string | undefined {
  if (error instanceof UserFacingError) {
    return redactToolDetail(error.message) || fallback;
  }
  if (
    error instanceof GatewayProtocolRequestError &&
    error.code === "INVALID_REQUEST" &&
    asNullableRecord(error.details)?.reason === "session-changed"
  ) {
    return "The session changed. Try again.";
  }
  const missingScope = readMissingScopeError(error);
  if (missingScope) {
    const scope = missingScope.missingScope;
    const access =
      scope === "operator.read"
        ? "read"
        : scope === "operator.write"
          ? "write"
          : scope === "operator.admin"
            ? "admin"
            : "the required";
    return `Couldn’t complete this request. Ask an admin to grant ${access} access.`;
  }
  if (isProgrammingError(error)) {
    reportProgrammingError(error);
    return fallback || GENERIC_FAILURE_MESSAGE;
  }
  return undefined;
}

export function formatConnectionErrorSummary(error: unknown): string {
  const override = readErrorDisplayOverride(error);
  if (override !== undefined) {
    return override;
  }
  const message =
    typeof error === "string" ? error : readStringField(asNullableRecord(error), "message");
  return message ? redactToolDetail(message) : GENERIC_FAILURE_MESSAGE;
}

export async function formatConnectionError(error: unknown): Promise<string> {
  try {
    const { formatUiError } = await import("./format-error.ts");
    return formatUiError(error);
  } catch {
    return formatConnectionErrorSummary(error);
  }
}
