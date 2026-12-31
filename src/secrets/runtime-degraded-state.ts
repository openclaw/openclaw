import { formatCliCommand } from "../cli/command-format.js";
import type { SecretRefSource } from "../config/types.secrets.js";
import { describeSecretResolutionError, isSecretResolutionError } from "./resolve-errors.js";

const SECRET_DEGRADATION_REASONS = [
  "auth profile migration required",
  "secret provider failed",
  "secret provider is not configured",
  "secret provider policy denied resolution",
  "secret provider response violated its contract",
  "secret reference is not allowed for this provider",
  "secret reference was not found",
  "secret reference was not materialized by the active runtime",
  "resolved secret value was invalid",
  "resolved secret value is a redaction placeholder",
  "secret resolution failed",
] as const;
export type SecretDegradationReason = (typeof SECRET_DEGRADATION_REASONS)[number];

export type SecretOwnerKind =
  | "account"
  | "capability"
  | "gateway"
  | "provider"
  | "route"
  | "unknown";

export type SecretAssignmentDisposition = "fail-closed" | "isolate";

export type DegradedSecretOwner = {
  ownerKind: Exclude<SecretOwnerKind, "unknown">;
  ownerId: string;
  state: "unavailable";
  degradationState?: "cold" | "stale";
  paths: string[];
  refKeys: string[];
  reason: string;
  databaseOwnershipMismatch?: true;
  providerFailures?: Array<{
    source: SecretRefSource;
    provider: string;
  }>;
  refFailureReason?: string;
};

export type SecretOwnerRefState = Pick<DegradedSecretOwner, "ownerKind" | "ownerId" | "refKeys"> & {
  contractDigest?: string;
  resolvedValues?: Array<{ refKey: string; value: unknown }>;
};

type SecretResolutionErrorOwner = DegradedSecretOwner & {
  degradationState: "cold" | "stale";
  failureMatched: boolean;
  source: "auth-store" | "config";
};

export const SECRET_DEGRADATION_RETRY_HINT = "openclaw secrets reload" as const;

export type SecretDegradationRetryContext = "runtime" | "startup-failure";

export function formatSecretDegradationRetryHint(
  reason: string,
  context: SecretDegradationRetryContext = "runtime",
): string {
  return formatCliCommand(
    reason === "auth profile migration required"
      ? "openclaw doctor --fix"
      : context === "startup-failure"
        ? "openclaw secrets audit"
        : SECRET_DEGRADATION_RETRY_HINT,
  );
}

export function isRetryableSecretDegradationReason(reason: string): boolean {
  return reason === "secret provider failed" || reason === "secret reference was not found";
}

export type SecretDegradation = {
  kind: SecretOwnerKind;
  id: string;
  reason: string;
  state: "cold" | "stale";
  retryHint: string;
};

export function classifySecretResolutionErrorDegradations(error: unknown): SecretDegradation[] {
  const degradations = listSecretResolutionErrorOwners(error).flatMap((owner) =>
    owner.failureMatched
      ? [
          {
            kind: owner.ownerKind,
            id: owner.ownerId,
            reason: owner.reason,
            state: owner.degradationState,
            retryHint: formatSecretDegradationRetryHint(owner.reason),
          },
        ]
      : [],
  );
  if (degradations.length > 0 || !isSecretResolutionError(error)) {
    return degradations;
  }
  const reason = describeSecretResolutionError(error);
  return reason
    ? [
        {
          kind: "unknown",
          id: "unmapped",
          reason,
          state: "cold",
          retryHint: formatSecretDegradationRetryHint(reason),
        },
      ]
    : [];
}

export function redactSecretDegradationReason(reason: string): SecretDegradationReason {
  return (
    SECRET_DEGRADATION_REASONS.find((candidate) => candidate === reason) ??
    "secret resolution failed"
  );
}

const SECRET_SURFACE_UNAVAILABLE_ERROR_CODE = "SECRET_SURFACE_UNAVAILABLE";
const trustedSecretSurfaceUnavailableErrors = new WeakSet<object>();

