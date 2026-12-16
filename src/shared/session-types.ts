import type {
  AgentSummary,
  ModelChoice,
  SessionCreatedActor,
  SessionPerson,
  SessionOwnerSessionCount,
  SessionsAssignOwnerParams,
} from "../../packages/gateway-protocol/src/index.js";

export type GatewayAgentRuntime = NonNullable<AgentSummary["agentRuntime"]>;

export type GatewayThinkingLevelOption = NonNullable<AgentSummary["thinkingLevels"]>[number];

export type GatewayContextWindowOption = NonNullable<ModelChoice["contextWindows"]>[number];

export type GatewayAgentKind = NonNullable<AgentSummary["kind"]>;

export type SessionOwnerFacetIdentity = SessionsAssignOwnerParams["owner"] &
  Pick<SessionCreatedActor, "label" | "avatarUrl" | "identity">;

export type SessionBoardFace = "chat" | "dashboard";

export type GatewayAgentRow = Pick<
  AgentSummary,
  | "id"
  | "status"
  | "admissionRefusal"
  | "kind"
  | "name"
  | "description"
  | "recommendedPrompts"
  | "identity"
  | "workspace"
  | "workspaceGit"
  | "model"
  | "utilityModel"
  | "agentRuntime"
  | "thinkingLevels"
  | "thinkingOptions"
  | "thinkingDefault"
  | "defaultPermissionMode"
  | "newSessionPermissionMode"
>;

export type SessionActivityPulse = {
  since: number;
  until: number;
  buckets: number[];
  sessions: number;
  started?: number;
  running: number;
  people?: number;
};

export type SessionAgentActivity = {
  agentId: string;
  recent: { key: string; updatedAt: number; lastMessagePreview?: string };
  main?: { key: string; lastMessagePreview?: string };
  reply?: { key: string; text: string; timestamp: number };
  activeKeys?: string[];
};

export type SessionsListResultBase<TDefaults, TRow> = {
  ts: number;
  path: string;
  count: number;
  totalCount?: number;
  limitApplied?: number;
  offset?: number;
  nextOffset?: number | null;
  hasMore?: boolean;
  owners?: SessionOwnerFacetIdentity[];
  ownerSessionCounts?: SessionOwnerSessionCount[];
  unreadAgentIds?: string[];
  agentActivity?: SessionAgentActivity[];
  people?: SessionPerson[];
  peopleIncomplete?: boolean;
  peopleSessionCount?: number;
  activityExpiresAt?: number;
  activityPulse?: SessionActivityPulse;
  involvingProfileId?: string;
  defaults: TDefaults;
  sharedFacts?: Partial<TRow>[];
  rowsRevision?: string;
  rowsUnchanged?: true;
  rowsDelta?: { baseRevision: string; order: number[] };
  sessions: TRow[];
};

export type SessionsPatchResultBase<TEntry> = {
  ok: true;
  path: string;
  key: string;
  entry: TEntry;
};
