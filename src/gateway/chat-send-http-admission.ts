import type { IncomingHttpHeaders } from "node:http";
import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";
import { CHAT_SEND_HTTP_PATH } from "../shared/chat-send-http-proof.js";
import { createChatSendHttpProofVerifier } from "./chat-send-http-proof.js";
export { CHAT_SEND_HTTP_PATH };

/** Authenticate the request bytes against the device identified by Gateway token auth. */
export function createChatSendHttpAdmission() {
  const verify = createChatSendHttpProofVerifier();
  return (input: {
    headers: IncomingHttpHeaders;
    path?: string;
    audience: string;
    device: Readonly<PairedDeviceTokenIdentity> | undefined;
    registeredPublicKey: string;
    sessionKey: string;
    idempotencyKey: string;
    rawBody: Uint8Array;
  }): boolean => {
    const timestamp = input.headers["x-openclaw-device-timestamp"];
    const nonce = input.headers["x-openclaw-device-nonce"];
    const signature = input.headers["x-openclaw-device-signature"];
    if (
      !input.device ||
      typeof timestamp !== "string" ||
      !/^[0-9]{1,16}$/u.test(timestamp) ||
      typeof nonce !== "string" ||
      typeof signature !== "string"
    ) {
      return false;
    }
    return verify({
      path: input.path ?? CHAT_SEND_HTTP_PATH,
      audience: input.audience,
      deviceId: input.device.deviceId,
      registeredPublicKey: input.registeredPublicKey,
      timestamp: Number(timestamp),
      nonce,
      sessionKey: input.sessionKey,
      idempotencyKey: input.idempotencyKey,
      body: input.rawBody,
      signature,
    });
  };
}
