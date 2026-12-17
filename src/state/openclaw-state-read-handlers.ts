import type { ExecutionIdentityInspectionOutcome } from "../audit/execution-identity-inspection.types.js";
import { isChannelIngressReadCommand } from "../channels/message/ingress-queue-read-contract.js";
import { isWorkspaceJournalReadCommand } from "../gateway/worker-environments/placement-workspace-journal.types.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isUpdateRunAdmissionReadCommand } from "../infra/update-run-admission.types.js";
import { isPluginStateReadCommand } from "../plugin-state/plugin-state-worker-contract.js";
import { isTuiLastSessionReadCommand } from "../tui/tui-last-session.contract.js";
import {
  isConfigMachineStateReadCommand,
  readConfigMachineStateCommandInDatabase,
} from "./config-machine-state.js";
import type {
  OpenClawStateReadCommand,
  OpenClawStateReadRequest,
} from "./openclaw-state-read.types.js";

type MetadataRead =
  | ReturnType<
      typeof import("../acp/runtime/session-meta-read.worker.js").prepareAcpSessionMetadataRead
    >
  | undefined;

type ReadPrepareContext = {
  input: OpenClawStateReadRequest;
  metadataRead: MetadataRead;
};

type CommandOf<Type extends OpenClawStateReadCommand["type"]> = Extract<
  OpenClawStateReadCommand,
  { type: Type }
>;

type StateReadHandlers = {
  [K in OpenClawStateReadCommand["type"]]?: (
    command: CommandOf<K>,
    ctx: ReadPrepareContext,
  ) => Promise<(db: EngineConnection) => { type: string }>;
};

function lazyRead<Cmd extends OpenClawStateReadCommand, Mod, Result>(
  load: () => Promise<Mod>,
  read: (mod: Mod, db: EngineConnection, command: Cmd, ctx: ReadPrepareContext) => Result,
): (command: Cmd, ctx: ReadPrepareContext) => Promise<(db: EngineConnection) => Result> {
  return async (command, ctx) => {
    const mod = await load();
    return (db) => read(mod, db, command, ctx);
  };
}

function lazyField<Cmd extends OpenClawStateReadCommand, Field extends string, Mod, Value>(
  field: Field,
  load: () => Promise<Mod>,
  read: (mod: Mod, db: EngineConnection, command: Cmd, ctx: ReadPrepareContext) => Value,
): (
  command: Cmd,
  ctx: ReadPrepareContext,
) => Promise<(db: EngineConnection) => { type: Cmd["type"] } & Record<Field, Value>> {
  return async (command, ctx) => {
    const mod = await load();
    return (db) =>
      // SAFETY: computed property matches Field for command.type
      ({ type: command.type, [field]: read(mod, db, command, ctx) }) as {
        type: Cmd["type"];
      } & Record<Field, Value>;
  };
}

function lazyTableField<Cmd extends OpenClawStateReadCommand, Field extends string, Mod, Value>(
  field: Field,
  table: string,
  load: () => Promise<Mod>,
  read: (mod: Mod, db: EngineConnection, command: Cmd) => Value,
): (
  command: Cmd,
  ctx: ReadPrepareContext,
) => Promise<(db: EngineConnection) => { type: Cmd["type"] } & Record<Field, Value | undefined>> {
  return async (command) => {
    const [{ tableExists }, mod] = await Promise.all([loadSchemaHelpers(), load()]);
    return (db) =>
      ({
        type: command.type,
        [field]: tableExists(db, table) ? read(mod, db, command) : undefined,
      }) as { type: Cmd["type"] } & Record<Field, Value | undefined>; // SAFETY: computed property matches Field for Cmd
  };
}

