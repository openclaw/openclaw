import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { SessionVisibility } from "../../../packages/gateway-protocol/src/index.js";

const SessionRecipientAuthorityEpochSchema = z.string().uuid();

const NoticeTargetSchema = z
  .object({
    agentId: z.string().min(1),
    sessionKey: z.string().min(1),
    storePath: z.string().min(1),
    ownerType: z.string().min(1),
    ownerId: z.string().min(1),
  })
  .strict();
const NoticeOccurrenceSchema = z
  .object({ sessionId: z.string().min(1), lifecycleRevision: z.string().min(1) })
  .strict();
type NoticeEvidence = {
  noticeTarget?: z.infer<typeof NoticeTargetSchema>;
  noticeOccurrence?: z.infer<typeof NoticeOccurrenceSchema>;
  /** In memory only: the session proven ownerless when read. The durable row keeps its own copy. */
  ownerlessOccurrence?: { sessionId: string; lifecycleRevision?: string };
};
export type SessionRecipientAuthority = NoticeEvidence & {
  state: "bound";
  epoch: string;
  recoveryPrincipalId?: string;
};

export const SessionRecipientAuthoritySchema = z
  .object({
    state: z.literal("bound"),
    epoch: SessionRecipientAuthorityEpochSchema,
    recoveryPrincipalId: z.string().trim().min(1).max(512).optional(),
    noticeTarget: NoticeTargetSchema.optional(),
    noticeOccurrence: NoticeOccurrenceSchema.optional(),
  })
  .strict()
  .refine(
    ({ noticeTarget, noticeOccurrence }) => Boolean(noticeTarget) === Boolean(noticeOccurrence),
  );

const ContinuationRecipientAuthorityRecipientSchema = z
  .object({
    sessionKey: z.string().trim().min(1).max(4096),
    authority: SessionRecipientAuthoritySchema,
  })
  .strict();

export type ContinuationRecipientAuthorityBinding = (
  | { version: 1; selection: "pending"; fanoutMode: "tree" | "all" }
  | {
      version: 1;
      selection: "selected";
      recipients: { sessionKey: string; authority: SessionRecipientAuthority }[];
    }
) & { interruptionRequester?: SessionRecipientAuthority };

export const ContinuationRecipientAuthorityBindingSchema: z.ZodType<ContinuationRecipientAuthorityBinding> =
  z
    .discriminatedUnion("selection", [
      z
        .object({
          version: z.literal(1),
          selection: z.literal("pending"),
          fanoutMode: z.enum(["tree", "all"]),
          interruptionRequester: SessionRecipientAuthoritySchema.optional(),
        })
        .strict(),
      z
        .object({
          version: z.literal(1),
          selection: z.literal("selected"),
          recipients: z.array(ContinuationRecipientAuthorityRecipientSchema).max(10_000),
          interruptionRequester: SessionRecipientAuthoritySchema.optional(),
        })
        .strict(),
    ])
    .superRefine((binding, ctx) => {
      if (binding.selection !== "selected") {
        return;
      }
      const seen = new Set<string>();
      for (const [index, recipient] of binding.recipients.entries()) {
        if (seen.has(recipient.sessionKey)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["recipients", index, "sessionKey"],
            message: "duplicate continuation recipient authority session key",
          });
        }
        seen.add(recipient.sessionKey);
      }
    });

export type SessionRecipientAuthorityEpochState =
  | { state: "present"; epoch: string }
  | { state: "missing" }
  | { state: "malformed" };

/**
 * The durable row: `updatedAt` is the last epoch write (every advance, and the insert that first
 * creates the row), `createdAt` that first insert, so `updatedAt > createdAt` proves an advance.
 */
export type SessionRecipientAuthorityRecordState =
  | (NoticeEvidence & {
      state: "present";
      epoch: string;
      createdAt: number;
      updatedAt: number;
    })
  | { state: "missing" }
  | { state: "malformed" };

const SESSION_VISIBILITY_AUTHORITY_RANK = {
  draft: 0,
  "read-only": 1,
  suggest: 2,
  shared: 3,
} satisfies Record<SessionVisibility, number>;

export function createSessionRecipientAuthorityEpoch(): string {
  return crypto.randomUUID();
}

export function readSessionRecipientAuthorityEpoch(
  value: unknown,
): SessionRecipientAuthorityEpochState {
  if (value === undefined || value === null) {
    return { state: "missing" };
  }
  const parsed = SessionRecipientAuthorityEpochSchema.safeParse(value);
  return parsed.success ? { state: "present", epoch: parsed.data } : { state: "malformed" };
}

export function sessionRecipientAuthorityMatches(
  authority: SessionRecipientAuthority,
  current: SessionRecipientAuthorityEpochState & NoticeEvidence,
): boolean {
  if (current.state !== "present" || current.epoch !== authority.epoch) {
    return false;
  }
  if (authority.ownerlessOccurrence) {
    return isDeepStrictEqual(authority.ownerlessOccurrence, current.ownerlessOccurrence);
  }
  if (!authority.noticeTarget) {
    return !authority.noticeOccurrence;
  }
  return (
    isDeepStrictEqual(authority.noticeTarget, current.noticeTarget) &&
    authority.noticeOccurrence !== undefined &&
    authority.noticeOccurrence.lifecycleRevision === current.noticeOccurrence?.lifecycleRevision
  );
}

export function doesSessionVisibilityRestrictRecipientAuthority(
  previous: SessionVisibility,
  next: SessionVisibility,
): boolean {
  return SESSION_VISIBILITY_AUTHORITY_RANK[next] < SESSION_VISIBILITY_AUTHORITY_RANK[previous];
}
