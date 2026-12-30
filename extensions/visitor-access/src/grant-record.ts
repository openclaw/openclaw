import { z } from "zod";
import { visitorTargetKey, type VisitorTarget } from "./cloudflare.js";

export type VisitorInviter = { profileId: string; label?: string };

export function knownVisitorKeys(
  targets: readonly VisitorTarget[],
  entries: readonly { key: string }[],
) {
  return new Set([...targets.map(visitorTargetKey), ...entries.map((entry) => entry.key)]);
}

export type VisitorInvitationContext = {
  invitedVia?: string;
  invitedBy?: VisitorInviter;
  signInUrl?: string;
  assertCurrent: () => void;
};

type VisitorOnboardingState = "pending" | "ready" | "failed";

export type VisitorOnboarding = {
  state: VisitorOnboardingState;
  welcomeSessionKey?: string;
  welcomeSessionId?: string;
  error?: string;
  updatedAt: number;
};

export type VisitorGrant = ({ email: string } | { githubAccountId: number }) & {
  grantId?: string;
  githubLogin?: string;
  invitedVia?: string;
  invitedBy?: VisitorInviter;
  note?: string;
  onboarding?: VisitorOnboarding;
  createdAt: number;
  expiresAt: number | null;
};

export type ActiveVisitorInvitation = VisitorGrant & { grantId: string };

export type VisitorOnboardingUpdate =
  | { applied: true; onboarding: VisitorOnboarding }
  | { applied: false; reason: "inactive" }
  | { applied: false; reason: "conflict"; onboarding?: VisitorOnboarding };

export type VisitorOnboardingCompareAndSet = {
  grantId: string;
  expected: Pick<VisitorOnboarding, "state" | "updatedAt"> | null;
  next: Omit<VisitorOnboarding, "updatedAt">;
  assertCurrent?: () => void;
};

export const VISITOR_NOTE_MAX_CHARS = 1000;
const INVITER_LABEL_MAX_CHARS = 200;
const ONBOARDING_ERROR_MAX_CHARS = 500;

export const visitorNoteSchema = z.string().max(VISITOR_NOTE_MAX_CHARS);

export type VisitorIdentity = { emails: readonly string[]; githubAccountIds?: readonly number[] };

export function visitorIdentityKeys({ emails, githubAccountIds = [] }: VisitorIdentity): string[] {
  return [
    ...emails.map((email) => email.trim().toLowerCase()),
    ...githubAccountIds.map(visitorTargetKey),
  ];
}

export function visitorGrantTarget(grant: VisitorGrant): VisitorTarget {
  return "email" in grant ? grant.email : grant.githubAccountId;
}

export function invitationMetadata(
  previous: VisitorGrant | undefined,
  supplied: { invitedBy?: VisitorInviter; note?: string },
  now: number,
): Pick<VisitorGrant, "invitedBy" | "note" | "onboarding"> {
  const { invitedBy } = supplied;
  const inviter = invitedBy
    ? {
        profileId: invitedBy.profileId,
        ...(invitedBy.label ? { label: invitedBy.label.slice(0, INVITER_LABEL_MAX_CHARS) } : {}),
      }
    : previous?.invitedBy;
  const note = supplied.note ?? previous?.note;
  const onboarding = previous ? previous.onboarding : { state: "pending" as const, updatedAt: now };
  return {
    ...(inviter ? { invitedBy: inviter } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(onboarding ? { onboarding } : {}),
  };
}

export function compareAndSetGrantOnboarding(
  current: VisitorGrant,
  { expected, next }: Pick<VisitorOnboardingCompareAndSet, "expected" | "next">,
  now: number,
): VisitorOnboardingUpdate {
  const recorded = current.onboarding;
  if (
    expected === null
      ? recorded !== undefined
      : recorded?.state !== expected.state || recorded.updatedAt !== expected.updatedAt
  ) {
    return { applied: false, reason: "conflict", ...(recorded ? { onboarding: recorded } : {}) };
  }
  const { state, welcomeSessionKey, welcomeSessionId, error } = next;
  return {
    applied: true,
    onboarding: {
      state,
      ...(welcomeSessionKey ? { welcomeSessionKey } : {}),
      ...(welcomeSessionId ? { welcomeSessionId } : {}),
      ...(error ? { error: error.slice(0, ONBOARDING_ERROR_MAX_CHARS) } : {}),
      updatedAt: Math.max(now, (recorded?.updatedAt ?? -1) + 1),
    },
  };
}
