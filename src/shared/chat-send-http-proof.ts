export const CHAT_SEND_HTTP_PATH = "/api/chat/send";

export const CHAT_REPLY_HTTP_PATH = "/api/chat/reply";

export type ChatSendHttpProof = {
  path: string;
  audience: string;
  deviceId: string;
  timestamp: number;
  nonce: string;
  sessionKey: string;
  idempotencyKey: string;
  bodySha256: string;
};

export function buildChatSendHttpProof(proof: ChatSendHttpProof): string {
  return JSON.stringify([
    "openclaw.chat.send.http.v1",
    "POST",
    proof.path,
    proof.audience,
    proof.deviceId,
    proof.timestamp,
    proof.nonce,
    proof.sessionKey,
    proof.idempotencyKey,
    proof.bodySha256,
  ]);
}
