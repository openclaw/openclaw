import type { WorkboardSessionFacts } from "@openclaw/workboard-contract";
import type { SessionPerson } from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import type { SessionsListParams } from "../../../packages/gateway-protocol/src/schema/sessions-list.js";

/** Bounded, current session facts for trusted background plugin classifiers. */
export type RuntimeSessionFacts = WorkboardSessionFacts;

export type RuntimeSessionFactsResult = {
  sessions: RuntimeSessionFacts[];
  warnings?: string[];
  confirmedAbsentSessionKeys?: readonly string[];
};

export type RuntimeSessionFactsSelection = Pick<
  SessionsListParams,
  | "configuredAgentsOnly"
  | "includeGlobal"
  | "includeUnknown"
  | "excludeDock"
  | "excludeSubagents"
  | "excludeCron"
  | "excludeSystem"
  | "archived"
  | "sortBy"
  | "activeMinutes"
  | "agentId"
  | "group"
  | "projectId"
  | "involvingMe"
  | "involvingProfileId"
  | "includePeople"
> & { sessionKeys?: readonly string[]; titleContains?: string };

export type RuntimeSessionFactsSelectionResult = {
  scope: string | undefined;
  revision: string;
  sessions: Array<
    RuntimeSessionFacts & {
      isMain?: boolean;
      unavailable?: string;
      pullRequestsStale?: true;
    }
  >;
  people?: SessionPerson[];
  activityExpiresAt?: number;
  retryAt?: number;
  missingSessionKeys?: readonly string[];
};
