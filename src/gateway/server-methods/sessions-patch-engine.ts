import { expectDefined } from "@openclaw/normalization-core/expect";
import type {
  ErrorShape,
  SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveConfiguredCyberAccessProgram } from "../../agents/model-extra-params.js";
import {
  resolveSessionModelRef,
  resolveSessionSubmittedModelRef,
} from "../../agents/session-model-ref.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { SessionEntry } from "../../config/sessions.js";
import { isInternalSessionEffectsKey } from "../../config/sessions/internal-session-key.js";
import { isSessionPermissionSelectionTarget } from "../../config/sessions/permission-selection.js";
import type { SqliteLifecycleTargetSnapshot } from "../../config/sessions/session-accessor.sqlite-entry-equality.js";
import type { SessionEntryCanonicalReplacement } from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import { SessionLabelOwnerIndex } from "../../config/sessions/session-entry-selection.js";
import { runWithRetainedGatewayRootWork } from "../../process/gateway-work-admission.js";
import { resolveMissingAgentHarnessSessionError } from "../../sessions/agent-harness-session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { runSessionMutation } from "../../sessions/session-controller.lifecycle.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { recordSessionStatusModelPatchOutcome } from "../session-model-patch-origin.js";
import { resolvePluginSessionOwnershipError } from "../session-plugin-ownership.js";
import { invalidSessionRequest } from "../session-request-error.js";
import {
  resolveCanonicalGatewaySessionStoreKey,
  resolveCanonicalSessionEntryFromStoreKeys,
} from "../session-utils.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import * as audienceStop from "./session-audience-stop.js";
import { createSessionModelCatalogWait } from "./session-model-catalog-wait.js";
import * as sessionUnreadAck from "./session-unread-ack.js";
import {
  bindArchiveUndoToReplacement,
  prepareArchiveUndo,
  supportsArchiveUndoTarget,
} from "./sessions-patch-archive-undo.js";
import {
  prepareSessionPatchArchives,
  prepareSessionPatchArchiveTransition,
  prepareTargetArchiveTransition,
  releaseSessionPatchArchive,
  validateSessionPatchArchiveProjection,
} from "./sessions-patch-archive.js";
import {
  createSessionPatchCatalogPreparation,
  type SessionPatchCatalogResult,
} from "./sessions-patch-catalog-preparation.js";
import { createPatchCreationPolicy } from "./sessions-patch-creation.js";
import { discoverSessionPatchTargets } from "./sessions-patch-discovery.js";
import * as patchEffects from "./sessions-patch-effects.js";
import {
  assertSessionPatchCommitAllowed,
  sessionChangedError,
  unexpectedPatchError,
} from "./sessions-patch-errors.js";
import * as sessionPatchExpectations from "./sessions-patch-expectations.js";
import * as patchGroups from "./sessions-patch-groups.js";
import * as modelSelection from "./sessions-patch-model-selection.js";
import { isParticipationPermissionTightening } from "./sessions-patch-participation.js";
import {
  prepareSessionPatchReplacement,
  createSessionPatchGroupWriter,
} from "./sessions-patch-replacement.js";
import type { PreparedSessionPatchExecutionPermission } from "./sessions-patch-sandbox.runtime.js";
import { cancelSupersededSnooze } from "./sessions-patch-self-snooze.js";
import type {
  ExecuteSessionPatchMutationsParams,
  GroupMutationOperation,
  MutationOutcome,
  PreparedPatchTarget,
} from "./sessions-patch-types.js";
import { prepareSessionWorkerPlacementPatchValidation } from "./sessions-shared.js";
import { preparePersonalModelSelection } from "./users-model-account-access.js";

const { resolveSessionUnreadAck, validateSessionUnreadAck } = sessionUnreadAck;

type ArchiveTransition = Awaited<ReturnType<typeof prepareSessionPatchArchiveTransition>>;

