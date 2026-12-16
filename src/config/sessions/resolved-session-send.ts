import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type ResolvedSessionSendInput = {
  target: { sessionKey: string; sessionId: string };
  message: string;
  idempotencyKey: string;
};

export function prepareResolvedSessionSend(input: ResolvedSessionSendInput) {
  const { sessionKey, sessionId } = input?.target ?? {};
  const requestId = input?.idempotencyKey;
  if (
    typeof sessionKey !== "string" ||
    !sessionKey.trim() ||
    typeof sessionId !== "string" ||
    !sessionId.trim() ||
    typeof requestId !== "string" ||
    !requestId.trim() ||
    typeof input?.message !== "string"
  ) {
    return undefined;
  }
  return {
    params: {
      sessionKey,
      sessionId,
      expectedSessionId: sessionId,
      message: input.message,
      idempotencyKey: requestId,
    },
    acknowledged(payload: unknown): boolean {
      return (
        isRecord(payload) &&
        payload.runId === requestId &&
        (payload.status === "started" || payload.status === "in_flight")
      );
    },
  };
}
