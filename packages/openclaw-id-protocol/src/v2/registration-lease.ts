import { base64urlToBytes, bytesToBase64url, utf8, type Bytes } from "../bytes.js";
import { canonicalize, type JsonValue } from "../jcs.js";
import type { ClawBinding } from "./binding.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import { checkPinnedBinding } from "./grant-publication.js";
import { digest } from "./ownership.js";

export type RegistrationLeaseOp = "acquire" | "renew" | "release";
export type RegistrationLeasePin = Readonly<{ binding: ClawBinding; bindingDigest: string }>;
export type RegistrationLeaseRequest = Readonly<{
  op: RegistrationLeaseOp;
  audience: string;
  challenge: string;
  holder: string | null;
}>;
type Sign = (message: Bytes) => Promise<Bytes>;

const HOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TEXT = 8192;

function message(body: JsonValue) {
  return utf8(`openclaw/registration-lease/v2\0${canonicalize(body)}`);
}

async function statement(pin: RegistrationLeasePin, request: Readonly<Record<string, unknown>>) {
  const binding = { ...pin.binding };
  const bindingDigest = digest(pin.bindingDigest);
  await checkPinnedBinding(binding, bindingDigest);
  const { op, audience, challenge, holder } = request;
  if (op !== "acquire" && op !== "renew" && op !== "release") {
    throw new Error("Invalid registration lease operation");
  }
  if (typeof audience !== "string" || !audience.length || audience.length > 256) {
    throw new Error("Invalid registration lease audience");
  }
  if (typeof challenge !== "string") {
    throw new Error("Invalid registration lease challenge");
  }
  digest(challenge);
  if (op === "acquire" ? holder !== null : typeof holder !== "string" || !HOLDER.test(holder)) {
    throw new Error("Invalid registration lease holder");
  }
  const checkedOp: RegistrationLeaseOp = op;
  const checkedHolder: string | null = typeof holder === "string" ? holder : null;
  return {
    body: {
      v: 2,
      kind: "registration-lease",
      op: checkedOp,
      clawId: binding.clawId,
      bindingDigest,
      audience,
      challenge,
      holder: checkedHolder,
    },
    gatewayKey: binding.gatewayKey,
  };
}

/** Signed by the pinned Gateway key. Discovery verifies the exact pin, audience and its own challenge. */
export async function signRegistrationLease(
  pin: RegistrationLeasePin,
  request: RegistrationLeaseRequest,
  sign: Sign,
) {
  const { body } = await statement(pin, request);
  const signature = await sign(message(body));
  if (signature.length !== 4627) {
    throw new Error("Invalid Gateway signature");
  }
  return canonicalize({ ...body, signature: bytesToBase64url(signature) });
}

export async function verifyRegistrationLease(
  pin: RegistrationLeasePin,
  text: string,
  verifier: MlDsa87Verifier,
): Promise<RegistrationLeaseRequest | null> {
  try {
    if (typeof text !== "string" || text.length > MAX_TEXT) {
      return null;
    }
    const input: unknown = JSON.parse(text);
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    if (Object.keys(input).length !== 9) {
      return null;
    }
    const fields: Readonly<Record<string, unknown>> = { ...input };
    const { body, gatewayKey } = await statement(pin, fields);
    const signature = fields.signature;
    if (
      typeof signature !== "string" ||
      signature.length !== 6170 ||
      text !== canonicalize({ ...body, signature }) ||
      !(await verifier.verify(
        base64urlToBytes(gatewayKey),
        message(body),
        base64urlToBytes(signature),
      ))
    ) {
      return null;
    }
    return Object.freeze({
      op: body.op,
      audience: body.audience,
      challenge: body.challenge,
      holder: body.holder,
    });
  } catch {
    return null;
  }
}
