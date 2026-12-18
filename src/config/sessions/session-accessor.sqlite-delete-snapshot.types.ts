export type SessionStateDeleteSnapshot = {
  acpParentStreamEventCount: number;
  coldArchiveSha256?: string | null;
  generation: string | null;
  lastSeq: number | null;
  sessionKey: string | null;
  sessionUpdatedAt: number | null;
  trajectoryLogRevision?: string;
  trajectoryLastSeq: number | null;
  transcriptUpdatedAt: number | null;
};