const loadMcpOAuth = () => import("../agents/mcp-oauth-store.kernel.js");
const loadPluginBlobStore = () => import("../plugin-state/plugin-blob-store.sqlite.js");
const loadCaptureReadOnly = () => import("../proxy-capture/store-readonly.js");
const loadUpdateRunRead = () => import("../infra/update-run-read.kernel.js");
const loadSkillSelectionRead = () => import("../skills/library/selection-read.kernel.js");
const loadOperatorApprovalStore = () =>
  import("../gateway/operator-approval-store.kernel.worker.js");
const loadOperatorApprovalStandingGrants = () =>
  import("../gateway/operator-approval-standing-grants.worker.js");
const loadUserPreferences = () => import("./user-preferences.store.js");
const loadPlacementRowCodec = () => import("../gateway/worker-environments/placement-row-codec.js");
const loadPlacementReadProjection = () =>
  import("../gateway/worker-environments/placement-read-projection.js");
const loadSchemaHelpers = () => import("./openclaw-state-db-schema-helpers.js");

async function prepareDeliveryQueueRead<Result>(
  ctx: ReadPrepareContext,
  read: (
    mod: Awaited<typeof import("../infra/outbound/delivery-queue-storage.kernel.js")>,
    db: EngineConnection,
  ) => Result,
) {
  const [{ assertOpenClawStateWriteAllowed }, storage] = await Promise.all([
    import("./openclaw-state-ownership.js"),
    import("../infra/outbound/delivery-queue-storage.kernel.js"),
  ]);
  return (db: EngineConnection) => {
    // Custody reads retain queue ownership admission even on a read-only connection.
    assertOpenClawStateWriteAllowed({
      database: db,
      databasePath: ctx.input.databasePath,
      env: ctx.input.context.environment,
    });
    return read(storage, db);
  };
}

const readAcpSession = lazyRead(
  () => import("../acp/runtime/session-meta-read.worker.js"),
  (m, db, c: CommandOf<"acpSessions.resume" | "acpSessions.list" | "acpSessions.metadata">, ctx) =>
    ctx.metadataRead ? ctx.metadataRead.read(db) : m.readAcpSessionCommand(db, c),
);

const readCronState = lazyRead(
  () => import("../cron/store/read-command.js"),
  (
    m,
    db,
    c: CommandOf<"cron.currentReceipt" | "cron.scratch" | "cron.jobNames" | "cron.quarantine">,
  ) => m.readCronStateCommandInDatabase(db, c),
);

const readDevicePairing = lazyRead(
  () => import("../infra/device-pairing-read.kernel.js"),
  (
    m,
    db,
    c: CommandOf<
      | "devicePairing.list"
      | "devicePairing.lookup"
      | "devicePairing.pending"
      | "devicePairing.bootstrapContext"
    >,
    ctx,
  ) => m.executeDevicePairingRead(db, ctx.input.databasePath, c),
);

const readUserProfile = lazyRead(
  () => import("./user-profile-read.worker.js"),
  (
    m,
    db,
    c: CommandOf<
      | "userProfiles.catalogIdentity"
      | "userProfiles.identity"
      | "userProfiles.githubIdentity.cached"
      | "userProfiles.githubAttribution.resolve"
      | "userProfiles.channelIdentity.list"
      | "userProfiles.channelIdentity.resolve"
      | "userProfiles.reconcile"
      | "userProfiles.catalog"
      | "userProfiles.avatar.inspect"
      | "userProfiles.avatar.read"
    >,
  ) => m.readUserProfileCommand(db, c),
);

const readUserBackground = lazyRead(
  () => import("./user-background.kernel.js"),
  (m, db, c: CommandOf<"userBackground.snapshot" | "userBackground.image">) =>
    m.readUserBackgroundCommand(db, c),
);

const readUserModelAccount = lazyRead(
  () => import("./user-model-accounts.read.worker.js"),
  (
    m,
    db,
    c: CommandOf<
      | "userModelAccounts.authorization"
      | "userModelAccounts.links"
      | "userModelAccounts.summary"
      | "userModelAccounts.selection"
      | "userModelAccounts.catalog"
    >,
  ) => m.readUserModelAccountCommand(db, c),
);

