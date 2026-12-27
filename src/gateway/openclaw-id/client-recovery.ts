import { isDeepStrictEqual } from "node:util";
import {
  assertClientRecoveryRequest,
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  nativeMlDsa87,
  randomBytes,
  verifyClientRecoveryEnrollment,
  verifyDeviceEnrollment,
  type BrowserDeviceKeys,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";

const OWNER_APPROVAL_MS = 30 * 60_000;
const ENROLLMENT_MS = 5 * 60_000;

type Binding = Pick<ClientRecoveryRequest, "clawId" | "generation" | "rootPin" | "bindingDigest">;
type Grant = Pick<ClientRecoveryRequest, "accountId" | "role" | "grantId" | "scopeDigest">;
export type RecoveryAuthority = {
  authenticatedAccountId: string;
  binding: Binding;
  liveGrant: Grant | null;
  registration: (Binding & Omit<Grant, "scopeDigest"> & { recoveryKey: string }) | null;
  predecessorRevision: number;
  predecessorDigest: string;
};

export function matchesRecoveryRegistration(
  binding: Binding,
  registration: NonNullable<RecoveryAuthority["registration"]>,
  { accountId, role, grantId }: Grant,
) {
  return isDeepStrictEqual(registration, {
    ...binding,
    accountId,
    role,
    grantId,
    recoveryKey: registration.recoveryKey,
  });
}

function approved(state: RecoveryAuthority) {
  const {
    authenticatedAccountId,
    binding,
    liveGrant,
    registration,
    predecessorRevision,
    predecessorDigest,
  } = state;
  if (!liveGrant || !registration || authenticatedAccountId !== liveGrant.accountId) {
    return null;
  }
  const { accountId, role, grantId, scopeDigest } = liveGrant;
  const { recoveryKey } = registration;
  if (!matchesRecoveryRegistration(binding, registration, liveGrant)) {
    return null;
  }
  return {
    ...binding,
    accountId,
    role,
    grantId,
    scopeDigest,
    recoveryKey,
    predecessorRevision,
    predecessorDigest,
  };
}

export type EnrollmentSelection = Pick<ClientRecoveryRequest, "peerKey" | "method"> & {
  askOwner?: true;
};

export function isEnrollmentApprover(request: ClientRecoveryRequest, memberAccountId?: string) {
  if (request.method !== "approval") {
    return false;
  }
  const owner = request.role === "owner" || request.operationId.startsWith("owner:");
  return owner ? memberAccountId === undefined : memberAccountId === request.accountId;
}

/** Only a member asking for approval can ask the owner. */
export function canRequestEnrollment(
  role: ClientRecoveryRequest["role"],
  { method, askOwner }: EnrollmentSelection,
) {
  return !askOwner || (method === "approval" && role === "member");
}

export function prepareClientRecovery(
  state: RecoveryAuthority,
  keys: BrowserDeviceKeys,
  selection: EnrollmentSelection,
) {
  const { peerKey, method, askOwner } = selection;
  const subject = approved(state);
  if (!subject || !canRequestEnrollment(subject.role, selection)) {
    return null;
  }
  const request: ClientRecoveryRequest = {
    ...subject,
    keys: { ...keys },
    peerKey,
    method,
    operationId: askOwner ? `owner:${crypto.randomUUID()}` : crypto.randomUUID(),
    challenge: bytesToBase64url(randomBytes(32)),
    expiresAtMs: Date.now() + (askOwner ? OWNER_APPROVAL_MS : ENROLLMENT_MS),
  };
  assertClientRecoveryRequest(request);
  return request;
}

type RecoveryAttempt = { authority: RecoveryAuthority; pending: ClientRecoveryRequest | null };

function currentRequest({ authority, pending }: RecoveryAttempt) {
  const subject = approved(authority);
  if (!subject || !pending || pending.expiresAtMs <= Date.now()) {
    return null;
  }
  const {
    keys,
    peerKey,
    method,
    operationId,
    challenge,
    expiresAtMs,
    predecessorRevision,
    predecessorDigest,
  } = pending;
  return isDeepStrictEqual(pending, {
    ...subject,
    predecessorRevision,
    predecessorDigest,
    keys,
    peerKey,
    method,
    operationId,
    challenge,
    expiresAtMs,
  })
    ? pending
    : null;
}

export async function completeClientRecovery(
  attempt: RecoveryAttempt,
  proof: unknown,
  consumeAndEnroll: (
    decide: (current: RecoveryAttempt) => ClientRecoveryRequest | null,
  ) => Promise<boolean>,
  approval?: {
    request: ClientRecoveryRequest;
    assertCurrent: () => void;
    approvedBy?: string;
    memberAccountId?: string;
  },
): Promise<boolean> {
  const pending = currentRequest(attempt);
  if (!pending) {
    return false;
  }
  const request = structuredClone(pending);
  if (request.method === "approval") {
    if (
      !approval ||
      (request.role === "member" && approval.memberAccountId !== request.accountId) ||
      !isDeepStrictEqual(approval.request, request) ||
      !(await verifyDeviceEnrollment(request, proof, nativeMlDsa87))
    ) {
      return false;
    }
  } else {
    const expected = await clientRecoveryEnrollmentForRequest(request);
    if (
      approval ||
      !(await verifyClientRecoveryEnrollment(expected, request.keys, proof, nativeMlDsa87))
    ) {
      return false;
    }
  }
  return consumeAndEnroll((current) => {
    if (!isDeepStrictEqual(currentRequest(current), request)) {
      return null;
    }
    approval?.assertCurrent();
    return request;
  });
}
