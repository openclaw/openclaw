import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DatabaseFileIdentity } from "../infra/sqlite-worker-identity.js";
import type { SessionOwnerFacetIdentity } from "../shared/session-types.js";

export type SessionListPageInput = {
  kind: "session-list-page";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  expectedIdentity: DatabaseFileIdentity;
  opts: SessionsListParams;
  now: number;
  rowAgentId: string;
  config: Pick<OpenClawConfig, "agents" | "acp" | "session" | "gateway">;
  profiles: Array<
    [string, { kind: "resolved"; profileId: string; label?: string; avatarUrl: string }]
  >;
  ownerAgentIds: string[];
  configuredAgentIds?: string[];
  viewer?: { creatorIds: string[]; sessionCap?: "write" | "suggest" | "view" | "invited" | "none" };
  viewerProfileId?: string;
  ownerFirstActorId?: string;
  personalPins?: Array<[string, number]> | null;
  excludeKeys: string[];
  pageEnd: number;
  ownerLimit: number;
};

export type SessionListPageEntry = [key: string, entry: SessionEntry, agentId: string];

export type SessionListPageResult = {
  kind: "session-list-page";
  entries: SessionListPageEntry[];
  ownerEntries: SessionListPageEntry[];
  totalCount: number;
  ownerFacet: SessionOwnerFacetIdentity[];
  activityExpiresAt?: number;
  sentinels: string[];
};
