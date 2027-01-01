import type { SessionCatalogPullRequestSummary } from "../../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { BootRecord } from "../../app/boot-record.ts";
import type { ConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import type { BootRoster } from "./session-boot-roster.ts";
import type { createSessionDeletions } from "./session-deletions.ts";
import type { createSessionGitHubPublication } from "./session-github-publication.ts";
import type { createSessionGroupCatalog } from "./session-group-catalog.ts";
import type { createSessionMutations } from "./session-mutations.ts";
import type { createSessionPermissionProjection } from "./session-permission-projection.ts";
import type { createSessionReconciliation } from "./session-reconciliation.ts";
import type { createSessionRosterRefresh } from "./session-roster-refresh.ts";
import type { SessionRunTerminal } from "./session-run-terminal.ts";
import type { createSessionScopedOperations } from "./session-scoped-operations.ts";
import type { createSessionThinkingClaims } from "./session-thinking-claims.ts";
import type {
  SessionConnectionScope,
  SessionRefreshOutcome,
  SessionRowTarget,
  SessionState,
} from "./session-types.ts";

export type * from "./session-types.ts";

export type SessionCacheOptions = {
  initialRosterVisible?: boolean;
  bootRecord?: BootRecord | null;
  connectionBootstrap?: ConnectionBootstrapCoordinator;
};

export function createSessionState(
  bootRecord?: Pick<BootRecord, "groups" | "sectionOrder"> | null,
): SessionState {
  return {
    result: null,
    agentId: null,
    modelOverrides: {},
    loading: false,
    error: null,
    deletedSessions: [],
    groups: bootRecord?.groups.map((group) => group.name) ?? [],
    groupSettings: bootRecord?.groups ?? [],
    sectionOrder: bootRecord?.sectionOrder ?? [],
  };
}

type SessionRoster = ReturnType<typeof createSessionRosterRefresh>;
type SessionGroups = ReturnType<typeof createSessionGroupCatalog>;
type SessionGroupMethod =
  | "load"
  | "status"
  | "invalidate"
  | "create"
  | "put"
  | "rename"
  | "update"
  | "delete";

export type SessionCapability = Pick<
  ReturnType<typeof createSessionMutations>,
  | "create"
  | "createResult"
  | "patch"
  | "patchMany"
  | "acknowledgeHiddenRuns"
  | "archiveVisibility"
  | "beginArchive"
  | "setInvolvement"
  | "assignOwner"
  | "isModelPatchPending"
  | "retireModelOverride"
  | "settingsPreview"
  | "sidebarRootPreview"
  | "patchRowLocal"
  | "isPreparedWorkSession"
  | "reset"
> &
  Omit<ReturnType<typeof createSessionScopedOperations>, "retireConnection" | "dispose"> &
  Pick<
    SessionRoster,
    | "list"
    | "listSnapshot"
    | "setNavigationRosterVisible"
    | "setBackgroundLists"
    | "subscribeList"
    | "observeList"
    | "refreshList"
    | "wakeList"
    | "refresh"
    | "refreshReplacement"
  > &
  Pick<ReturnType<typeof createSessionReconciliation>, "observeRow" | "captureReconcile"> &
  Pick<ReturnType<typeof createSessionDeletions>, "delete" | "deleteMany" | "deletionState"> & {
    [K in SessionGroupMethod as `groups${Capitalize<K>}`]: SessionGroups[K];
  } & {
    readonly githubPublication: Pick<ReturnType<typeof createSessionGitHubPublication>, "attach">;
    readonly state: SessionState;
    readonly pendingSectionOrder?: readonly string[];
    readonly eventSubscriptionError: string | null;
    readonly canonicalListError: string | null;
    readonly revision: number;
    /**
     * Moves, by value, when a per-row fact kept outside the rows changes: a pull request
     * summary, the prepared-work flag, archive or deletion state, or a pending move to the
     * sidebar roots. Several changes before one read move it once.
     */
    readonly sidebarFactsRevision: number;
    readonly presentation: Pick<SessionState, "result" | "agentId" | "resultCached"> & {
      profileId?: string | null;
    };
    readonly canonicalListRevision: number;
    rowRevision: (row: GatewaySessionRow) => number;
    canReadOffline: (target: SessionRowTarget, sessionId: string, revision: number) => boolean;
    readonly canonicalListReady: boolean;
    readonly cachedRoutingDefaults?: {
      readonly mainKey: string;
      readonly scope: "per-sender" | "global";
    };
    whenCachedRosterSettled: () => Promise<void>;
    captureBootRoster: () => BootRoster | null;
    captureConnectionScope: () => SessionConnectionScope | null;
    isConnectionScopeCurrent: (scope: SessionConnectionScope) => boolean;
    describe: SessionRoster["observations"]["descriptions"]["describe"];
    reconcile: ReturnType<ReturnType<typeof createSessionReconciliation>["captureReconcile"]>;
    inheritRow: (
      row: GatewaySessionRow,
      previous: GatewaySessionRow | undefined,
      donor?: GatewaySessionRow,
    ) => GatewaySessionRow;
    projectRows: SessionRoster["observations"]["projectRows"];
    isRunVisuallyActive: (row: GatewaySessionRow) => boolean;
    reconcileRunTerminal: (terminal: SessionRunTerminal) => boolean;
    invalidate: () => void;
    reconcileMutation: (agentId?: string | null) => Promise<SessionRefreshOutcome>;
    capturePermissionObservation: ReturnType<typeof createSessionPermissionProjection>["capture"];
    think: ReturnType<typeof createSessionThinkingClaims>["get"];
    pullRequestSummary: (key: string) => SessionCatalogPullRequestSummary | undefined;
    capturePullRequestEpoch: (key: string) => object;
    setPullRequestSummary: (
      key: string,
      summary: SessionCatalogPullRequestSummary | undefined,
      epoch?: object,
    ) => void;
    subscribeCreated: (listener: (key: string) => void) => () => void;
    subscribe: (listener: (state: SessionState) => void) => () => void;
    dispose: () => void;
  };
