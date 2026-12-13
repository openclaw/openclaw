import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { findOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { SessionEntryMaintenanceAgeChange } from "./session-accessor.sqlite-maintenance-age.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import { projectSessionSharingDelivery } from "./session-entry-provenance.js";
import type { SessionMembershipFact } from "./session-membership-facts.types.js";
import type { SessionTranscriptWatermark } from "./session-transcript-context-version.types.js";
import type { SessionMaintenancePreservationPlan } from "./store-maintenance-preserve-snapshot.types.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

export type SessionEntryCacheDatabase = Pick<OpenClawAgentDatabase, "agentId" | "db">;

export type SessionEntryCacheReadOptions = {
  cache: boolean;
  latest?: boolean;
  projection?: "full" | "list";
  /** Topology admits metadata first; its worker owns participant hydration. Never cache this view. */
  deferParticipants?: true;
};

export type SessionEntryCacheSnapshot = {
  entries: Map<string, SessionEntry>;
  keys: string[];
};

export type SessionSharingEntry = Pick<
  InternalSessionEntry,
  keyof ReturnType<typeof projectSessionSharingEntry>
>;

function selectSessionSharingEntry(entry: InternalSessionEntry) {
  return {
    sessionId: entry.sessionId,
    clientCapabilities: entry.clientCapabilities,
    previousSessionId: entry.previousSessionId,
    updatedAt: entry.updatedAt,
    createdAt: entry.createdAt,
    initializationPending: entry.initializationPending,
    templateInitialization: entry.templateInitialization,
    providerReview: entry.providerReview,
    modelSelectionLocked: entry.modelSelectionLocked,
    pluginOwnerId: entry.pluginOwnerId,
    skillLibrarySelections: entry.skillLibrarySelections,
    pendingProjectGitUrl: entry.pendingProjectGitUrl,
    pendingWorktree: entry.pendingWorktree,
    lifecycleRevision: entry.lifecycleRevision,
    lifecycleRunId: entry.lifecycleRunId,
    activeWriterRunId: entry.activeWriterRunId,
    sandboxMode: entry.sandboxMode,
    execHost: entry.execHost,
    execCwd: entry.execCwd,
    authProfileOverride: entry.authProfileOverride,
    providerOverride: entry.providerOverride,
    modelOverride: entry.modelOverride,
    modelOverrideSource: entry.modelOverrideSource,
    modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
    modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
    modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
    subagentRole: entry.subagentRole,
    subagentControlScope: entry.subagentControlScope,
    completionOwnerSessionKey: entry.completionOwnerSessionKey,
    inheritedToolPolicyVersion: entry.inheritedToolPolicyVersion,
    inheritedToolPolicySource: entry.inheritedToolPolicySource,
    delegatedOperatorSource: entry.delegatedOperatorSource,
    inheritedToolAllow: entry.inheritedToolAllow,
    inheritedToolDeny: entry.inheritedToolDeny,
    archivedAt: entry.archivedAt,
    snoozedUntil: entry.snoozedUntil,
    category: entry.category,
    sidebarRoot: entry.sidebarRoot,
    ...(entry.repositoryWorkspaceId === undefined
      ? {}
      : { repositoryWorkspaceId: entry.repositoryWorkspaceId }),
    visibility: entry.visibility,
    access: entry.access ? structuredClone(entry.access) : undefined,
    incognito: entry.incognito,
    createdVia: entry.createdVia,
    delivery: projectSessionSharingDelivery(entry.delivery),
    createdActor: entry.createdActor,
    owner: entry.owner,
    sandbox: entry.sandbox,
    spawnedBy: entry.spawnedBy,
    spawnDepth: entry.spawnDepth,
    createdIndependently: entry.createdIndependently,
    parentSessionKey: entry.parentSessionKey,
    sessionStartedAt: entry.sessionStartedAt,
    deviceFolder: entry.deviceFolder,
    permissionMode: entry.permissionMode,
    execNode: entry.execNode,
    sessionRoot: entry.sessionRoot,
    spawnedCwd: entry.spawnedCwd,
    spawnedWorkspaceDir: entry.spawnedWorkspaceDir,
    toolOverrides: entry.toolOverrides,
  };
}

export function projectSessionSharingEntry(entry: InternalSessionEntry) {
  return structuredClone(selectSessionSharingEntry(entry));
}

export type SessionEntryPlaceholder = Readonly<{ sessionId: string }>;

export type SessionTranscriptInitializationPublication = {
  kind: "session-transcript-initialized";
  conversationPublication?: readonly import("./session-accessor.sqlite-conversation-publication.js").ConversationPublication[];
  transcriptPublication?: readonly import("./session-transcript-authority.types.js").SessionTranscriptAuthorityReceipt[];
  sessionKey: string;
  placeholder?: SessionEntryPlaceholder;
};

const creationBrand = Symbol("sessionEntryCreation");
export type SessionEntryCreationOperation = Readonly<{ [creationBrand]: true }>;

/** Allocate an opaque token; the publication owner's WeakMap alone grants live custody. */
export function createSessionEntryCreationOperation(): SessionEntryCreationOperation {
  return Object.freeze({ [creationBrand]: true });
}

/** Timestamp-only progress does not change retained sharing authority. */
export function sessionSharingEntriesEqual(
  previous: InternalSessionEntry | undefined,
  current: InternalSessionEntry | undefined,
  scope: "sharing" | "session-access" = "sharing",
): boolean {
  if (!previous || !current) {
    return false;
  }
  const { updatedAt: _previousUpdatedAt, ...before } = selectSessionSharingEntry(previous);
  const { updatedAt: _currentUpdatedAt, ...after } = selectSessionSharingEntry(current);
  if (scope === "session-access") {
    // First-turn initialization and transcript writer handoffs do not change session access.
    const {
      lifecycleRunId: _beforeRun,
      activeWriterRunId: _beforeWriter,
      sessionStartedAt: _beforeStartedAt,
      clientCapabilities: _beforeCapabilities,
      delivery: beforeDelivery,
      ...beforeAccess
    } = before;
    const {
      lifecycleRunId: _afterRun,
      activeWriterRunId: _afterWriter,
      sessionStartedAt: _afterStartedAt,
      clientCapabilities: _afterCapabilities,
      delivery: afterDelivery,
      ...afterAccess
    } = after;
    // Canonical storage materializes an absent delivery as { kind: "none" }.
    // Neither form can identify a channel; keep internal and external routes distinct.
    const accessDelivery = (delivery: typeof beforeDelivery) =>
      delivery?.kind === "none" ? undefined : delivery;
    return isDeepStrictEqual(
      { ...beforeAccess, delivery: accessDelivery(beforeDelivery) },
      { ...afterAccess, delivery: accessDelivery(afterDelivery) },
    );
  }
  return isDeepStrictEqual(before, after);
}

export type SessionEntryPublicationSource = {
  /** The anchor routes receipts; null marks PostgreSQL capture without an admitted store. */
  admission?: Pick<
    PostgresPhysicalFacts,
    "engine" | "namespace" | "storeId" | "admissionId"
  > | null;
  identity: string | symbol;
  birthtime: string | undefined;
  incarnation: string;
  filename: string;
  canonicalPath?: string;
  revision?: number;
  /** Complete postimages may be reused only at this committing writer's physical revision. */
  writeToken?: string;
};

export type PreparedSessionEntryChanges = {
  source: SessionEntryPublicationSource;
  entries: ReadonlyMap<string, SessionEntry>;
  fullEntries?: ReadonlyMap<string, SessionEntry>;
  actorPostimages?: ReadonlyMap<string, SessionActorHotState>;
  sharing?: ReadonlyMap<string, SessionSharingEntry>;
  projection?: ReadonlyMap<string, SessionEntryProjectionFacts>;
};

export type SessionEntryProjectionFacts = {
  membership: SessionMembershipFact;
  hasBoard: boolean;
  activitySummaryWatermark: SessionTranscriptWatermark | undefined;
};

export type SessionEntryReplacementPublication = {
  /** Required patch response facts survive optional full-snapshot receipt bounding. */
  patchDiffBaselines?: ReadonlyMap<string, NonNullable<SessionEntry["sessionDiffBaseline"]>>;
  conversationPublication?: readonly import("./session-accessor.sqlite-conversation-publication.js").ConversationPublication[];
  /** Removed aliases preserved transcript contents, visibility, and logical-agent attribution. */
  transcriptInventoryUnchanged?: true;
  maintenancePlans?: readonly SessionMaintenancePreservationPlan[];
  kind: "session-entry-replacements";
  transcriptPublication?: readonly import("./session-transcript-authority.types.js").SessionTranscriptAuthorityReceipt[];
  pendingArchiveRecovery: boolean;
  previous: Map<string, Pick<SessionEntry, "sessionId" | "lifecycleRevision">>;
  current: Map<string, SessionEntry>;
  /** Full snapshots belong to bounded entry readers, not resident display rows. */
  fullEntries?: ReadonlyMap<string, SessionEntry>;
  /** Closed entry patches preserve the resident actor's unchanged custody and transcript facts. */
  actorPostimages?: ReadonlyMap<string, SessionActorHotState>;
  /** Canonical metadata is committed, but these entries lack a valid display projection. */
  unavailableParticipantKeys?: readonly string[];
  ageChanges: SessionEntryMaintenanceAgeChange[];
  source?: SessionEntryPublicationSource;
  projection?: ReadonlyMap<string, SessionEntryProjectionFacts>;
  changedKeys: string[];
  membershipInvalidatedKeys: string[];
  sharingUnchangedKeys: string[];
  generationUnchangedKeys: string[];
};

export type CreationDatabase =
  | {
      kind: "native";
      database: SessionEntryCacheDatabase & { path: string };
      agentId: string | undefined;
    }
  | {
      kind: "file" | "actor";
      path: string;
      agentId: string;
      databaseIdentity: string;
      assertCurrent: () => void;
    };
export type CreationRecord = {
  agentId: string;
  source: CreationDatabase;
  sessionKey: string;
  active: boolean;
};
export type PlaceholderReceipt = {
  kind: "placeholder";
  creation: CreationRecord | undefined;
  databaseIdentity: EngineConnection | string;
  sessionKey: string;
  placeholder: SessionEntryPlaceholder;
  committed: boolean;
};

export type CreatedSessionEntryReceipt = {
  kind: "entry";
  creation: CreationRecord;
  databaseIdentity: string;
  sessionKey: string;
  entry: SessionSharingEntry;
  committed: true;
};

export type SessionEntryPublicationRecord = {
  databaseIdentity?: string | symbol;
  canonicalPath?: string;
} & (
  | { kind: "source" }
  | { kind: "marker"; sharingChange: "changed" | "unchanged" }
  | {
      kind: "metadata";
      sharingChange: "changed" | "unchanged";
      previous?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
      prepared: PreparedSessionEntryChanges;
      /** Row delivery rechecks and folds synchronous writes made by earlier listeners. */
      readCurrent?: (sessionKey: string) =>
        | {
            entry?: SessionEntry;
            fullEntry?: SessionEntry;
            actorPostimage?: SessionActorHotState;
            sharing?: SessionSharingEntry;
            projection?: SessionEntryProjectionFacts;
          }
        | undefined;
      creation?: CreatedSessionEntryReceipt;
    }
  | { kind: "placeholder"; sharingChange: "changed"; receipt: PlaceholderReceipt }
);

export type PendingSessionEntryPublication = {
  superseded: Set<string>;
  membershipInvalidated: Set<string>;
  sharingUnchanged: Set<string>;
  /** Planned metadata under the writer lock; matching fields survive COMMIT or rollback. */
  entryPostimages?: ReadonlyMap<string, SessionEntry>;
  fullEntryPostimages?: ReadonlyMap<string, SessionEntry>;
  /** An undefined value records a participant command with no projection change. */
  participantProjections?: ReadonlyMap<
    string,
    Pick<InternalSessionEntry, "participants" | "participantCount"> | undefined
  >;
  /** Keys whose committed sessionId and lifecycleRevision are unchanged by this publication. */
  generationUnchanged: Set<string>;
  settled: boolean;
  completion: Promise<void>;
};

export function readSessionEntryCreationIdentity(
  creation: CreationRecord,
): EngineConnection | string {
  return creation.source.kind === "native"
    ? creation.source.database.db
    : creation.source.databaseIdentity;
}

function assertSessionEntryCreationCurrent(
  creation: CreationRecord | undefined,
): asserts creation is CreationRecord {
  if (!creation?.active) {
    throw new Error("Session creation publication owner is no longer current");
  }
  const source = creation.source;
  if (source.kind !== "native") {
    source.assertCurrent();
  } else if (!source.database.db.isOpen || source.database.agentId !== source.agentId) {
    throw new Error("Session creation publication owner is no longer current");
  }
}

export type SessionEntryCreationTarget = {
  agentId: string;
  sessionKey: string;
  paths: ReadonlySet<string>;
  databaseIdentity?: string;
};

export function assertSessionEntryCreationTarget(
  creation: CreationRecord | undefined,
  target: SessionEntryCreationTarget,
): void {
  assertSessionEntryCreationCurrent(creation);
  const sourcePath =
    creation.source.kind === "native" ? creation.source.database.path : creation.source.path;
  const sourceIdentity =
    creation.source.kind === "native"
      ? findOpenClawAgentDatabaseIdentity(creation.source.database)?.identity
      : creation.source.databaseIdentity;
  const matchesDatabaseIdentity =
    typeof sourceIdentity === "string" &&
    target.databaseIdentity ===
      (creation.source.kind === "actor" ? sourceIdentity : `file:${sourceIdentity}`);
  const matchesTarget =
    target.databaseIdentity !== undefined
      ? matchesDatabaseIdentity
      : target.paths.has(path.resolve(sourcePath));
  if (
    creation.agentId !== target.agentId ||
    creation.sessionKey !== target.sessionKey ||
    !matchesTarget
  ) {
    throw new Error("Session creation publication owner is no longer current");
  }
}
