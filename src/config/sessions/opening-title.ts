/** Only the opening writer grants a correction. A claimed or settled title has zero remaining. */
export type OpeningTitle = {
  remaining: 0 | 1 | 2;
  kind?: "thread";
  lastMessageId?: string;
  openingSourceHash?: string;
};

/** Thread ingress must keep presenting the local name, not rebuild it from the room. */
export function settledOpeningTitle(opening: OpeningTitle | undefined): OpeningTitle | undefined {
  return opening?.kind === "thread" ? { kind: "thread", remaining: 0 } : undefined;
}
