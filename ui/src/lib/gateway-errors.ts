import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  readMissingScopeError,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  SETUP_ADMISSION_BUSY_ERROR_CODE,
  WIZARD_NOT_FOUND_ERROR_CODE,
} from "../../../packages/gateway-protocol/src/gateway-error-codes.js";

function hasGatewayErrorDetail(err: unknown, expectedCode: string, detailCode: string): boolean {
  const error = asRecord(err);
  if (!error) {
    return false;
  }
  const code =
    typeof error.gatewayCode === "string"
      ? error.gatewayCode
      : typeof error.code === "string"
        ? error.code
        : null;
  return code === expectedCode && asRecord(error.details)?.code === detailCode;
}

export function isWizardNotFoundError(err: unknown): boolean {
  return hasGatewayErrorDetail(err, ErrorCodes.INVALID_REQUEST, WIZARD_NOT_FOUND_ERROR_CODE);
}

export function isSetupAdmissionBusyError(err: unknown): boolean {
  return hasGatewayErrorDetail(err, ErrorCodes.UNAVAILABLE, SETUP_ADMISSION_BUSY_ERROR_CODE);
}

export function isArchivedSessionLabelInUseError(error: unknown): boolean {
  return hasGatewayErrorDetail(
    error,
    ErrorCodes.INVALID_REQUEST,
    GatewayErrorDetailCodes.ARCHIVED_SESSION_LABEL_IN_USE,
  );
}

export function isSessionWorktreeUnavailableError(error: unknown): boolean {
  return hasGatewayErrorDetail(
    error,
    ErrorCodes.UNAVAILABLE,
    GatewayErrorDetailCodes.SESSION_WORKTREE_UNAVAILABLE,
  );
}

export function isGatewayAccessDeniedError(error: unknown): boolean {
  return (
    Boolean(readMissingScopeError(error)) ||
    (error instanceof GatewayProtocolRequestError && error.gatewayCode === ErrorCodes.FORBIDDEN)
  );
}

export function isMissingOperatorReadScopeError(err: unknown): boolean {
  return readMissingScopeError(err)?.missingScope === "operator.read";
}

export function isArchiveAccessDeniedError(err: unknown): boolean {
  return (
    asRecord(err)?.gatewayCode === ErrorCodes.FORBIDDEN || isMissingOperatorReadScopeError(err)
  );
}

export async function formatMissingOperatorReadScopeMessage(
  feature: string,
  fallback: string,
): Promise<string> {
  try {
    const errors = await import("./permission-error.ts");
    return errors.formatMissingOperatorReadScopeMessage(feature);
  } catch {
    return fallback;
  }
}

export function isGatewaySessionTargetChangedError(
  error: GatewayProtocolRequestError,
  method: string,
): boolean {
  const details = asRecord(error.details);
  return (
    error.gatewayCode === ErrorCodes.INVALID_REQUEST &&
    details?.code === "SESSION_MUTATION_AUTHORIZATION_CHANGED" &&
    details.method === method
  );
}

export function isRetryableGatewayReadError(
  error: unknown,
  method: string,
): error is GatewayProtocolRequestError | GatewayProtocolRequestTimeoutError {
  if (error instanceof GatewayProtocolRequestTimeoutError) {
    return error.method === method;
  }
  if (
    !(error instanceof GatewayProtocolRequestError) ||
    error.gatewayCode !== ErrorCodes.UNAVAILABLE ||
    !error.retryable
  ) {
    return false;
  }
  const detailMethod = asRecord(error.details)?.method;
  return typeof detailMethod !== "string" || detailMethod === method;
}
