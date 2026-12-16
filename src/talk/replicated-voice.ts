const REPLICATED_VOICE_ID_RE = /^(?:voice|voicekey)_[A-Za-z0-9_+/=-]+$/;

export const REPLICATED_VOICE_FIELDS = ["voice", "speakerVoice", "speakerVoiceId"] as const;

export type ReplicatedVoiceOwnership = {
  providerId?: string;
  providerVoices?: readonly string[];
};

export function isReplicatedVoiceId(value: unknown): value is string {
  return typeof value === "string" && REPLICATED_VOICE_ID_RE.test(value.trim());
}

export function providerOwnsVoice(
  voice: string,
  ownership: ReplicatedVoiceOwnership | undefined,
): boolean {
  const trimmed = voice.trim();
  if (!trimmed) {
    return false;
  }
  return (
    ownership?.providerVoices?.some(
      (candidate) => typeof candidate === "string" && candidate.trim() === trimmed,
    ) ?? false
  );
}

export function stripReplicatedVoiceAliases<T extends object>(
  config: T,
  ownership?: ReplicatedVoiceOwnership,
): T {
  const source = config as Record<string, unknown>;
  let sanitized: Record<string, unknown> | undefined;
  for (const field of REPLICATED_VOICE_FIELDS) {
    const value = source[field];
    if (isReplicatedVoiceId(value) && !providerOwnsVoice(value.trim(), ownership)) {
      sanitized ??= { ...source };
      delete sanitized[field];
    }
  }
  return (sanitized ?? config) as T;
}
