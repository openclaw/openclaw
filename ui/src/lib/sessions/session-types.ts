import type { GatewaySessionMessageSubscription } from "@openclaw/gateway-client/browser";
import type {
  PreservedSessionWorktree,
  SessionsDeleteResult,
  SessionsListParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { SchemaContract } from "../../../../packages/gateway-protocol/src/schema-contract.js";
import type { GatewayBrowserClient, GatewayEventFrame, GatewayHelloOk } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type {
  ApplicationGateway,
  ApplicationGatewayPhase,
  ApplicationGatewaySnapshot,
} from "../../app/gateway.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import type { GatewayConnectionScope } from "../gateway-connection-lifecycle.ts";
import type { SessionGroupSettings } from "./custom-groups.ts";
import type { GitHubPublicationPresentationBinding } from "./github-publication-owner.ts";
import type { SessionArchivedFilter } from "./navigation.ts";
import type { SessionChangedRowResult } from "./session-row-reconcile.ts";

export type SessionState = {
  result: SessionsListResult | null;
  resultCached?: boolean;
  agentId: string | null;
  modelOverrides: Readonly<Record<string, string | null>>;
  loading: boolean;
  error: string | null;
  startupPending?: boolean;
  deletedSessions: readonly { key: string; agentId?: string; retireBeforeRevision: number }[];
  groups: readonly string[];
  groupSettings: readonly SessionGroupSettings[];
  sectionOrder: readonly string[];
};

export type SessionGroupMutationResult = "completed" | "stale";
export type SessionGroupDefaultsStatus = "idle" | "loading" | "ready" | "unavailable";

export type SessionListOptions = SchemaContract<
  Omit<
    SessionsListParams,
    | "source"
    | "activityPulseBoundaries"
    | "activeOnly"
    | "snoozedOnly"
    | "requireLastInteraction"
    | "sortBy"
    | "includeActivitySummary"
    | "label"
    | "projectId"
    | "workspaceDir"
    | "pinned"
    | "creatorId"
    | "profileRelation"
    | "involvingProfileId"
    | "includePeople"
    | "archived"
  >
> & {
  source?: SessionsListParams["source"];
  backgroundOnly?: boolean;
  pageSize?: number;
  archivedFilter?: SessionArchivedFilter;
  append?: boolean;
};

export type SessionRefreshOptions = SessionListOptions & {
  force?: boolean;
  backgroundHydrate?: boolean;
};

export type SessionRefreshOutcome =
  | { status: "refreshed" | "stale" }
  | { status: "failed"; error: string };

export type SessionListScope = Readonly<Omit<SessionListOptions, "offset" | "append">>;

export type SessionListSnapshot = Pick<
  SessionState,
  "result" | "agentId" | "loading" | "error" | "startupPending"
> & {
  readSucceeded?: boolean;
  retryableError?: boolean;
  pagination?: Pick<SessionsListResult, "totalCount" | "hasMore" | "nextOffset"> & {
    prefixSampledAt?: number;
    count: number;
  };
};

export type SessionRowTarget = Readonly<{ key: string; agentId: string }>;

export type SessionRowObservation = {
  readonly row: GatewaySessionRow | null;
  readonly sessionId: string | null;
  readonly hasObserved: boolean;
  isCurrent: () => boolean;
  captureReconcile: (
    request?: Promise<unknown>,
  ) => (
    row: GatewaySessionRow | null | undefined,
    displayedId?: string | null,
  ) => { status: "current"; row: GatewaySessionRow | null } | { status: "retired" };
  dispose: () => void;
};

export type SessionRowEventListener = (
  event: GatewayEventFrame,
  result: SessionChangedRowResult & { generationRejected?: true },
) => void;

export type SessionRowListener = (
  row: GatewaySessionRow | null,
  notification?: { eventPending: true },
) => void;

export type SessionDeleteOptions = {
  agentId?: string;
  deleteTranscript?: boolean;
  expectedSessionId?: string;
  archivedOnly?: boolean;
};

export type SessionDeleteTarget = SessionDeleteOptions & {
  key: string;
};

export type SessionDeleteOutcome = Pick<SessionsDeleteResult, "deleted" | "worktreePreserved"> & {
  queued?: true;
};

export type SessionDeleteBatchResult = {
  deleted: string[];
  queued?: string[];
  errors: { target: SessionDeleteTarget; error: unknown }[];
  preservedWorktrees: PreservedSessionWorktree[];
};

export type SessionCompactResult = {
  ok?: boolean;
  compacted?: boolean;
  reason?: string;
  result?: { tokensBefore?: number; tokensAfter?: number; details?: { pending?: boolean } };
};

export type SessionResetOptions = {
  agentId?: string | null;
};

export type SessionResetResult = "completed" | "not-started" | "uncertain";

export type SessionGateway = {
  defer?: ApplicationGateway["defer"];
  readonly connection?: { readonly gatewayUrl: string; readonly token?: string };
  readonly connectionRevision?: number;
  readonly snapshot: {
    client: GatewayBrowserClient | null;
    phase: ApplicationGatewayPhase;
    deferredIntentCount?: number;
    deferredIntentDraining?: boolean;
    restartPending?: boolean;
    suspensionPhase?: ApplicationGatewaySnapshot["suspensionPhase"];
    hello: GatewayHelloOk | null;
    assistantAgentId?: string | null;
    sessionKey?: string;
    selfUser?: AuthenticatedUser | null;
  };
  subscribe: (listener: (snapshot: SessionGateway["snapshot"]) => void) => () => void;
  subscribeEvents: (listener: (event: GatewayEventFrame) => void) => () => void;
};

export type SessionRequestClient = Pick<GatewayBrowserClient, "request">;

export type SessionConnectionScope = GatewayConnectionScope;

export type SessionConnectionOwner = {
  capture: () => SessionConnectionScope | null;
  isCurrent: (scope: SessionConnectionScope) => boolean;
};

export type SessionCreateReconciliation = "blocking" | "background";

export type SessionMessageSubscription = GatewaySessionMessageSubscription;
export type SessionArchiveVisibility = "pending" | "archived";

export type GitHubPublicationBinding = GitHubPublicationPresentationBinding & {
  matches: (row: GatewaySessionRow) => boolean;
};
