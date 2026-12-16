import { extractErrorCode, toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  formatSqliteErrorCodeSuffix,
  isSqliteLockError,
} from "../infra/sqlite-error-diagnostics.js";
import { SqliteWorkerAdmissionTimeoutError } from "../infra/sqlite-worker-error.js";
import { formatStateLeaseLoss } from "../shared/state-lease-loss-format.js";
import type { StateLeaseLoss } from "../shared/state-lease-loss.js";

export function isRetryableLeaseRenewalError(error: unknown): boolean {
  return isSqliteLockError(error) || error instanceof SqliteWorkerAdmissionTimeoutError;
}

/** Renewal diagnostics omit error prose, stacks, and database paths. */
export function formatLeaseRenewalError(error: unknown): string {
  const name = toErrorObject(error, "State lease renewal failed").name;
  const code = extractErrorCode(error);
  const safeCode = code && /^[A-Za-z0-9_-]{1,64}$/u.test(code) ? code : "unknown";
  return `errorName=${/^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(name) ? name : "unknown"}, errorCode=${safeCode}${formatSqliteErrorCodeSuffix(error)}`;
}

export type OpenClawStateLeaseErrorCode =
  | "OPENCLAW_STATE_LEASE_INVALID_INPUT"
  | "OPENCLAW_STATE_LEASE_HELD"
  | "OPENCLAW_STATE_LEASE_ABORTED"
  | "OPENCLAW_STATE_LEASE_LOST"
  | "OPENCLAW_STATE_LEASE_STORAGE_FAILED";

type OpenClawStateLeaseAcquisitionFailure =
  | { kind: "held"; holder: { owner: string; epoch: number } }
  | { kind: "store-unavailable"; reason: "sqlite-busy" | "lifecycle-busy" | "storage-error" }
  | { kind: "aborted"; reason: "caller-signal"; elapsedMs: number };

export class OpenClawStateLeaseError extends Error {
  readonly code: OpenClawStateLeaseErrorCode;
  readonly loss?: StateLeaseLoss;

  constructor(
    message: string,
    options: { code: OpenClawStateLeaseErrorCode; cause?: unknown; loss?: StateLeaseLoss },
  ) {
    super(message, { cause: options.cause });
    this.name = "OpenClawStateLeaseError";
    this.code = options.code;
    this.loss = options.loss;
  }
}

export class OpenClawStateLeaseAcquisitionError extends OpenClawStateLeaseError {
  constructor(
    label: string,
    readonly outcome: OpenClawStateLeaseAcquisitionFailure,
    cause?: unknown,
  ) {
    super(
      outcome.kind === "held"
        ? `${label} is held by ${outcome.holder.owner} (lease epoch ${outcome.holder.epoch})`
        : outcome.kind === "aborted"
          ? `${label} acquisition was aborted after ${outcome.elapsedMs} ms by caller signal`
          : `failed to acquire ${label}: store unavailable (${outcome.reason})`,
      {
        code:
          outcome.kind === "held"
            ? "OPENCLAW_STATE_LEASE_HELD"
            : outcome.kind === "aborted"
              ? "OPENCLAW_STATE_LEASE_ABORTED"
              : "OPENCLAW_STATE_LEASE_STORAGE_FAILED",
        cause,
      },
    );
  }
}

export function toOpenClawStateLeaseVerificationError(
  identity: { scope: string; key: string; leaseLabel?: string },
  error: unknown,
): OpenClawStateLeaseError {
  return error instanceof OpenClawStateLeaseError
    ? error
    : new OpenClawStateLeaseError(
        `failed to verify ${identity.leaseLabel ?? "state lease"} ${identity.scope}/${identity.key}`,
        { code: "OPENCLAW_STATE_LEASE_STORAGE_FAILED", cause: error },
      );
}

export function createOpenClawStateLeaseError(
  code: OpenClawStateLeaseErrorCode,
  message: string,
  cause?: unknown,
  loss?: StateLeaseLoss,
): OpenClawStateLeaseError {
  return new OpenClawStateLeaseError(message, { code, cause, loss });
}

export function createOpenClawStateLeaseLostError(
  identity: {
    scope: string;
    key: string;
    leaseLabel?: string;
    renewalTimer?: { dueAt?: number; lateByMs: number };
  },
  cause?: unknown,
  loss?: StateLeaseLoss,
): OpenClawStateLeaseError {
  const timer = identity.renewalTimer;
  const lateByMs = timer
    ? Math.max(timer.lateByMs, timer.dueAt === undefined ? 0 : Date.now() - timer.dueAt)
    : 0;
  const diagnostic =
    loss?.reason === "expired" && lateByMs > 0 ? { ...loss, renewalTimerLateByMs: lateByMs } : loss;
  return new OpenClawStateLeaseError(
    `${identity.leaseLabel ?? "state lease"} ${identity.scope}/${identity.key} was lost${diagnostic ? ` (${formatStateLeaseLoss(diagnostic)})` : ""}; retry the operation`,
    { code: "OPENCLAW_STATE_LEASE_LOST", cause, loss: diagnostic },
  );
}

export function createOpenClawStateLeaseAbortError(
  signal: AbortSignal,
  label: string,
  leaseLabel: string,
): OpenClawStateLeaseError {
  return createOpenClawStateLeaseError(
    "OPENCLAW_STATE_LEASE_ABORTED",
    `${leaseLabel} ${label} was aborted`,
    signal.reason,
  );
}

export function resolveOpenClawStateLeaseOperationError(
  operationError: unknown,
  settledError: unknown,
  authorityError: unknown,
): unknown {
  if (!(authorityError instanceof Error)) {
    return settledError;
  }
  if (settledError !== operationError && authorityError instanceof OpenClawStateLeaseError) {
    // Nested owners retain the caller's authority code and all operation/drainage causes.
    const { code, message, loss } = authorityError;
    return createOpenClawStateLeaseError(code, message, settledError, loss);
  }
  return authorityError;
}
