export const OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER = "openclaw" as const;

export function isTranscriptArtifactProvider(provider: unknown): boolean {
  return provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER;
}