const stateReadHandlers = {
  "templates.inventory": lazyRead(
    () => import("../templates/state-read.kernel.js"),
    (m, db, command) => m.readTemplateStateCommandInDatabase(db, command),
  ),
  "deliveryQueue.outbound": (command, ctx) =>
    prepareDeliveryQueueRead(ctx, (m, db) => ({
      type: command.type,
      entries: m.readOutboundDeliveriesInDatabase({ db }, command),
    })),
  "deliveryQueue.pendingSessionIds": (command, ctx) =>
    prepareDeliveryQueueRead(ctx, (m, db) => ({
      type: command.type,
      ids: m.readOutboundDeliveriesInDatabase(
        { db },
        { mode: "pending", sessionGeneration: command.sessionGeneration, idsOnly: true },
      ),
    })),
  "deliveryQueue.pendingSessionEntries": (command, ctx) =>
    prepareDeliveryQueueRead(ctx, (m, db) => ({
      type: command.type,
      entries: m.readOutboundDeliveriesInDatabase(
        { db },
        { mode: "pending", sessionGeneration: command.sessionGeneration, ids: command.ids },
      ),
    })),
  "acpSessions.resume": readAcpSession,
  "acpSessions.list": readAcpSession,
  "acpSessions.metadata": readAcpSession,
  "subagents.runs": lazyRead(
    () => import("../agents/subagents/registry/subagent-registry.store.worker.js"),
    (m, db, command) => m.readSubagentRunsInWorker(db, command),
  ),
  "mcpOAuth.statuses": lazyField("value", loadMcpOAuth, (m, db, c) =>
    m.readMcpOAuthStatusesInDatabase(db, c.input),
  ),
  "mcpOAuth.readOnly": lazyField("value", loadMcpOAuth, (m, db, c) =>
    m.readMcpOAuthStoreIfPresentInDatabase(db, c.input),
  ),
  "mcpOAuth.keys": lazyField("value", loadMcpOAuth, (m, db, c) =>
    m.listMcpOAuthStoreKeysInDatabase(db, c.input),
  ),
  "mcpOAuth.pending": lazyField("value", loadMcpOAuth, (m, db, c) =>
    m.readMcpOAuthPendingInDatabase(db, c.input),
  ),
  "mcpOAuth.countPrincipals": lazyField("value", loadMcpOAuth, (m, db, c) =>
    m.countMcpOAuthPrincipalsInDatabase(db, c.input),
  ),
  "sessionGroups.snapshot": lazyField(
    "snapshot",
    () => import("../gateway/session-group-catalog.kernel.js"),
    (m, db) => m.readSessionGroupCatalogSnapshot(db),
  ),
  "sessionGroups.members": lazyField(
    "snapshot",
    () => import("../gateway/session-group-membership.read.js"),
    (m, _db, c, ctx) => m.readSessionGroupMembership(c.cfg, ctx.input.context.environment),
  ),
  "conversationBindings.inspect": lazyField(
    "record",
    () => import("../infra/outbound/current-conversation-bindings.kernel.js"),
    (m, db, c) => m.inspectCurrentConversationBindingRecordInDatabase(db, c.conversation),
  ),
  "backup.runs": lazyField(
    "runs",
    () => import("./backup-run-records.kernel.js"),
    (m, db) => m.readBackupRunsInDatabase(db),
  ),
  "cron.currentReceipt": readCronState,
  "cron.scratch": readCronState,
  "cron.jobNames": readCronState,
  "cron.quarantine": readCronState,
  "devicePairing.list": readDevicePairing,
  "devicePairing.lookup": readDevicePairing,
  "devicePairing.pending": readDevicePairing,
  "devicePairing.bootstrapContext": readDevicePairing,
  "pluginBlob.lookup": lazyField("value", loadPluginBlobStore, (m, db, c, ctx) =>
    m.pluginBlobLookupInDatabase(db, {
      ...c.input,
      env: ctx.input.context.environment,
      path: ctx.input.databasePath,
    }),
  ),
  "pluginBlob.entries": lazyField("value", loadPluginBlobStore, (m, db, c, ctx) =>
    m.pluginBlobEntriesInDatabase(db, {
      ...c.input,
      env: ctx.input.context.environment,
      path: ctx.input.databasePath,
    }),
  ),
  "capture.readOnlyEvents": lazyField("events", loadCaptureReadOnly, (m, db, c) =>
    m.readDebugProxyCaptureSessionEvents(db, c.sessionId, c.limit),
  ),
  "capture.readOnlyBlob": lazyField("blob", loadCaptureReadOnly, (m, db, c) =>
    m.readDebugProxyCaptureBlob(db, c.blobId),
  ),
  "config.snapshot.read": lazyField(
    "snapshot",
    () => import("../config/config-journal-snapshot.kernel.js"),
    (m, db) => m.readConfigSnapshotAuditRecordInDatabase(db),
  ),
  "audit.run.inspect": async (command) => {
    const [
      { runSqliteReadSnapshotSync },
      { inspectExecutionIdentityRunInDatabase },
      { tableExists },
      { ExecutionDecisionCursorError },
    ] = await Promise.all([
      import("../infra/sqlite-transaction.js"),
      import("../audit/execution-identity-context.js"),
      loadSchemaHelpers(),
      import("../audit/execution-decision-receipts.js"),
    ]);
    return (db: EngineConnection) => {
      try {
        return {
          type: command.type,
          result: {
            status: "inspected",
            inspection: runSqliteReadSnapshotSync(db, () =>
              inspectExecutionIdentityRunInDatabase(db, command.input, {
                executionIdentityContexts: tableExists(db, "execution_identity_contexts"),
                auditEvents: tableExists(db, "audit_events"),
                cronRunReceipts: tableExists(db, "cron_run_receipts"),
                executionOwnerLifecycleBindings: tableExists(
                  db,
                  "execution_owner_lifecycle_bindings",
                ),
              }),
            ),
          } satisfies ExecutionIdentityInspectionOutcome,
        };
      } catch (error) {
        if (!(error instanceof ExecutionDecisionCursorError)) {
          throw error;
        }
        return {
          type: command.type,
          result: {
            status: "invalid-cursor",
            message: error.message,
          } satisfies ExecutionIdentityInspectionOutcome,
        };
      }
    };
  },
  "updateRuns.get": lazyTableField("run", "update_runs", loadUpdateRunRead, (m, db, c) =>
    m.readUpdateRunRecord(db, c.runId),
  ),
  "updateRuns.list": lazyField("runs", loadUpdateRunRead, (m, db, c) =>
    m.readUpdateRuns(db, c.input),
  ),
  "updateRuns.historyStatus": async (command) => {
    const [{ runSqliteReadSnapshotSync }, { readUpdateRunHistoryStatusInDatabase }] =
      await Promise.all([import("../infra/sqlite-transaction.js"), loadUpdateRunRead()]);
    return (db: EngineConnection) => ({
      type: command.type,
      status: runSqliteReadSnapshotSync(db, () => readUpdateRunHistoryStatusInDatabase(db)),
    });
  },
  "updateRuns.interruptedCandidate": lazyField("run", loadUpdateRunRead, (m, db) =>
    m.readInterruptedUpdateCandidate(db),
  ),
  "exec-approvals.read": lazyField(
    "row",
    () => import("../infra/exec-approvals-sqlite.js"),
    (m, db) => m.readExecApprovalsConfigRow(db),
  ),
  "skills.library.descriptions": lazyTableField(
    "value",
    "skill_library_entries",
    loadSkillSelectionRead,
    (m, db, c) => m.selectSkillLibraryRevisionMetadataBatch(db, c.input),
  ),
  "skills.library.manifests": lazyTableField(
    "value",
    "skill_library_entries",
    loadSkillSelectionRead,
    (m, db, c) => m.selectSkillLibraryRevisionManifestsBatch(db, c.input),
  ),
  "operatorApprovals.placementGrant": lazyField(
    "rows",
    () => import("../gateway/operator-approval-placement-grants.read.worker.js"),
    (m, db, c) => m.readPlacementGrantRows(db, c.input),
  ),
  "operatorApprovals.pendingSnapshot": lazyField("page", loadOperatorApprovalStore, (m, db, c) =>
    m.readOperatorApprovalPendingSnapshotInDatabase(c.input, db),
  ),
  "operatorApprovals.pending": lazyField("pending", loadOperatorApprovalStore, (m, db, c) =>
    m.readPendingOperatorApprovalsInDatabase(c.input, db),
  ),
  "operatorApprovals.prepareReplay": lazyField("replay", loadOperatorApprovalStore, (m, db, c) =>
    m.readOperatorApprovalReplayInDatabase(c.input, db),
  ),
  "operatorApprovals.history": lazyField("history", loadOperatorApprovalStore, (m, db, c) =>
    m.listTerminalOperatorApprovalsInDatabase(c.input, db),
  ),
  "operatorApprovals.validateCronGrant": lazyField(
    "result",
    loadOperatorApprovalStandingGrants,
    (m, db, c) => m.lookupCronStandingGrantInDatabase(db, c.input, false),
  ),
  "operatorApprovals.listCronGrants": lazyField(
    "grants",
    loadOperatorApprovalStandingGrants,
    (m, db, c) => m.listCronStandingGrantsInDatabase(db, c.input),
  ),
  "onboardingRecommendations.read": lazyField(
    "record",
    () => import("./onboarding-recommendations.kernel.js"),
    (m, db, c) => m.readOnboardingRecommendationsInDatabase(db, c.configKey),
  ),
  "workspace.snapshot": lazyField(
    "snapshot",
    () => import("../agents/workspace-state-store.kernel.js"),
    (m, db, c, ctx) =>
      m.readWorkspaceStateSnapshotForDirectoryInDatabase({
        workspaceDir: c.workspaceDir,
        database: { db, path: ctx.input.databasePath },
      }),
  ),
  "githubPublication.lifecycle": async (command) => {
    const { readGitHubPublicationSessionLifecycle } =
      await import("./github-publication-session-lifecycles.worker.js");
    return (db: EngineConnection) => ({
      type: command.type,
      lifecycle: readGitHubPublicationSessionLifecycle(command, db),
    });
  },
  "githubPublication.request": async (command) => {
    const { readGitHubPublicationRequest } =
      await import("../gateway/github-publication-store.worker.js");
    return (db: EngineConnection) => ({
      type: command.type,
      row: readGitHubPublicationRequest(db, { requestId: command.requestId }),
    });
  },
  "githubPublication.knownPullRequestUrls": async (command) => {
    const { readKnownGitHubPublicationPullRequestUrlsInDatabase } =
      await import("../gateway/github-publication-store.worker.js");
    return (db: EngineConnection) => ({
      type: command.type,
      urls: readKnownGitHubPublicationPullRequestUrlsInDatabase(db, command.input),
    });
  },
  "githubRepository.knownPullRequestUrls": async (command) => {
    const { readKnownRepositoryGitHubPublicationPullRequestUrlsInDatabase } =
      await import("../gateway/github-repository-publication-store.worker.js");
    return (db: EngineConnection) => ({
      type: command.type,
      urls: readKnownRepositoryGitHubPublicationPullRequestUrlsInDatabase(db, command.input),
    });
  },
  "userProfiles.catalogIdentity": readUserProfile,
  "userProfiles.identity": readUserProfile,
  "userProfiles.githubIdentity.cached": readUserProfile,
  "userProfiles.githubAttribution.resolve": readUserProfile,
  "userProfiles.channelIdentity.list": readUserProfile,
  "userProfiles.channelIdentity.resolve": readUserProfile,
  "userProfiles.reconcile": readUserProfile,
  "userProfiles.catalog": readUserProfile,
  "userProfiles.avatar.inspect": readUserProfile,
  "userProfiles.avatar.read": readUserProfile,
  "userBackground.snapshot": readUserBackground,
  "userBackground.image": readUserBackground,
  "userPreferences.sessionPins": lazyField("sessionKeys", loadUserPreferences, (m, db) =>
    m.selectPersonalPinnedSessionKeys(db),
  ),
  "userPreferences.values": lazyField("values", loadUserPreferences, (m, db, c) =>
    m.selectUserPreferenceValues(db, c.profileIds, c.key),
  ),
  "userPreferences.read": async (command) => {
    const [{ runSqliteReadSnapshotSync }, { tableExists }, { readUserPreferences }] =
      await Promise.all([
        import("../infra/sqlite-transaction.js"),
        loadSchemaHelpers(),
        loadUserPreferences(),
      ]);
    // Direct destructured import keeps static worker-boundary analysis scoped to this reader only.
    const { selectResolvedUserProfileMetadataById } = await import("./user-profiles-internal.js");
    return (db: EngineConnection) => ({
      type: command.type,
      preferences: runSqliteReadSnapshotSync(db, () => {
        const profile = tableExists(db, "user_profiles")
          ? selectResolvedUserProfileMetadataById(db, command.profileId)
          : undefined;
        return profile
          ? {
              profileId: profile.id,
              entries: tableExists(db, "user_preferences")
                ? readUserPreferences(db, profile.id, command.keys)
                : {},
            }
          : undefined;
      }),
    });
  },
  "userModelAccounts.authorization": readUserModelAccount,
  "userModelAccounts.links": readUserModelAccount,
  "userModelAccounts.summary": readUserModelAccount,
  "userModelAccounts.selection": readUserModelAccount,
  "userModelAccounts.catalog": readUserModelAccount,
  "sessionRepositoryWorkspaces.find": async (command) => {
    const [
      { tableExists },
      { runSqliteReadSnapshotSync },
      { findSessionRepositoryWorkspaceInDatabase },
    ] = await Promise.all([
      loadSchemaHelpers(),
      import("../infra/sqlite-transaction.js"),
      import("./session-repository-workspaces.kernel.js"),
    ]);
    return (db: EngineConnection) => {
      if (command.owners.length === 0 || !tableExists(db, "session_repository_workspaces")) {
        return { type: command.type, workspaces: [] };
      }
      return {
        type: command.type,
        workspaces: runSqliteReadSnapshotSync(db, () =>
          command.owners.flatMap((owner) => {
            const workspace = findSessionRepositoryWorkspaceInDatabase(db, owner);
            return workspace ? [workspace] : [];
          }),
        ),
      };
    };
  },
  "sessionRows.sharedFacts": lazyRead(
    () => import("./openclaw-state-read-session-rows.worker.js"),
    (m, db, command) => m.readSessionRowsSharedFacts(db, command),
  ),
  "workerPlacements.changeSnapshot": lazyField("placements", loadPlacementRowCodec, (m, db, c) =>
    m.readWorkerPlacementChangeSnapshotInDatabase(db, c.profileIds),
  ),
  "workers.placementPreservation": lazyField("placements", loadPlacementRowCodec, (m, db) =>
    m.readWorkerPlacementsForReconcileInDatabase(db),
  ),
  "workers.placementEnvironmentOwner": lazyField(
    "placement",
    loadPlacementReadProjection,
    (m, db, c) => m.readWorkerPlacementEnvironmentOwnerInDatabase(db, c.environmentId),
  ),
  "workers.placementPendingResults": lazyField(
    "pendingResults",
    () => import("../gateway/worker-environments/placement-workspace-result.js"),
    (m, db, c) => m.listPendingWorkerWorkspaceResultsInDatabase(db, c.sessionId),
  ),
  "workers.placementProjection": lazyField("result", loadPlacementReadProjection, (m, db, c) =>
    m.readWorkerSessionPlacementProjectionInDatabase(db, c.sessionIds, c.conflictBindings),
  ),
  "agentDeletionJournal.status": lazyField(
    "status",
    () => import("./agent-deletion-journal.read.js"),
    (m, db, c) => m.readAgentDeletionJournalStatusInDatabase(db, c.agentId),
  ),
  "agentDeletionJournal.retainedIds": lazyField(
    "agentIds",
    () => import("./agent-deletion-journal.snapshot.worker.js"),
    (m, db) => m.readRetainedAgentDeletionIds(db),
  ),
  "worktrees.cleanupState": async (command) => {
    const [{ listRegistryWorktreesInDatabase }, { readWorktreeRunLeaseStateInDatabase }] =
      await Promise.all([
        import("../agents/worktrees/registry-read.kernel.js"),
        import("../agents/worktrees/run-lease-owner.js"),
      ]);
    return (db: EngineConnection) => ({
      type: command.type,
      records: listRegistryWorktreesInDatabase(db),
      leases: readWorktreeRunLeaseStateInDatabase(db),
    });
  },
} satisfies StateReadHandlers;