export async function executeSessionPatchMutations(params: ExecuteSessionPatchMutationsParams) {
  const { client } = params;
  const timing = params.diagnostics?.scope("preflight");
  let personalModelSelection: UserModelAccountSelection | undefined;
  try {
    personalModelSelection = await preparePersonalModelSelection(params, params.patch.model);
  } catch (error) {
    return { ok: false as const, error: unexpectedPatchError(params.targets[0]?.key ?? "", error) };
  }
  const getCurrentConfig = params.context.getRuntimeConfig;
  const cfg = getCurrentConfig();
  const creationPolicy = createPatchCreationPolicy({ cfg, client, getCurrentConfig });
  const archiveActor = gatewayClientSessionCreator(client);
  const callerScopes = client?.connect.scopes ?? [];
  const callerIsAdmin = client === null || callerScopes.includes(ADMIN_SCOPE);
  const directClient = client !== null && !isSyntheticGatewayCaller(client);
  const commandSelection = getGatewayToolCallerIdentity();
  const pluginOwnerId = client?.internal?.pluginRuntimeOwnerId;
  const discovery = await discoverSessionPatchTargets(cfg, params);
  if (!discovery.ok) {
    return discovery;
  }
  const targetAccessError = (entry: SessionEntry | undefined, agentId: string, key: string) =>
    (!entry && authorizeGatewaySessionCreation({ cfg, client, agentId })) ||
    resolvePluginSessionOwnershipError({ action: "patch", entry, key, pluginOwnerId });

  const outcomes = Array.from<MutationOutcome | undefined>({ length: params.targets.length });
  const permissionErrors = new Map<number, ErrorShape>();
  const placementChecks = new Map<
    number,
    Awaited<ReturnType<typeof prepareSessionWorkerPlacementPatchValidation>>
  >();
  using _ = {
    [Symbol.dispose]: () => {
      for (const validation of placementChecks.values()) {
        validation.release();
      }
    },
  };
  const prepared: PreparedPatchTarget[] = [];
  const preparedByIndex = Array.from<PreparedPatchTarget | undefined>({
    length: params.targets.length,
  });
  for (const [index, { input, key, requestedAgent, resolved }] of discovery.value.entries()) {
    const { commitGuard: _commitGuard, ...identity } = input;
    const fullPatch: SessionsPatchParams = { ...params.patch, ...identity };
    const unreadAckError = validateSessionUnreadAck(fullPatch, input);
    if (unreadAckError) {
      outcomes[index] = invalidSessionRequest(unreadAckError);
      continue;
    }
    if (!requestedAgent.ok) {
      outcomes[index] = requestedAgent;
      continue;
    }
    if (!resolved) {
      outcomes[index] = invalidSessionRequest("Session target could not be resolved.");
      continue;
    }
    const requestedAgentId = requestedAgent.agentId;
    const canonicalKey = resolved.canonicalKey ?? key;
    const candidateKeys = resolved.storeKeys;
    let initialEntry: SessionEntry | undefined;
    try {
      initialEntry = resolveCanonicalSessionEntryFromStoreKeys(resolved.store, [...candidateKeys]);
    } catch (error) {
      outcomes[index] = { ok: false, error: unexpectedPatchError(key, error) };
      continue;
    }
    const accessError = targetAccessError(initialEntry, resolved.agentId, canonicalKey);
    if (accessError) {
      outcomes[index] = { ok: false, error: accessError };
      continue;
    }
    const missingHarnessSessionError = resolveMissingAgentHarnessSessionError(
      canonicalKey,
      initialEntry,
    );
    if (missingHarnessSessionError) {
      outcomes[index] = invalidSessionRequest(missingHarnessSessionError);
      continue;
    }
    const expectationError =
      sessionPatchExpectations.resolveSessionPatchExpectationError(fullPatch);
    if (expectationError) {
      outcomes[index] = invalidSessionRequest(expectationError);
      continue;
    }
    let placementValidation: Awaited<
      ReturnType<typeof prepareSessionWorkerPlacementPatchValidation>
    >;
    try {
      placementValidation = await prepareSessionWorkerPlacementPatchValidation({
        agentId: resolved.agentId,
        cfg,
        context: params.context,
        entry: initialEntry,
        key,
        patch: fullPatch,
        sessionKey: canonicalKey,
        validateModelRuntime: false,
      });
    } catch (error) {
      outcomes[index] = { ok: false, error: unexpectedPatchError(key, error) };
      continue;
    }
    placementChecks.set(index, placementValidation);
    const preparedTarget: PreparedPatchTarget = {
      archiveActor,
      canonicalKey,
      fullPatch,
      index,
      ...(initialEntry ? { initialEntry } : {}),
      initialTarget: resolved,
      key,
      lifecycleIdentities: [key, canonicalKey, ...candidateKeys, initialEntry?.sessionId],
      ...(requestedAgentId ? { requestedAgentId } : {}),
      storePath: resolved.storePath,
      targetAgentId: resolved.agentId,
    };
    if (params.archiveUndo && !supportsArchiveUndoTarget(preparedTarget)) {
      outcomes[index] = invalidSessionRequest(
        "Archive Undo is unavailable for this session store.",
      );
      continue;
    }
    prepared.push(preparedTarget);
    preparedByIndex[index] = preparedTarget;
  }

  await using preparation = await sessionPatchExpectations.prepareSessionPatchTargets({
    cfg,
    getCurrentConfig,
    prepared,
    targets: params.targets,
    placementChecks,
    outcomes,
    operatorAuthority: params.operatorAuthority,
    followSharingRegistration: params.followSharingRegistration,
    personalModelSelection,
  });
  const {
    mutationTargets,
    originalCommitGuards,
    operatorAuthority,
    prepared: activePrepared,
  } = preparation;

  const catalogWait = createSessionModelCatalogWait(
    [
      params.signal,
      client?.connectionSignal,
      operatorAuthority?.signal,
      client?.internal?.operatorRunAuthority?.signal,
      client?.internal?.operatorAccessAuthority?.signal,
    ],
    "The session was not changed",
  );
  const catalogs = createSessionPatchCatalogPreparation(
    (agentId) => catalogWait.run(() => params.context.loadGatewayModelCatalogSnapshot({ agentId })),
    params.diagnostics,
  );

  if (activePrepared.length > 0) {
    const releaseArchiveDrains = async () => {
      await Promise.all(
        activePrepared.map((target) => releaseSessionPatchArchive(target.archivePreparation)),
      );
    };
    try {
      timing?.mark("archive");
      await prepareSessionPatchArchives({
        assertDrainStartAllowed: params.archiveUndo?.assertCurrent,
        targets: activePrepared,
        mutationTargets,
        outcomes,
        cfg,
        context: params.context,
        personalModelSelection,
        pluginOwnerId,
        loadCatalog: catalogs.load,
      });
      timing?.mark("lifecycleAdmission");
      const { kind, byPatch } = patchGroups.resolveSessionPatchLifecycleTargets(activePrepared);
      await runSessionMutation({
        kind,
        targets: [...byPatch.values()],
        prepare: async () => {
          for (const target of activePrepared) {
            target.archivePreparation?.drain.handoffToMutation();
          }
        },
        finalize: releaseArchiveDrains,
        run: async () => {
          timing?.mark();
          try {
            await patchGroups.runSessionPatchGroups(activePrepared, async (group) => {
              const first = group[0]!;
              const storage = preparation.storage.get(first.index);
              const groupTiming = params.diagnostics?.scope("snapshot");
              const runtimeSelections: Array<{
                validate?: () => ErrorShape | undefined;
                release?: () => void;
              }> = [];
              const commitGuards = new Set<() => ErrorShape | undefined>();
              const releaseRuntimeSelections = () => {
                for (const selection of runtimeSelections.splice(0)) {
                  if (selection.validate) {
                    commitGuards.delete(selection.validate);
                  }
                  selection.release?.();
                }
              };
              try {
                const selectedSessionKeys = group.flatMap((target) => [
                  target.key,
                  target.canonicalKey,
                  ...target.initialTarget.storeKeys,
                ]);
                const archiveTransitions = new Map<number, ArchiveTransition>();
                const afterLifecycleCommit: Array<() => void> = [];
                const audienceBefore = new Map<
                  string,
                  { before: SessionEntry; storePath: string }
                >();
                const originalGuards = group.map(({ index }) =>
                  expectDefined(originalCommitGuards[index], "original patch guard"),
                );
                const assertCommitAllowed = () => {
                  assertSessionPatchCommitAllowed({
                    personalModelSelection,
                    guards: commitGuards.size ? commitGuards : originalGuards,
                    archiveTransitions: archiveTransitions.values(),
                  });
                  storage?.assertCurrent();
                };
                const projectGroup = async (
                  entries: SqliteLifecycleTargetSnapshot,
                  admission: "admitted" | "detached",
                  catalogPreparation?: SessionPatchCatalogResult,
                ): Promise<GroupMutationOperation> => {
                  releaseRuntimeSelections();
                  afterLifecycleCommit.length = 0;
                  audienceBefore.clear();
                  const workingStore = Object.fromEntries(
                    entries.flatMap(({ entry, sessionKey }) =>
                      isInternalSessionEffectsKey(sessionKey) ? [] : [[sessionKey, entry] as const],
                    ),
                  );
                  const labelOwners = new SessionLabelOwnerIndex(workingStore);
                  const replacements: SessionEntryCanonicalReplacement[] = [];
                  const projectedOutcomes: MutationOutcome[] = [];
                  const archiveReceipts: NonNullable<GroupMutationOperation["archiveReceipts"]> =
                    new Map();
                  for (const target of group) {
                    try {
                      if (params.operatorAuthority) {
                        assertSessionPatchCommitAllowed({
                          personalModelSelection,
                          guards: [
                            expectDefined(
                              originalCommitGuards[target.index],
                              "original patch guard",
                            ),
                          ],
                          archiveTransitions: [],
                        });
                      }
                      const {
                        entry: existingEntry,
                        primaryKey,
                        target: currentTarget,
                      } = resolveCanonicalGatewaySessionStoreKey({
                        cfg,
                        key: target.key,
                        target: target.initialTarget,
                        store: workingStore,
                        ...(target.requestedAgentId ? { agentId: target.requestedAgentId } : {}),
                      });
                      // Capture the writer's selected preimage before projection can change it.
                      const beforeAccessPatch =
                        existingEntry && target.fullPatch.access !== undefined
                          ? structuredClone(existingEntry)
                          : undefined;
                      const submittedModel =
                        target.fullPatch.model !== undefined
                          ? resolveSessionSubmittedModelRef(existingEntry)
                          : undefined;
                      const accessError = targetAccessError(
                        existingEntry,
                        target.targetAgentId,
                        primaryKey,
                      );
                      if (accessError) {
                        projectedOutcomes.push({ ok: false, error: accessError });
                        continue;
                      }
                      const candidateKeys = currentTarget.storeKeys;
                      const projectionError =
                        sessionPatchExpectations.resolveSessionPatchTargetError(
                          existingEntry,
                          target,
                        ) ||
                        (params.operatorAuthority &&
                          mutationTargets[target.index]!.commitGuard()) ||
                        (target.fullPatch.archived === true &&
                          validateSessionPatchArchiveProjection({
                            cfg,
                            existingEntry,
                            fullPatch: target.fullPatch,
                            key: target.key,
                            ...(pluginOwnerId ? { pluginOwnerId } : {}),
                            preparation: target.archivePreparation!,
                            primaryKey,
                          }));
                      if (projectionError) {
                        projectedOutcomes.push({ ok: false, error: projectionError });
                        continue;
                      }
                      const archive = prepareArchiveUndo(
                        params.archiveUndo,
                        target,
                        primaryKey,
                        existingEntry,
                        entries,
                      );
                      if (!archive.ok) {
                        projectedOutcomes.push(archive);
                        continue;
                      }
                      const unreadAck = resolveSessionUnreadAck(existingEntry, target.fullPatch);
                      if (unreadAck.kind === "missing") {
                        projectedOutcomes.push({
                          ok: false,
                          error: sessionChangedError(target.key),
                        });
                        continue;
                      }
                      if (unreadAck.kind === "stale") {
                        const authorizationFailure = mutationTargets[target.index]!.commitGuard();
                        if (authorizationFailure) {
                          projectedOutcomes.push({ ok: false, error: authorizationFailure });
                          continue;
                        }
                        projectedOutcomes.push({
                          ok: true,
                          applied: false,
                          accessChanged: false,
                          entry: unreadAck.entry,
                        });
                        continue;
                      }
                      let archivedLabelConflict: Extract<
                        MutationOutcome,
                        { ok: false }
                      >["archivedLabelConflict"];
                      const projection = await catalogs.project({
                        agentId: target.targetAgentId,
                        mode:
                          admission === "admitted" || group.length === 1 ? "prepare" : "ordered",
                        catalog: catalogPreparation,
                        projection: {
                          cfg,
                          creation: creationPolicy.creation,
                          attendedProfileOperator: creationPolicy.attended(),
                          existingEntry,
                          isLabelInUse: (label) => {
                            let inUse = false;
                            let hasActiveOwner = false;
                            const archivedKeys: string[] = [];
                            for (const key of labelOwners.findOwners(label, candidateKeys)) {
                              inUse = true;
                              if (workingStore[key]?.archivedAt !== undefined) {
                                archivedKeys.push(key);
                              } else {
                                hasActiveOwner = true;
                              }
                            }
                            if (!hasActiveOwner && archivedKeys.length > 0) {
                              archivedLabelConflict = { label, keys: archivedKeys };
                            }
                            return inUse;
                          },
                          storeKey: primaryKey,
                          agentId: target.requestedAgentId,
                          patch: target.fullPatch,
                          recordFullAccessConsent:
                            callerIsAdmin &&
                            (directClient ||
                              isSessionPermissionSelectionTarget(
                                commandSelection,
                                target.targetAgentId,
                                existingEntry,
                              )),
                          archivedBy: archiveActor,
                          deferredSelfSnooze: params.deferredSelfSnooze,
                          personalModelSelection,
                          operatorAuthority,
                        },
                      });
                      if (projection.kind === "model-catalog") {
                        return { result: projection };
                      }
                      const projected = projection.result;
                      if (!projected.ok) {
                        projectedOutcomes.push(
                          archivedLabelConflict
                            ? { ...projected, archivedLabelConflict }
                            : projected,
                        );
                        continue;
                      }
                      groupTiming?.mark("runtimeSelection");
                      const runtimeSelection =
                        await modelSelection.prepareSessionPatchRuntimeSelection({
                          cfg,
                          agentId: target.targetAgentId,
                          patch: target.fullPatch,
                          entry: projected.entry,
                          expectedEntry: existingEntry,
                          callerCanConsent: callerIsAdmin && !isSyntheticGatewayCaller(client),
                          operatorAuthority,
                          catalog: (await catalogs.available(target.targetAgentId))?.entries,
                          validateModelSelection: projected.validateModelSelection,
                          placement: { context: params.context, sessionKey: primaryKey },
                        });
                      groupTiming?.mark("projection");
                      if (!runtimeSelection.ok) {
                        projectedOutcomes.push(runtimeSelection);
                        continue;
                      }
                      runtimeSelections.push(runtimeSelection);
                      target.accessProgramChange = undefined;
                      if (
                        existingEntry &&
                        typeof target.fullPatch.cyberAccessProgram === "string" &&
                        projected.entry.cyberAccessProgram !== existingEntry.cyberAccessProgram
                      ) {
                        const previousModel = resolveSessionModelRef(
                          cfg,
                          existingEntry,
                          target.targetAgentId,
                        );
                        target.accessProgramChange = {
                          previous:
                            existingEntry.cyberAccessProgram ??
                            (previousModel
                              ? resolveConfiguredCyberAccessProgram({
                                  config: cfg,
                                  agentId: target.targetAgentId,
                                  provider: previousModel.provider,
                                  modelId: previousModel.model,
                                })
                              : undefined),
                        };
                      }
                      if (
                        params.participationOnly &&
                        !(await isParticipationPermissionTightening({
                          cfg: getCurrentConfig(),
                          agentId: target.targetAgentId,
                          sessionKey: primaryKey,
                          before: existingEntry,
                          after: projected.entry,
                        }))
                      ) {
                        projectedOutcomes.push(
                          invalidSessionRequest(
                            "Participants may only tighten the current effective permission policy.",
                          ),
                        );
                        continue;
                      }
                      const permissionChanged =
                        projected.entry.permissionMode !== existingEntry?.permissionMode;
                      const sandboxChanged =
                        projected.entry.sandboxMode !== existingEntry?.sandboxMode ||
                        projected.entry.nativeRuntimeConsent !==
                          existingEntry?.nativeRuntimeConsent;
                      const executionPermissions: PreparedSessionPatchExecutionPermission =
                        permissionChanged ||
                        sandboxChanged ||
                        "permissionMode" in target.fullPatch ||
                        "sandboxMode" in target.fullPatch ||
                        "nativeRuntimeConsent" in target.fullPatch
                          ? await (
                              await import("./sessions-patch-sandbox.runtime.js")
                            ).prepareSessionPatchExecutionPermissionChange({
                              client,
                              context: params.context,
                              readSessionSharing: params.readSessionSharing,
                              patch: target.fullPatch,
                              existingEntry,
                              entry: projected.entry,
                              agentId: target.targetAgentId,
                              sessionKey: primaryKey,
                              storePath: target.storePath,
                              lifecycleIdentities: target.lifecycleIdentities,
                              assertCurrent: mutationTargets[target.index]!.commitGuard,
                            })
                          : { ok: true as const };
                      if (!executionPermissions.ok) {
                        projectedOutcomes.push(executionPermissions);
                        continue;
                      }
                      runtimeSelections.push(executionPermissions);
                      target.permissionChange = executionPermissions.change;
                      const authorizationFailure = mutationTargets[target.index]!.commitGuard();
                      if (authorizationFailure) {
                        projectedOutcomes.push({ ok: false, error: authorizationFailure });
                        continue;
                      }
                      const transition = await prepareTargetArchiveTransition({
                        target,
                        entry: existingEntry,
                        primaryKey,
                        context: params.context,
                        diagnostics: params.diagnostics,
                        authorize: mutationTargets[target.index]!.commitGuard,
                        existingCheckoutOnly: archive.intent?.kind === "undo",
                      });
                      if (transition) {
                        archiveTransitions.set(target.index, transition);
                      }
                      commitGuards.add(mutationTargets[target.index]!.commitGuard);
                      if (!existingEntry && !target.fullPatch.access) {
                        commitGuards.add(creationPolicy.commitGuard(primaryKey, target.key));
                      }
                      if (executionPermissions.validate) {
                        commitGuards.add(executionPermissions.validate);
                      }
                      if (runtimeSelection.validate) {
                        commitGuards.add(runtimeSelection.validate);
                      }
                      if (
                        submittedModel &&
                        !projected.entry.lastSubmittedModel &&
                        (submittedModel.provider !== projected.entry.modelProvider ||
                          submittedModel.model !== projected.entry.model)
                      ) {
                        projected.entry.lastSubmittedModel = submittedModel;
                      }
                      const replacement = prepareSessionPatchReplacement({
                        existingEntry,
                        projectedEntry: projected.entry,
                        primaryKey,
                        canonicalKey: target.canonicalKey,
                        candidateKeys,
                        workingStore,
                        labelOwners,
                        assertCurrent: assertCommitAllowed,
                      });
                      if (replacement.replacement) {
                        if (beforeAccessPatch && replacement.replacement.accessMutation) {
                          // Stop reopens the exact database. A configured session store can be a
                          // logical path, including the legacy sessions.json alias.
                          audienceBefore.set(primaryKey, {
                            before: beforeAccessPatch,
                            storePath: target.initialTarget.readSource?.path ?? target.storePath,
                          });
                        }
                        bindArchiveUndoToReplacement(
                          archiveReceipts,
                          archive,
                          replacement.replacement,
                          replacement.outcome,
                        );
                        replacements.push(replacement.replacement);
                        const { entry } = replacement.outcome;
                        afterLifecycleCommit.push(() => cancelSupersededSnooze(target, params));
                        if (!existingEntry && params.onCreatedSessionCommitted) {
                          afterLifecycleCommit.push(() =>
                            params.onCreatedSessionCommitted?.({
                              agentId: target.targetAgentId,
                              sessionKey: primaryKey,
                              storePath: target.storePath,
                              sessionId: entry.sessionId,
                              entry,
                              lifecycleRevision: entry.lifecycleRevision,
                            }),
                          );
                        }
                      }
                      projectedOutcomes.push(replacement.outcome);
                    } catch (error) {
                      projectedOutcomes.push({
                        ok: false,
                        error: unexpectedPatchError(target.key, error),
                      });
                    }
                  }
                  return {
                    replacements,
                    archiveReceipts,
                    result: { kind: "complete", outcomes: projectedOutcomes },
                  };
                };
                const groupStore = {
                  includeArchiveUndoMarkers: Boolean(params.archiveUndo),
                  ...(storage ? { env: storage.env, retainedExecution: storage.execution } : {}),
                  onLifecycleCommitted: () => {
                    afterLifecycleCommit.forEach((apply) => apply());
                    params.onLabelCommitted?.();
                  },
                  onCommittedEntries: (entries: ReadonlyMap<string, SessionEntry>) => {
                    for (const [sessionKey, { before, storePath }] of audienceBefore) {
                      const after = entries.get(sessionKey);
                      if (
                        !after ||
                        !before.sessionId ||
                        before.sessionId !== after.sessionId ||
                        before.lifecycleRevision !== after.lifecycleRevision
                      ) {
                        continue;
                      }
                      try {
                        const currentConfig =
                          params.context.getCommittedRuntimeConfig?.() ?? getCurrentConfig();
                        const change: audienceStop.CommittedAudienceChange = {
                          context: params.context,
                          cfg: currentConfig,
                          session: {
                            ...chatRef({
                              agentId: first.targetAgentId,
                              storePath,
                              sessionKey,
                            }),
                            sessionId: before.sessionId,
                            ...(before.lifecycleRevision !== undefined
                              ? { lifecycleRevision: before.lifecycleRevision }
                              : {}),
                          },
                          before,
                          after,
                        };
                        if (audienceStop.hasNamedAudienceReduction(change)) {
                          // Start while the committed owner is still current. Stop itself
                          // owns asynchronous settlement and worker incarnation fencing.
                          const pending = runWithRetainedGatewayRootWork(() =>
                            audienceStop.requestStopForCommittedSessionAudience(change),
                          ).catch((error: unknown) => {
                            params.context.logGateway?.warn(
                              `sessions.patch: audience Stop failed: ${String(error)}`,
                            );
                          });
                          void params.context
                            .trackExecution(() => pending)
                            .catch((error: unknown) =>
                              params.context.logGateway?.warn(
                                `sessions.patch: audience Stop tracking failed: ${String(error)}`,
                              ),
                            );
                        }
                      } catch (error) {
                        // A Stop dispatch failure must not turn a committed write into rollback.
                        params.context.logGateway?.warn(
                          `sessions.patch: audience Stop could not start: ${String(error)}`,
                        );
                      }
                    }
                  },
                  afterCommitted: patchEffects.createSessionPatchCategoryRegistration(params),
                  assertCommitAllowed,
                  sessionKeys: selectedSessionKeys,
                  skipMaintenance: true,
                };
                const applyGroup = createSessionPatchGroupWriter({
                  store: groupStore,
                  followSharingRegistration: params.followSharingRegistration,
                  targets: group,
                  project: projectGroup,
                  timing: groupTiming,
                });
                let result = await applyGroup();
                if (result.kind === "model-catalog") {
                  for (const target of group) {
                    target.permissionChange?.finish();
                    target.permissionChange = undefined;
                  }
                  commitGuards.clear();
                  archiveTransitions.clear();
                  groupTiming?.mark();
                  const catalog = await catalogs.prepare(first.targetAgentId);
                  result = await applyGroup(catalog);
                }
                if (result.kind !== "complete") {
                  throw new Error("Session patch catalog preparation did not complete");
                }
                const groupOutcomes = result.outcomes;
                for (const [groupIndex, target] of group.entries()) {
                  const outcome = groupOutcomes[groupIndex]!;
                  outcomes[target.index] = outcome;
                  if (outcome.ok) {
                    recordSessionStatusModelPatchOutcome(outcome.applied);
                  }
                  if (outcome.ok && outcome.applied) {
                    modelSelection.refreshSessionPatchQueuedSelection({
                      cfg,
                      operatorPolicy: operatorAuthority?.modelPolicy,
                      entry: outcome.entry,
                      directClient,
                      patch: target.fullPatch,
                      target: byPatch.get(target)!,
                      agentId: target.targetAgentId,
                      catalog: (await catalogs.available(target.targetAgentId))?.entries,
                    });
                  }
                }
              } catch (error) {
                for (const target of group) {
                  outcomes[target.index] = {
                    ok: false,
                    error: unexpectedPatchError(target.key, error),
                  };
                }
              } finally {
                releaseRuntimeSelections();
                groupTiming?.finish();
              }
            });
            timing?.mark("permissions");
            for (const target of activePrepared) {
              const outcome = outcomes[target.index];
              if (!target.permissionChange || !outcome?.ok || !outcome.applied) {
                continue;
              }
              const error = await target.permissionChange.apply(
                outcome.entry.permissionMode ?? null,
                outcome.entry.fullAccessConsentSessionId,
              );
              if (error) {
                permissionErrors.set(target.index, error);
              }
            }
          } finally {
            timing?.mark("lifecycleFinalize");
          }
        },
      });
    } finally {
      timing?.mark("cleanup");
      for (const target of activePrepared) {
        target.permissionChange?.finish();
      }
      await releaseArchiveDrains();
    }
  }

  timing?.mark("effects");
  const archivedSessionsCommitted = await patchEffects.publishSessionPatchEffects({
    cfg,
    context: params.context,
    callerScopes,
    callerCanManageCron: callerIsAdmin,
    requesterProfileId: operatorAuthority?.profileId,
    diagnostics: params.diagnostics,
    targets: activePrepared.flatMap((target) => {
      const outcome = outcomes[target.index];
      return outcome?.ok && outcome.applied
        ? [
            {
              target,
              entry: outcome.entry,
              accessChanged: outcome.accessChanged,
              assertCurrent: () =>
                assertSessionPatchCommitAllowed({
                  personalModelSelection,
                  guards: [mutationTargets[target.index]!.commitGuard],
                  archiveTransitions: [],
                }),
            },
          ]
        : [];
    }),
  });
  timing?.finish();

  for (const [index, error] of permissionErrors) {
    outcomes[index] = { ok: false, error };
  }
  return {
    ok: true as const,
    archivedSessionsCommitted,
    operatorPolicy: operatorAuthority?.modelPolicy,
    cfg,
    outcomes: outcomes as MutationOutcome[],
    preparedByIndex,
    catalogs,
  };
}
