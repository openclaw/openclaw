import { z } from "zod";
import type { SessionEntry } from "./types.js";

export const ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION = 2;
// Revision 3 certifies role-aware omissions without regenerating revision-2 text.
export const ACTIVITY_SUMMARY_FORMAT_REVISION = 3;

const ActivitySummarySchema = z.object({
  version: z.literal(1),
  formatRevision: z.number().int().positive().optional(),
  text: z.string().max(900),
  updatedAt: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  lifecycleRevision: z.string().optional(),
  generation: z.string().nullable(),
  maxSeq: z.number().int().nullable(),
  leafEntryId: z.string().nullable(),
  coveredMessages: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
  omittedContent: z.boolean(),
});
export type SessionActivitySummary = z.infer<typeof ActivitySummarySchema>;

/** Unknown versions remain reconstructible cache misses, including after downgrade. */
export function readSessionActivitySummary(
  entry: SessionEntry | undefined,
): SessionActivitySummary | undefined {
  const parsed = ActivitySummarySchema.safeParse(entry?.activitySummary);
  if (
    !parsed.success ||
    parsed.data.sessionId !== entry?.sessionId ||
    parsed.data.lifecycleRevision !== entry.lifecycleRevision ||
    parsed.data.coveredMessages > parsed.data.totalMessages
  ) {
    return undefined;
  }
  return parsed.data;
}

export function isSessionActivitySummaryCompatible(
  summary: SessionActivitySummary,
  source: {
    generation: string | null;
    totalMessages: number;
    isOnActivePath: (entryId: string) => boolean;
  },
): boolean {
  return (
    summary.generation === source.generation &&
    summary.coveredMessages <= source.totalMessages &&
    (!summary.leafEntryId || source.isOnActivePath(summary.leafEntryId))
  );
}

export function sameSessionActivitySummaryBinding(
  left: SessionActivitySummary | undefined,
  right: SessionActivitySummary | undefined,
): boolean {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.sessionId === right.sessionId &&
      left.lifecycleRevision === right.lifecycleRevision &&
      left.generation === right.generation &&
      left.maxSeq === right.maxSeq &&
      left.leafEntryId === right.leafEntryId &&
      left.coveredMessages === right.coveredMessages &&
      left.totalMessages === right.totalMessages,
    )
  );
}
