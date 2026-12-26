import { base64urlToBytes, bytesToBase64url, utf8 } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import { isIrohEndpointKey, type IrohEndpointKey } from "../keys.js";
import type { BrowserDeviceKeys, MlDsa87Verifier } from "./browser-device.js";
import { formatDeviceEnrollmentCode } from "./device-code.js";
import type { ClientRecoveryEnrollment } from "./recovery-enrollment.js";
import { recoveryContext, type ClientRecoveryContext } from "./recovery-kit.js";

export type ClientRecoveryRequest = Readonly<
  ClientRecoveryContext & {
    bindingDigest: string;
    grantId: string;
    scopeDigest: string;
    recoveryKey: string;
    predecessorRevision: number;
    predecessorDigest: string;
    operationId: string;
    keys: BrowserDeviceKeys;
    peerKey: IrohEndpointKey;
    method: "kit" | "approval";
    challenge: string;
    expiresAtMs: number;
  }
>;

function binary(value: string, size = 32) {
  return (
    typeof value === "string" &&
    value.length === Math.ceil((size * 4) / 3) &&
    base64urlToBytes(value).length === size
  );
}

export function assertClientRecoveryRequest(request: ClientRecoveryRequest) {
  const { rootPin } = recoveryContext(request);
  const {
    bindingDigest,
    grantId,
    scopeDigest,
    recoveryKey,
    predecessorRevision,
    predecessorDigest,
    operationId,
    keys,
    challenge,
    expiresAtMs,
  } = request;
  if (
    Object.keys(request).length !== 17 ||
    !isIrohEndpointKey(request.peerKey) ||
    (request.method !== "kit" && request.method !== "approval") ||
    Object.keys(keys).length !== 2 ||
    ![rootPin, bindingDigest, scopeDigest, predecessorDigest, challenge, keys.ed25519].every(
      (value) => binary(value),
    ) ||
    !binary(keys.mlDsa87, 2592) ||
    (!binary(recoveryKey, 2592) &&
      !(request.role === "member" && request.method === "approval" && recoveryKey === "")) ||
    keys.mlDsa87 === recoveryKey ||
    [grantId, operationId].some((id) => typeof id !== "string" || !id.trim() || id.length > 256) ||
    !Number.isSafeInteger(predecessorRevision) ||
    predecessorRevision < 0 ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= 0
  ) {
    throw new Error("Invalid client recovery request");
  }
}

export async function clientRecoveryEnrollmentForRequest(
  request: ClientRecoveryRequest,
): Promise<ClientRecoveryEnrollment> {
  assertClientRecoveryRequest(request);
  const { clawId, generation, role, rootPin, accountId, recoveryKey, challenge } = request;
  const statement = canonicalize({
    v: 2,
    kind: "client-recovery-request",
    profile: "Ed25519+ML-DSA-87",
    ...request,
  });
  const requestDigest = bytesToBase64url(
    await sha256(utf8("openclaw/client-recovery/request/v2\0" + statement)),
  );
  return { clawId, generation, role, rootPin, accountId, recoveryKey, challenge, requestDigest };
}

export function enrollmentChallengeBytes(request: ClientRecoveryRequest) {
  assertClientRecoveryRequest(request);
  return utf8("openclaw/enrollment-challenge/v2\0" + canonicalize(request));
}

export async function verifyEnrollmentChallenge(
  request: ClientRecoveryRequest,
  gatewayKey: string,
  gatewaySignature: string,
  verifier: MlDsa87Verifier,
) {
  try {
    return (
      binary(gatewayKey, 2592) &&
      binary(gatewaySignature, 4627) &&
      (await verifier.verify(
        base64urlToBytes(gatewayKey),
        enrollmentChallengeBytes(request),
        base64urlToBytes(gatewaySignature),
      ))
    );
  } catch {
    return false;
  }
}

export async function deviceEnrollmentCode(request: ClientRecoveryRequest) {
  if (request.method !== "approval") {
    throw new Error("Expected device approval");
  }
  const { requestDigest } = await clientRecoveryEnrollmentForRequest(request);
  return formatDeviceEnrollmentCode(base64urlToBytes(requestDigest));
}
