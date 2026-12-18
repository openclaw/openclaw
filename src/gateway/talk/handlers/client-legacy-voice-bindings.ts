const LEGACY_VOICE_BINDING_TTL_MS = 6 * 60 * 60_000;

const legacyVoiceSessionByClient = new Map<string, { voiceSessionId: string; expiresAt: number }>();

function legacyVoiceBindingKey(connId: string, sessionKey: string): string {
  return `${connId}\0${sessionKey}`;
}

function pruneLegacyVoiceBindings(now: number): void {
  for (const [key, binding] of legacyVoiceSessionByClient) {
    if (binding.expiresAt <= now) {
      legacyVoiceSessionByClient.delete(key);
    }
  }
}

export function rememberLegacyVoiceBinding(params: {
  connId: string;
  sessionKey: string;
  voiceSessionId: string;
}): void {
  const now = Date.now();
  pruneLegacyVoiceBindings(now);
  legacyVoiceSessionByClient.set(legacyVoiceBindingKey(params.connId, params.sessionKey), {
    voiceSessionId: params.voiceSessionId,
    expiresAt: now + LEGACY_VOICE_BINDING_TTL_MS,
  });
}

export function readLegacyVoiceBinding(connId: string, sessionKey: string): string | undefined {
  pruneLegacyVoiceBindings(Date.now());
  return legacyVoiceSessionByClient.get(legacyVoiceBindingKey(connId, sessionKey))?.voiceSessionId;
}

export function forgetLegacyVoiceBinding(
  connId: string,
  sessionKey: string,
  voiceSessionId: string | undefined,
): void {
  const key = legacyVoiceBindingKey(connId, sessionKey);
  if (legacyVoiceSessionByClient.get(key)?.voiceSessionId === voiceSessionId) {
    legacyVoiceSessionByClient.delete(key);
  }
}