type MappedReadHandlerKey = keyof typeof stateReadHandlers;
type MappedReadResult = ReturnType<
  Awaited<ReturnType<(typeof stateReadHandlers)[MappedReadHandlerKey]>>
>;

/** Load only the selected query owner before entering its synchronous database read. */
export async function prepareOpenClawStateRead(
  input: OpenClawStateReadRequest,
  command: OpenClawStateReadRequest["command"],
  metadataRead: MetadataRead,
) {
  if (Object.hasOwn(stateReadHandlers, command.type)) {
    // SAFETY: mapped handler keyed by command.type
    const handler = stateReadHandlers[command.type as MappedReadHandlerKey] as (
      command: OpenClawStateReadCommand,
      ctx: ReadPrepareContext,
    ) => Promise<(db: EngineConnection) => MappedReadResult>;
    return handler(command, { input, metadataRead });
  }
  if (isChannelIngressReadCommand(command)) {
    const { readChannelIngressInDatabase } =
      await import("../channels/message/ingress-queue-read.worker.js");
    return (db: EngineConnection) => readChannelIngressInDatabase(db, command);
  }
  if (isPluginStateReadCommand(command)) {
    const { readPluginStateCommand } = await import("../plugin-state/plugin-state.worker.js");
    return (db: EngineConnection) =>
      readPluginStateCommand({ db, path: input.databasePath }, command);
  }
  if (isUpdateRunAdmissionReadCommand(command)) {
    const { prepareUpdateRunAdmissionRead } = await import("../infra/update-run-admission.read.js");
    return prepareUpdateRunAdmissionRead(command);
  }
  if (isConfigMachineStateReadCommand(command)) {
    return (db: EngineConnection) => readConfigMachineStateCommandInDatabase(db, command);
  }
  if (isWorkspaceJournalReadCommand(command)) {
    const { readWorkspaceJournalInDatabase } =
      await import("../gateway/worker-environments/placement-workspace-journal.js");
    return (db: EngineConnection) => readWorkspaceJournalInDatabase(db, command);
  }
  if (isTuiLastSessionReadCommand(command)) {
    const { readTuiLastSessionCommand } = await import("../tui/tui-last-session.kernel.js");
    return (db: EngineConnection) => readTuiLastSessionCommand(db, command);
  }
  throw new Error("Unsupported shared-state read command: " + command.type);
}
