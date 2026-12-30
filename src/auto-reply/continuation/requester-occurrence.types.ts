// Continuation (karmaterminal): import-free leaf, so shared types never pull the session stores in.

/** A session without a lifecycleRevision is only bound while it is proven ownerless. */
export type RequesterOccurrence = {
  sessionId: string;
  lifecycleRevision?: string;
  /** The session had no owner when captured; an owner appearing later voids the binding. */
  ownerAbsent?: true;
};

/** `ownerAbsent` comes from the stored row; without it the owner is unknown, never absent. */
export type RequesterOccurrenceEntry = {
  sessionId?: string;
  lifecycleRevision?: string;
  ownerAbsent?: boolean;
};
