type BuzzEventRevision = {
  createdAt: number;
  eventId: string;
};

export function isNewerBuzzRevision(
  candidate: BuzzEventRevision,
  current: BuzzEventRevision | undefined,
): boolean {
  return (
    !current ||
    candidate.createdAt > current.createdAt ||
    (candidate.createdAt === current.createdAt && candidate.eventId < current.eventId)
  );
}
