import type { SessionParticipantIdentity } from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import type { SessionMemberPermissionLevel } from "../../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import type { SessionEntry } from "./types.js";

export type { SessionMember } from "../../../packages/gateway-protocol/src/schema/sessions-sharing.js";

export type SessionParticipantProjection = Pick<SessionEntry, "participants" | "participantCount">;

export type SessionMembershipFact = readonly [
  sessionKey: string,
  category: string | null,
  membership: readonly string[],
  participants: SessionParticipantProjection,
  sessionId: string | null,
  access?: Readonly<Record<string, SessionMemberPermissionLevel>>,
];

export type SessionMembershipSeed = {
  writeToken: string;
  entries: readonly (readonly [sessionKey: string, category: string | null, sessionId: string])[];
  unseededKeys: readonly string[];
};

export type SessionMembershipFacts = {
  kind: "session-membership-facts";
  identity?: string;
  birthtime?: string;
  facts: SessionMembershipFact[];
};

export type SessionParticipantRecord = {
  identity: SessionParticipantIdentity;
  contributionCount: number;
  firstPromptedAt: number | null;
  lastPromptedAt: number | null;
};
