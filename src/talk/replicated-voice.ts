const REPLICATED_VOICE_ID_RE = /^(?:voice|voicekey)_[A-Za-z0-9_+/=-]+$/;

export const REPLICATED_VOICE_FIELDS = ["voice", "speakerVoice", "speakerVoiceId"] as const;

export function isReplicatedVoiceId(value: unknown): value is string {
  return typeof value === "string" && REPLICATED_VOICE_ID_RE.test(value.trim());
}

export function stripReplicatedVoiceAliases<T extends object>(config: T): T {
  const source = config as Record<string, unknown>;
  let sanitized: Record<string, unknown> | undefined;
  for (const field of REPLICATED_VOICE_FIELDS) {
    if (isReplicatedVoiceId(source[field])) {
      sanitized ??= { ...source };
      delete sanitized[field];
    }
  }
  return (sanitized ?? config) as T;
}
