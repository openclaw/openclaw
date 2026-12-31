export function sessionParams(message: string, sessionKey: string, idempotencyKey: string) {
  return { message, sessionKey, idempotencyKey };
}

export function addressedSessionParams(
  message: string,
  agentId: string,
  sessionKey: string,
  idempotencyKey: string,
) {
  return { message, agentId, sessionKey, idempotencyKey };
}

export function telegramFollowupParams(
  message: string,
  registration: { idempotencyKey: string; handoffId: string },
) {
  return {
    message,
    sessionKey: "agent:main:telegram:direct:123",
    channel: "telegram",
    idempotencyKey: registration.idempotencyKey,
    internalRuntimeHandoffId: registration.handoffId,
  };
}