export class SecretSurfaceUnavailableError extends Error {
  readonly code = SECRET_SURFACE_UNAVAILABLE_ERROR_CODE;
  readonly ownerKind: DegradedSecretOwner["ownerKind"];
  readonly ownerId: string;
  readonly paths: string[];

  constructor(owner: DegradedSecretOwner) {
    super(
      `Secret owner ${owner.ownerKind}:${owner.ownerId} is configured but unavailable (${owner.reason}).`,
    );
    this.name = "SecretSurfaceUnavailableError";
    this.ownerKind = owner.ownerKind;
    this.ownerId = owner.ownerId;
    this.paths = [...owner.paths];
    trustedSecretSurfaceUnavailableErrors.add(this);
  }
}

export function isTrustedSecretSurfaceUnavailableError(
  error: unknown,
): error is SecretSurfaceUnavailableError {
  return (
    typeof error === "object" && error !== null && trustedSecretSurfaceUnavailableErrors.has(error)
  );
}

let activeDegradedOwners: DegradedSecretOwner[] = [];
const resolutionErrorOwners = new WeakMap<object, SecretResolutionErrorOwner[]>();
const activeCredentialDegradedOwners = new Map<string, DegradedSecretOwner>();

function ownerKey(ownerKind: DegradedSecretOwner["ownerKind"], ownerId: string): string {
  return `${ownerKind}\0${ownerId}`;
}

export function setActiveDegradedSecretOwners(owners: readonly DegradedSecretOwner[]): void {
  activeDegradedOwners = [...owners];
}

export function setActiveCredentialDegradedOwner(owner: DegradedSecretOwner): void {
  activeCredentialDegradedOwners.set(ownerKey(owner.ownerKind, owner.ownerId), owner);
}

export function listActiveCredentialDegradedOwners(): DegradedSecretOwner[] {
  return [...activeCredentialDegradedOwners.values()];
}

export function clearActiveCredentialDegradedOwners(): void {
  activeCredentialDegradedOwners.clear();
}

export function clearActiveCredentialDegradedOwner(
  ownerKind: DegradedSecretOwner["ownerKind"],
  ownerId: string,
): void {
  activeCredentialDegradedOwners.delete(ownerKey(ownerKind, ownerId));
}

export function listActiveDegradedSecretOwners(): DegradedSecretOwner[] {
  return [...activeDegradedOwners, ...listActiveCredentialDegradedOwners()];
}

export function associateSecretResolutionErrorOwners(
  error: unknown,
  owners: readonly SecretResolutionErrorOwner[],
): void {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) {
    return;
  }
  resolutionErrorOwners.set(error, [...owners]);
}

export function listSecretResolutionErrorOwners(error: unknown): SecretResolutionErrorOwner[] {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) {
    return [];
  }
  return [...(resolutionErrorOwners.get(error) ?? [])];
}

export function findActiveDegradedSecretOwner(
  ownerKind: DegradedSecretOwner["ownerKind"],
  ownerId: string,
): DegradedSecretOwner | undefined {
  return (
    activeDegradedOwners.find(
      (entry) =>
        entry.ownerKind === ownerKind &&
        entry.ownerId === ownerId &&
        entry.degradationState !== "stale",
    ) ?? activeCredentialDegradedOwners.get(ownerKey(ownerKind, ownerId))
  );
}

export function assertSecretOwnerAvailable(
  ownerKind: DegradedSecretOwner["ownerKind"],
  ownerId: string,
): void {
  const owner = findActiveDegradedSecretOwner(ownerKind, ownerId);
  if (owner) {
    throw new SecretSurfaceUnavailableError(owner);
  }
}

export function isSecretOwnerAvailable(
  ownerKind: DegradedSecretOwner["ownerKind"],
  ownerId: string,
): boolean {
  return findActiveDegradedSecretOwner(ownerKind, ownerId) === undefined;
}
