import type { SessionPerson } from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import type { SessionsListParams } from "../../../packages/gateway-protocol/src/schema/sessions-list.js";
import type { SessionObserverHealth } from "../../../packages/gateway-protocol/src/schema/sessions.js";

export type RuntimeSessionFacts = {
  key: string;
  sessionId: string;
  lifecycleRevision?: string;
  agentId: string;
  label?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
  run: "active" | "idle" | "failed";
  observerDigest?: {
    health: SessionObserverHealth;
    headline: string;
    assessment?: string;
    revision: number;
  };
  pullRequests: Array<{
    number: number;
    state: "open" | "draft" | "merged" | "closed";
    url?: string;
    title?: string;
  }>;
  pullRequestsUnavailable?: boolean;
  pullRequestsRateLimited?: true;
  archived: boolean;
  lastActivityAt: number;
};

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
