import { base64urlToBytes, bytesToBase64url, bytesToHex, equalBytes, utf8 } from "../bytes.js";
import { hmacSha256, sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import { isIrohEndpointKey, type IrohEndpointKey } from "../keys.js";
import type { NodeDescription } from "../statements/types.js";
import { isMemberRole, isNodeDescription } from "../statements/validate.js";
import {
  verifyBrowserDeviceProof,
  type BrowserDeviceContext,
  type BrowserDeviceKeys,
  type MlDsa87Verifier,
} from "./browser-device.js";
import { formatDeviceEnrollmentCode } from "./device-code.js";

export type JoinTarget =
  | { role: "member"; accountId: string; label: string }
  | { role: "node"; description: NodeDescription };
export type JoinRequest = {
  clawId: string;
  generation: string;
  bindingDigest: string;
  inviteId: string;
  peerKey: IrohEndpointKey;
  keys: BrowserDeviceKeys;
  target: JoinTarget;
};
export type JoinProof = { request: JoinRequest; device: BrowserDeviceKeys; proof: string };
function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
function text(input: unknown): input is string {
  return typeof input === "string" && Boolean(input.trim()) && input.length <= 256;
}
function binary(value: unknown, size = 32): value is string {
  return (
    typeof value === "string" &&
    value.length === Math.ceil((size * 4) / 3) &&
    base64urlToBytes(value).length === size
  );
}
function valid(input: unknown): input is JoinRequest {
  if (!record(input) || Object.keys(input).length !== 7) {
    return false;
  }
  const { clawId, generation, bindingDigest, inviteId, peerKey, keys, target } = input;
  if (
    !text(clawId) ||
    !text(generation) ||
    !text(inviteId) ||
    !binary(bindingDigest) ||
    !isIrohEndpointKey(peerKey) ||
    !record(keys) ||
    Object.keys(keys).length !== 2 ||
    !binary(keys.ed25519) ||
    !binary(keys.mlDsa87, 2592) ||
    `iroh:${bytesToHex(base64urlToBytes(keys.ed25519))}` === peerKey ||
    !record(target)
  ) {
    return false;
  }
  return target.role === "node"
    ? Object.keys(target).length === 2 && isNodeDescription(target.description)
    : target.role === "member" &&
        Object.keys(target).length === 3 &&
        text(target.label) &&
        text(target.accountId);
}
export function joinSigningContext(request: JoinRequest): BrowserDeviceContext {
  if (!valid(request)) {
    throw new Error("Invalid OpenClaw ID join request");
  }
  return {
    clawId: request.clawId,
    generation: request.generation,
    role: request.target.role,
    purpose: "enroll",
    payload: utf8("openclaw/join/v2\0" + canonicalize(request)),
  };
}
export async function proveJoin(
  input: JoinRequest,
  secret: string,
  sign: (context: BrowserDeviceContext) => Promise<BrowserDeviceKeys>,
): Promise<JoinProof> {
  if (!binary(secret)) {
    throw new Error("Invalid invitation secret");
  }
  const request = structuredClone(input);
  const context = joinSigningContext(request);
  const proof = bytesToBase64url(await hmacSha256(base64urlToBytes(secret), context.payload));
  return { request, device: await sign(context), proof };
}
export async function verifyJoin(input: unknown, verifier: MlDsa87Verifier, secret?: string) {
  try {
    if (
      !record(input) ||
      Object.keys(input).length !== 3 ||
      !valid(input.request) ||
      !binary(input.proof)
    ) {
      return false;
    }
    const { request, device, proof } = structuredClone(input);
    if (!valid(request) || typeof proof !== "string") {
      return false;
    }
    const context = joinSigningContext(request);
    if (
      secret !== undefined &&
      (!binary(secret) ||
        !equalBytes(
          base64urlToBytes(proof),
          await hmacSha256(base64urlToBytes(secret), context.payload),
        ))
    ) {
      return false;
    }
    return await verifyBrowserDeviceProof(request.keys, context, device, verifier);
  } catch {
    return false;
  }
}
export async function joinCode(request: JoinRequest) {
  return formatDeviceEnrollmentCode(await sha256(joinSigningContext(request).payload));
}
export async function memberScopeDigest(role: string) {
  if (!isMemberRole(role)) {
    throw new Error("Invalid OpenClaw ID member role");
  }
  return bytesToBase64url(
    await sha256(utf8("openclaw/member-scope/v2\0" + canonicalize({ role }))),
  );
}
export async function nodeKeyId(keys: BrowserDeviceKeys) {
  if (!binary(keys.ed25519) || !binary(keys.mlDsa87, 2592) || Object.keys(keys).length !== 2) {
    throw new Error("Invalid node signing keys");
  }
  return bytesToBase64url(
    await sha256(
      utf8("openclaw/node-key/v2\0" + canonicalize({ profile: "Ed25519+ML-DSA-87", keys })),
    ),
  );
}
export async function nodeScopeDigest(description: NodeDescription) {
  if (!isNodeDescription(description)) {
    throw new Error("Invalid node description");
  }
  return bytesToBase64url(
    await sha256(utf8("openclaw/node-scope/v2\0" + canonicalize(description))),
  );
}
