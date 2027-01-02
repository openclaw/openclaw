import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  normalizeSessionColorValue,
} from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE } from "../auto-reply/reply/session-fork.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import {
  createSessionEntryWithTranscript,
  type SessionEntryCreateWithTranscriptOptions,
} from "../config/sessions/session-accessor.js";
import { readSessionEntryCreationDatabaseIdentity } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import type { SessionEntryCreationOperation } from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import { SessionEntryCreationNotCommittedError } from "../config/sessions/session-creation-operation.js";
import { createSessionDiffBaselineCaptureClaim } from "../config/sessions/session-diff-baseline-capture.js";
import { buildSessionParentLink } from "../config/sessions/session-entry-lineage.js";
import { projectPublicSessionEntry } from "../config/sessions/session-entry-projection.js";
import { buildSessionCreationStamp } from "../config/sessions/session-entry-provenance.js";
import { inheritSessionSelection } from "../config/sessions/session-entry-selection.js";
import { SessionForkTooLargeError } from "../config/sessions/session-mutation-conflict-error.js";
import { waitForSessionTranscriptRebuild } from "../config/sessions/session-transcript-projection-recovery.js";
import {
  createInternalHookEvent,
  hasInternalHookListeners,
  triggerInternalHook,
} from "../hooks/internal-hooks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  isIncognitoSessionKey,
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../routing/session-key.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import { runSessionMutation } from "../sessions/session-controller.lifecycle.js";
import { recordSessionCreated } from "../sessions/session-created.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "./operator-role-policy.js";
import {
  prepareSessionCreateFilesystemRoot,
  prepareSessionForkFilesystemRoot,
} from "./server-methods/session-create-root.js";
import {
  createSessionAccessProgramValidation,
  refreshSessionPatchQueuedSelection,
} from "./server-methods/sessions-patch-model-selection.js";
import { resolveActiveParentSessionCreate } from "./session-create-active-parent.js";
import {
  completeGatewaySessionCreation,
  projectPendingSessionInitialization,
  rollbackAtomicGatewaySessionCreation,
} from "./session-create-completion.js";
import {
  buildSessionCreateSettingsPatch,
  prepareSessionCreatePermissionSelection,
  validateExistingSessionCreateSelection,
  sessionCreatePolicyAdoptionError,
} from "./session-create-existing-selection.js";
import { prepareGatewaySessionFork } from "./session-create-fork.js";
import {
  inheritSessionCreateParentFields,
  isStandaloneSessionCreate,
  prepareSessionCreateParent,
  resolveSessionCreateInheritance,
  resolveSpawnPolicy,
} from "./session-create-inheritance.js";
import {
  resolveSessionCreateTrustedOwners,
  validateFreshSessionConstraints,
  validateSessionCreateTarget,
  withInitialSessionTranscript,
} from "./session-create-initial-assistant.js";
import { buildDashboardSessionKey, resolveSessionCreateTargetKey } from "./session-create-key.js";
import { buildSessionCreateLifecycleTargets } from "./session-create-lifecycle-targets.js";
import {
  prepareSessionCreateRuntimeSelection,
  resolveSessionCreationCommitGuard,
  prepareSessionCreateDefaultAccount,
  prepareSessionCreateModelSelection,
  projectSessionCreateSpawnModelSelection,
  resolveSessionCreateModelInputError,
} from "./session-create-model-selection.js";
import { tryResetGatewaySessionForCreation } from "./session-create-reset.js";
import type {
  CreatedGatewaySession,
  CreateGatewaySessionParams,
  CreateGatewaySessionResult,
  GatewaySessionCommitResult,
  PreparedGatewaySessionLifecycle,
} from "./session-create-service.types.js";
import {
  readRequestedSessionCreateTarget,
  readSessionCreateTarget,
  withSessionCreateAdmission,
  validateSessionCreateIncognitoTarget,
} from "./session-create-target.js";
import { resolveSessionCreateVisibility } from "./session-create-visibility.js";
import { createsIndependentSession } from "./session-creation-provenance.js";
import {
  prepareGatewaySessionLifecycleTargets,
  projectPreparedSessionWorkspace,
  resolveSessionCreateLifecycleIntentError,
  resolveSessionCreateIncognitoIntentError,
  resolveSessionCreateChildIntentError,
  rollbackGatewaySessionPreparation,
} from "./session-lifecycle-preparation.js";
import { loadSessionLifecycleRuntime } from "./session-lifecycle-runtime-loader.js";
import { recordSessionOperatorSource } from "./session-operator-sources.js";
import { resolvePluginSessionOwnershipError } from "./session-plugin-ownership.js";
import { prepareSessionPublicShareGrant } from "./session-publication-grant.js";
import * as sessionAgent from "./session-request-agent.js";
import {
  invalidSessionRequest,
  sessionCreationFailure,
  unavailableSessionRequest,
} from "./session-request-error.js";
import {
  loadGatewaySessionEntryReadOnlyInWorker,
  resolveGatewaySessionStoreTargetInWorker,
} from "./session-utils-store-worker.js";
import type { GatewaySessionStoreTarget } from "./session-utils-store.types.js";
import { isPersistentSidebarSession } from "./sessions-patch-lifecycle-flags.js";
import { projectSessionsPatchEntry } from "./sessions-patch.js";

export class SessionCreationNotCommittedError extends Error {
  constructor(cause: unknown) {
    super("session creation failed before write admission", { cause });
  }
}

const log = createSubsystemLogger("gateway/session-create");

export async function createGatewaySession(
  params: CreateGatewaySessionParams,
): Promise<CreateGatewaySessionResult> {
  let storageStarted = false;
  const catalogInitialization = params.initialCatalogContinuation && params.atomicInitialization;
  try {
    const result = await withSessionCreateAdmission(params, (admitted, agentId, generatedKey) =>
      createGatewaySessionInScope(admitted, agentId, generatedKey, () => {
        storageStarted = true;
      }),
    );
    return !result.ok && !storageStarted && catalogInitialization
      ? { ...result, initializationNotCommitted: true }
      : result;
  } catch (error) {
    if (
      catalogInitialization &&
      !hasSqliteWorkerOutcomeUnknown(error) &&
      (!storageStarted || error instanceof SessionEntryCreationNotCommittedError)
    ) {
      throw new SessionCreationNotCommittedError(
        error instanceof SessionEntryCreationNotCommittedError ? error.cause : error,
      );
    }
    throw error;
  }
}

async function createGatewaySessionInScope(
  params: CreateGatewaySessionParams,
  agentId: string,
  generatedKey?: string,
  startStorage?: () => void,
): Promise<CreateGatewaySessionResult> {
  const { personalAccountDefaults, onPhase } = params;
  let operatorAuthority: AdmittedRunOperatorAuthority | undefined;
  let assertPreparedTargetCurrent: (() => void) | undefined;
  let creationOperation: SessionEntryCreationOperation | undefined;
  let createdTargetCommitted = false;
  let assertPermissionDefaultCurrent: (() => void) | undefined;
  let bindPreparedCreation: SessionEntryCreateWithTranscriptOptions["bindCreation"];
  const modelInputError = resolveSessionCreateModelInputError(params);
  if (modelInputError) {
    return { ok: false, error: modelInputError };
  }
  let validateRuntimeSelection: (() => ErrorShape | undefined) | undefined;
  let validateVisibility: (() => ErrorShape | undefined) | undefined;
  let releaseRuntimeSelection: (() => void) | undefined;
  const commitGuard = resolveSessionCreationCommitGuard(params, {
    readOperatorAuthority: () => operatorAuthority,
    assertPreparedTargetCurrent: () => assertPreparedTargetCurrent?.(),
    validateSelection: () => validateRuntimeSelection?.(),
    isCreationCommitted: () => createdTargetCommitted,
    assertPermissionDefaultCurrent: () => assertPermissionDefaultCurrent?.(),
    validateVisibility: () => validateVisibility?.(),
  });
  commitGuard?.();
  const displayName = truncateUtf16Safe(params.displayName?.trim() ?? "", 500).trimEnd();
  const label = normalizeOptionalString(params.label);
  const requestedKey = normalizeOptionalString(params.key);
  const parentSessionKey = normalizeOptionalString(params.parentSessionKey);
  const projectId = normalizeOptionalString(params.projectId);
  const pendingProjectGitUrl = normalizeOptionalString(params.pendingProjectGitUrl);
  const requestedToolOverrides = params.toolOverrides !== undefined;
  const catalogModel = normalizeOptionalString(params.catalogTarget?.model);
  const catalogAgentRuntime = normalizeOptionalAgentRuntimeId(params.catalogTarget?.agentRuntime);
  const catalogPluginOwnerId = normalizeOptionalString(params.catalogTarget?.pluginOwnerId);
  if (params.catalogTarget && (!catalogModel || !catalogAgentRuntime || !catalogPluginOwnerId)) {
    return invalidSessionRequest("invalid catalog session target");
  }
  const lifecycleIntentError = resolveSessionCreateLifecycleIntentError(params, parentSessionKey);
  if (lifecycleIntentError) {
    return { ok: false, error: lifecycleIntentError };
  }
  const explicitTargetKey = resolveSessionCreateTargetKey({
    cfg: params.cfg,
    agentId,
    requestedKey,
  });
  const explicitIncognito = isIncognitoSessionKey(explicitTargetKey);
  if (explicitIncognito || params.incognito === true) {
    const incognitoTarget = await validateSessionCreateIncognitoTarget(
      params,
      agentId,
      explicitTargetKey,
      commitGuard,
    );
    if (!incognitoTarget.ok) {
      return incognitoTarget;
    }
  }
  if (
    params.catalogTarget &&
    explicitTargetKey &&
    !explicitTargetKey.startsWith(`agent:${agentId}:dashboard:`)
  ) {
    return invalidSessionRequest("catalog sessions require a generated dashboard key");
  }

  const { authorizedHarnessCreation, authorizedPluginCreation } = resolveSessionCreateTrustedOwners(
    params,
    explicitTargetKey,
  );
  if (params.initialEntry?.pluginOwnerId && !authorizedPluginCreation) {
    return invalidSessionRequest("trusted plugin session owner is not authorized");
  }
  const explicitTarget =
    params.requestedTarget?.canonicalKey === explicitTargetKey &&
    params.requestedTarget?.agentId === agentId
      ? params.requestedTarget
      : await readRequestedSessionCreateTarget(params, agentId, explicitTargetKey);
  const initialTargetEntry = explicitTarget?.entry;
  if (params.deferInitialization && initialTargetEntry) {
    return invalidSessionRequest("deferred initialization requires a new ordinary session");
  }
  const initialTargetError = validateSessionCreateTarget(
    explicitTargetKey,
    initialTargetEntry,
    authorizedHarnessCreation,
  );
  if (initialTargetError) {
    return initialTargetError;
  }
  if (params.sidebarRoot && isSubagentSessionKey(explicitTargetKey)) {
    return invalidSessionRequest(
      "cannot place a hidden subagent run at the top level; use a persistent session instead",
    );
  }

  const childIntentError = resolveSessionCreateChildIntentError(params, parentSessionKey);
  if (childIntentError) {
    return { ok: false, error: childIntentError };
  }
  let canonicalParentSessionKey: string | undefined;
  let parentSessionEntry: SessionEntry | undefined;
  let parentSelectedAgentId: string | undefined;
  let parentSessionTarget: GatewaySessionStoreTarget | undefined;
  if (parentSessionKey) {
    const parentRequestedAgent = sessionAgent.resolveRequestedSessionAgentId(
      params.cfg,
      parentSessionKey,
      !parseAgentSessionKey(parentSessionKey) &&
        ["global", "unknown"].includes(parentSessionKey.toLowerCase())
        ? params.agentId
        : undefined,
    );
    if (!parentRequestedAgent.ok) {
      return parentRequestedAgent;
    }
    parentSelectedAgentId = parentRequestedAgent.agentId;
    const parent = await prepareSessionCreateParent({
      params,
      key: parentSessionKey,
      agentId: parentSelectedAgentId,
      assertCurrent: commitGuard,
    });
    if (!parent.ok) {
      return parent;
    }
    canonicalParentSessionKey = parent.canonicalKey;
    parentSessionEntry = parent.entry;
    parentSessionTarget = parent.target;
  }
  if (
    params.activeParentFork &&
    (params.fork !== true ||
      parentSelectedAgentId !== agentId ||
      (
        await resolveGatewaySessionStoreTargetInWorker({
          cfg: params.cfg,
          key: params.activeParentFork.requesterSessionKey,
          agentId,
          assertActive: commitGuard,
        })
      ).canonicalKey !== canonicalParentSessionKey)
  ) {
    return invalidSessionRequest("active fork parent must match the same-agent requester");
  }
  const parentIncognito =
    parentSessionEntry?.incognito === true || isIncognitoSessionKey(canonicalParentSessionKey);
  const incognito = params.incognito === true || parentIncognito;
  const incognitoIntentError = resolveSessionCreateIncognitoIntentError({
    incognito,
    parentIncognito,
    parentSessionKey: canonicalParentSessionKey,
    targetKey: explicitTargetKey,
    requestingOperatorScopes: params.requestingOperatorScopes,
  });
  if (incognitoIntentError) {
    return { ok: false, error: incognitoIntentError };
  }

  const targetSessionKey =
    explicitTargetKey ?? generatedKey ?? buildDashboardSessionKey(agentId, { incognito });
  const target =
    explicitTarget ??
    (await resolveGatewaySessionStoreTargetInWorker({
      cfg: params.cfg,
      key: targetSessionKey,
      agentId,
      assertActive: commitGuard,
    }));
  const followRegistration: SessionEntryCreateWithTranscriptOptions["followRegistration"] = (
    change,
  ) =>
    params.followSharingRegistration?.(
      { agentId: target.agentId, sessionKey: target.canonicalKey },
      change,
    );
  const initializingSessionFailure = () =>
    unavailableSessionRequest(
      `Session ${target.canonicalKey} is still initializing; retry creation later.`,
    );
  if (explicitTargetKey && target.canonicalKey === canonicalParentSessionKey) {
    return invalidSessionRequest("sessions.create key must differ from parentSessionKey");
  }
  if (explicitTargetKey && !params.initialEntry) {
    if (initialTargetEntry?.initializationPending === true) {
      return initializingSessionFailure();
    }
  }
  const independent = createsIndependentSession(params.creation);
  const standaloneRoot = isStandaloneSessionCreate(params, {
    parentSessionKey: independent ? undefined : parentSessionKey,
    incognito,
    targetSessionKey,
    mainSessionKey: resolveAgentMainSessionKey({ cfg: params.cfg, agentId }),
  });

  const authorityTargets = params.operatorAuthority
    ? [
        { target, entry: initialTargetEntry },
        ...(parentSessionTarget
          ? [{ target: parentSessionTarget, entry: parentSessionEntry }]
          : []),
      ]
    : [];
  const operatorReady = params.operatorAuthority?.then((captured) => {
    operatorAuthority = captured?.authority;
  });
  onPhase?.("admission");
  await using targetCustody = prepareGatewaySessionLifecycleTargets({
    cfg: params.cfg,
    targets: authorityTargets,
    getCurrentConfig: params.getCurrentConfig,
    ...(operatorReady && !incognito
      ? {
          creation: {
            ready: operatorReady,
            assertCurrent: () => commitGuard?.(),
            followRegistration,
            selectTargetInLifecycle: Boolean(
              explicitTargetKey && !initialTargetEntry && !params.initialEntry,
            ),
          },
        }
      : {}),
  });
  let preparedCreation:
    | Awaited<ReturnType<typeof targetCustody.prepareCreationTargets>>
    | undefined;
  if (operatorReady) {
    assertPreparedTargetCurrent = targetCustody.assertCurrent;
    try {
      await operatorReady;
    } catch (error) {
      return { ok: false, error: errorShape(ErrorCodes.FORBIDDEN, formatErrorMessage(error)) };
    }
    preparedCreation = await targetCustody.prepareCreationTargets(() => createdTargetCommitted);
    bindPreparedCreation = preparedCreation.bindCreation;
    assertPreparedTargetCurrent = preparedCreation.assertCurrent;
    commitGuard?.();
  }

  const reset = tryResetGatewaySessionForCreation(params, {
    parentSessionKey: canonicalParentSessionKey,
    parentSelectedAgentId,
    agentId,
    parentIncognito,
    requestedKey,
    requestedToolOverrides,
    commitGuard,
  });
  if (reset) {
    return await reset;
  }

  let createdContext: CreatedGatewaySession | undefined;
  let atomicTarget:
    | { session: CreatedGatewaySession; expectedEntry: InternalSessionEntry }
    | undefined;
  let createdNewEntry = false;
  let preparedLifecycle: PreparedGatewaySessionLifecycle | undefined;
  let lifecyclePreparationCommitted = false;
  const holdParentLifecycle =
    params.creation?.via === "spawn" ||
    params.emitCommandHooks === true ||
    params.fork === true ||
    params.authorizedPluginId !== undefined;
  const creatorSessionId = independent ? parentSessionEntry?.sessionId : undefined;
  const creatorSession =
    canonicalParentSessionKey && creatorSessionId
      ? {
          sessionKey: canonicalParentSessionKey,
          sessionId: creatorSessionId,
          requesterSenderIsOwner: params.creation?.requesterSenderIsOwner === true,
          spawnDepth: params.spawnDepth ?? 1,
          ...(params.creation?.startedByAutomation ? { startedByAutomation: true as const } : {}),
          ...(params.creation?.scopeLimit ? { scopeLimit: params.creation.scopeLimit } : {}),
        }
      : undefined;
  const spawnToolPolicy = resolveSpawnPolicy(params, canonicalParentSessionKey, parentSessionEntry);
  const createChildSession = async (): Promise<GatewaySessionCommitResult> => {
    commitGuard?.();
    if (preparedCreation) {
      onPhase?.("targetPreparation");
      await preparedCreation.enterCreationLifecycle();
      commitGuard?.();
    }
    onPhase?.("entry");
    let currentParentSessionEntry = parentSessionEntry;
    let emitParentResetHooks = params.emitCommandHooks === true;
    if (canonicalParentSessionKey && parentSessionTarget && holdParentLifecycle) {
      const currentParent = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg: params.cfg,
        key: canonicalParentSessionKey,
        ...(parentSelectedAgentId ? { agentId: parentSelectedAgentId } : {}),
        assertActive: commitGuard,
      });
      const currentParentEntry = currentParent.entry;
      if (
        !currentParentEntry?.sessionId ||
        currentParentEntry.sessionId !== parentSessionEntry?.sessionId ||
        currentParentEntry.lifecycleRevision !== parentSessionEntry?.lifecycleRevision
      ) {
        return invalidSessionRequest(
          `Parent session ${parentSessionKey} changed before child creation; retry.`,
        );
      }
      currentParentSessionEntry = currentParentEntry;
      const parentOwnershipError = resolvePluginSessionOwnershipError({
        action: params.fork === true ? "fork" : "link",
        entry: currentParentEntry,
        key: canonicalParentSessionKey,
        pluginOwnerId: params.authorizedPluginId,
      });
      if (parentOwnershipError) {
        return { ok: false, error: parentOwnershipError };
      }
      if (
        (params.emitCommandHooks === true || params.fork === true) &&
        isModelSelectionLocked(currentParentEntry)
      ) {
        return invalidSessionRequest(MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
      }
      const activeParent = resolveActiveParentSessionCreate(params, {
        storePath: parentSessionTarget.storePath,
        sessionKey: canonicalParentSessionKey,
        sessionId: currentParentEntry.sessionId,
        agentId: parentSessionTarget.agentId,
      });
      emitParentResetHooks = activeParent.emitParentResetHooks;
      if (activeParent.blocked) {
        return unavailableSessionRequest(
          `Parent session ${parentSessionKey} is still active; try again in a moment.`,
        );
      }
    }

    if (canonicalParentSessionKey && parentSessionTarget && emitParentResetHooks) {
      const parentEntry = currentParentSessionEntry;
      const parentAgentId = normalizeAgentId(
        parentSelectedAgentId ?? resolveAgentIdFromSessionKey(canonicalParentSessionKey) ?? agentId,
      );
      const workspaceDir = resolveAgentWorkspaceDir(params.cfg, parentAgentId);
      if (hasInternalHookListeners("command", "new")) {
        params.markEffects?.();
        await triggerInternalHook(
          createInternalHookEvent("command", "new", canonicalParentSessionKey, {
            agentId: parentAgentId,
            sessionEntry: parentEntry,
            previousSessionEntry: parentEntry,
            commandSource: params.commandSource,
            cfg: params.cfg,
            storePath: parentSessionTarget.storePath,
            workspaceDir,
          }),
        );
      }
      const { emitGatewayBeforeResetPluginHook } = await loadSessionLifecycleRuntime();
      await emitGatewayBeforeResetPluginHook({
        cfg: params.cfg,
        key: canonicalParentSessionKey,
        target: parentSessionTarget,
        storePath: parentSessionTarget.storePath,
        entry: parentEntry,
        reason: "new",
        beforeRun: params.markEffects,
      });
    }

    const { creation, ownerAssignment: inheritedSpawnOwner } = resolveSessionCreateInheritance({
      request: params,
      parent: { entry: currentParentSessionEntry, target: parentSessionTarget },
    });
    const targetRead = await readSessionCreateTarget(
      { ...params, commitGuard },
      target,
      initialTargetEntry?.sessionId,
      targetLifecycleIdentities,
      operatorAuthority,
    );
    commitGuard?.();
    if (!targetRead.ok) {
      return targetRead;
    }
    const currentTargetEntry = targetRead.value;
    const visibilityAdmission = resolveSessionCreateVisibility(
      params,
      currentTargetEntry,
      currentParentSessionEntry,
    );
    if (!visibilityAdmission.ok) {
      return visibilityAdmission;
    }
    const permission = prepareSessionCreatePermissionSelection(params, {
      agentId: target.agentId,
      existingEntry: currentTargetEntry,
      creation,
      operatorAuthority,
    });
    if (!permission.ok) {
      return permission;
    }
    assertPermissionDefaultCurrent = permission.assertCurrent;
    const creationSandbox =
      creation?.sandbox ?? (creation ? resolveCreatorSandbox(params.cfg, creation) : undefined);
    const sandboxRequired =
      currentTargetEntry?.sandbox === "required" || creationSandbox === "required";
    const forkWorkspace =
      params.fork === true &&
      currentParentSessionEntry &&
      !currentTargetEntry &&
      parentSessionTarget?.agentId === target.agentId &&
      !projectId &&
      !params.spawnedCwd &&
      !params.sessionRoot &&
      !params.execNode &&
      !params.deviceFolder &&
      !params.prepareLifecycle &&
      !params.pendingWorktree &&
      !params.pendingProjectGitUrl
        ? await prepareSessionForkFilesystemRoot({
            cfg: params.cfg,
            parent: currentParentSessionEntry,
            targetAgentId: target.agentId,
            sessionKey: target.canonicalKey,
            sandboxRequired,
          })
        : undefined;
    commitGuard();
    if (forkWorkspace && !forkWorkspace.ok) {
      return { ok: false, error: forkWorkspace.error };
    }
    const inheritedWorkspace = forkWorkspace?.value;
    const requestedRoot = normalizeOptionalString(params.spawnedCwd ?? params.sessionRoot);
    if (sandboxRequired && requestedRoot && !params.execNode) {
      const root = await prepareSessionCreateFilesystemRoot({
        cfg: params.cfg,
        enforceSandboxContainment: true,
        sandboxRequired,
        requestedProjectId: projectId,
        sessionCwd: requestedRoot,
        sessionKey: target.canonicalKey,
        targetAgentId: target.agentId,
      });
      commitGuard();
      if (!root.ok) {
        return { ok: false, error: root.error };
      }
    }
    const modelSelection = prepareSessionCreateModelSelection({
      cfg: params.cfg,
      agentId: target.agentId,
      input:
        params.catalogTarget ??
        (params.model ? { model: params.model, agentRuntime: params.agentRuntime } : undefined),
      parentEntry: currentParentSessionEntry,
      preparedModelSelection: params.preparedModelSelection?.ref,
      operatorAuthority,
    });
    if (!modelSelection.ok) {
      return modelSelection;
    }
    validateRuntimeSelection = modelSelection.validate;
    commitGuard?.();
    onPhase?.("worktree");
    const preparationResult = params.prepareLifecycle
      ? await params.prepareLifecycle({
          agentId: target.agentId,
          entry: currentTargetEntry,
          key: target.canonicalKey,
          storePath: target.storePath,
          titleModelSelection: modelSelection.selection,
          projectId,
          sandboxRequired,
        })
      : undefined;
    if (preparationResult && !preparationResult.ok) {
      return { ok: false, error: preparationResult.error };
    }
    preparedLifecycle = preparationResult?.value;
    const pendingWorktree = preparedLifecycle?.pendingWorktree ?? params.pendingWorktree;
    const spawnedCwd = normalizeOptionalString(
      preparedLifecycle?.spawnedCwd ?? params.spawnedCwd ?? inheritedWorkspace?.spawnedCwd,
    );
    const sessionRoot = normalizeOptionalString(
      preparedLifecycle?.sessionRoot ??
        params.sessionRoot ??
        inheritedWorkspace?.sessionRoot ??
        params.defaultSessionRoot,
    );
    const runtimeCwd = spawnedCwd ?? sessionRoot;

    const loadModelCatalog = params.loadGatewayModelCatalogSnapshot;
    let preparedModelCatalog: ModelCatalogSnapshot | undefined;
    onPhase?.("snapshot");
    if (incognito) {
      params.markEffects?.();
    }
    startStorage?.();
    const created = await createSessionEntryWithTranscript<ErrorShape>(
      {
        agentId: target.agentId,
        sessionKey: target.canonicalKey,
        storePath: target.storePath,
      },
      async ({ existingEntry, targetEntry, labelInUse }) => {
        if (!existingEntry) {
          const creationError = authorizeGatewaySessionCreation({
            cfg: params.cfg,
            agentId: target.agentId,
            ...(operatorAuthority
              ? { authority: operatorAuthority }
              : params.operatorRoleActor
                ? { actor: params.operatorRoleActor }
                : { profileId: params.requestingOperatorProfileId }),
          });
          if (creationError) {
            return { ok: false, error: creationError };
          }
        }
        const targetError = validateSessionCreateTarget(
          target.canonicalKey,
          existingEntry,
          authorizedHarnessCreation,
        );
        if (targetError) {
          return targetError;
        }
        const freshSessionError = validateFreshSessionConstraints({
          params,
          existingEntry,
          sessionKey: target.canonicalKey,
          hasWorkspacePreparation: Boolean(pendingProjectGitUrl || pendingWorktree),
          hasSpawnToolPolicy: Boolean(spawnToolPolicy),
        });
        if (freshSessionError) {
          return freshSessionError;
        }
        const visibility = resolveSessionCreateVisibility(
          params,
          existingEntry,
          currentParentSessionEntry,
        );
        if (!visibility.ok) {
          return visibility;
        }
        if (!existingEntry && visibility.value) {
          validateVisibility = () => {
            const current = resolveSessionCreateVisibility(
              params,
              undefined,
              currentParentSessionEntry,
            );
            return current.ok ? undefined : current.error;
          };
        }
        createdNewEntry = existingEntry === undefined;
        const requestedModel = normalizeOptionalString(params.model);
        const requestedContextWindow = normalizeOptionalString(params.contextWindow);
        const requestedThinkingLevel = normalizeOptionalString(params.thinkingLevel);
        const requestedFastMode = params.fastMode;
        if (existingEntry?.sessionId && params.allowExistingModelSelection !== true) {
          const selectionError = await validateExistingSessionCreateSelection(params, {
            agentId: target.agentId,
            sessionKey: target.canonicalKey,
            existingEntry,
          });
          if (selectionError) {
            return { ok: false, error: selectionError };
          }
        }
        const patched = await projectSessionsPatchEntry({
          cfg: params.cfg,
          existingEntry: targetEntry,
          validationSelection:
            currentParentSessionEntry &&
            !requestedModel &&
            !params.catalogTarget &&
            (requestedContextWindow || requestedThinkingLevel)
              ? inheritSessionSelection(currentParentSessionEntry)
              : undefined,
          isLabelInUse: () => labelInUse,
          storeKey: target.canonicalKey,
          agentId: target.agentId,
          recordFullAccessConsent:
            params.recordFullAccessConsent === true && params.permissionMode === "full",
          preparedSessionRoot: sessionRoot,
          preparedAgentRuntime: catalogAgentRuntime,
          patch: buildSessionCreateSettingsPatch(
            { ...params, permissionMode: permission.mode },
            {
              key: target.canonicalKey,
              label,
              model: catalogModel ?? requestedModel,
              contextWindow: requestedContextWindow,
              thinkingLevel: requestedThinkingLevel,
              fastMode: requestedFastMode,
            },
          ),
          loadGatewayModelCatalogSnapshot: loadModelCatalog
            ? async () => {
                preparedModelCatalog = await loadModelCatalog();
                return preparedModelCatalog;
              }
            : undefined,
          authorizedAgentHarnessId: params.authorizedAgentHarnessId,
          personalModelSelection: params.personalModelSelection,
          operatorAuthority,
          preparedModelSelection: params.preparedModelSelection?.ref,
        });
        if (!patched.ok) {
          return patched;
        }
        const adoptionError = sessionCreatePolicyAdoptionError(
          existingEntry,
          patched.entry,
          params,
        );
        if (adoptionError) {
          return invalidSessionRequest(adoptionError);
        }
        const execNode = normalizeOptionalString(params.execNode);
        const execCwd = normalizeOptionalString(params.execCwd);
        const initialAgentHarnessId = params.initialEntry
          ? normalizeOptionalString(params.initialEntry.agentHarnessId)
          : undefined;
        const initialColor = params.initialEntry?.color
          ? normalizeSessionColorValue(params.initialEntry.color)
          : null;
        if (params.initialEntry && !initialAgentHarnessId && !authorizedPluginCreation) {
          return invalidSessionRequest(
            params.initialEntry?.agentHarnessId !== undefined
              ? "initial agentHarnessId must be non-empty"
              : "trusted initial session state requires an authorized owner",
          );
        }
        const catalogResolvedModel = params.catalogTarget
          ? resolveSessionModelRef(params.cfg, patched.entry, target.agentId)
          : undefined;
        const projectWorkspace = (entry: InternalSessionEntry) =>
          projectPreparedSessionWorkspace(existingEntry, {
            entry,
            setupDatabaseIdentity:
              preparedLifecycle?.worktreeSetupSource && creationOperation
                ? readSessionEntryCreationDatabaseIdentity(creationOperation, {
                    agentId: target.agentId,
                    sessionKey: target.canonicalKey,
                  })
                : undefined,
            projectId,
            pendingProjectGitUrl,
            pendingWorktree,
            spawnedCwd,
            preparedLifecycle,
          });
        const pendingForkSetup =
          params.fork &&
          createdNewEntry &&
          pendingWorktree &&
          preparedLifecycle?.worktreeSetupSource;
        const initializedEntry: InternalSessionEntry = {
          ...patched.entry,
          ...inheritedWorkspace,
          ...(createdNewEntry && displayName ? { displayName } : {}),
          ...(createdNewEntry && params.firstRunWelcome
            ? { pendingFirstRunWelcome: params.firstRunWelcome }
            : {}),
          ...projectSessionCreateSpawnModelSelection({
            entry: patched.entry,
            creation: params.creation,
            requestedModel,
            createdNewEntry,
          }),
          ...(existingEntry === undefined && patched.entry.delivery === undefined
            ? { delivery: normalizeSessionDeliveryState() }
            : {}),
          ...(creation && createdNewEntry
            ? buildSessionCreationStamp({
                ...creation,
                creatorSession,
                sandbox: creationSandbox,
                incognito,
              })
            : {}),
          ...(createdNewEntry && inheritedSpawnOwner ? { owner: inheritedSpawnOwner } : {}),
          ...(visibility.value && createdNewEntry ? { visibility: visibility.value } : {}),
          ...(pendingForkSetup ? {} : projectWorkspace(patched.entry)),
          ...(catalogResolvedModel && catalogAgentRuntime
            ? {
                providerOverride: catalogResolvedModel.provider,
                modelOverride: catalogResolvedModel.model,
                modelOverrideSource: "user" as const,
                modelOverrideRouteResolution: "resolved" as const,
                agentRuntimeOverride: catalogAgentRuntime,
                modelSelectionLocked: true,
                pluginOwnerId: catalogPluginOwnerId,
              }
            : {}),
          ...(params.deviceFolder ? { deviceFolder: { ...params.deviceFolder } } : {}),
          ...(execNode ? { execHost: "node", execNode, ...(execCwd ? { execCwd } : {}) } : {}),
          ...(createdNewEntry &&
          params.armSessionDiffBaselineCapture &&
          !execNode &&
          !params.deviceFolder
            ? {
                sessionDiffBaselineCapture: createSessionDiffBaselineCaptureClaim(),
              }
            : {}),
          ...(initialAgentHarnessId ? { agentHarnessId: initialAgentHarnessId } : {}),
          ...(initialColor ? { color: initialColor } : {}),
          ...(createdNewEntry && params.authorizedPluginId && !params.catalogTarget
            ? { pluginOwnerId: params.authorizedPluginId }
            : {}),
          ...(authorizedPluginCreation && params.initialEntry?.providerOverride
            ? { providerOverride: params.initialEntry.providerOverride }
            : {}),
          ...(authorizedPluginCreation && params.initialEntry?.modelOverride
            ? { modelOverride: params.initialEntry.modelOverride }
            : {}),
          ...(authorizedPluginCreation && params.initialEntry?.modelOverrideRouteResolution
            ? { modelOverrideRouteResolution: params.initialEntry.modelOverrideRouteResolution }
            : {}),
          ...(authorizedPluginCreation && params.initialEntry?.cliSessionBindings
            ? { cliSessionBindings: structuredClone(params.initialEntry.cliSessionBindings) }
            : {}),
          ...projectPendingSessionInitialization(params),
          ...(params.initialEntry?.modelSelectionLocked === true
            ? { modelSelectionLocked: true }
            : {}),
          ...(params.initialEntry?.pluginExtensions !== undefined
            ? { pluginExtensions: structuredClone(params.initialEntry.pluginExtensions) }
            : {}),
          ...(createdNewEntry && params.initialCatalogContinuation
            ? {
                pluginExtensions: {
                  ...params.initialEntry?.pluginExtensions,
                  [params.initialCatalogContinuation.catalogId]: {
                    catalogContinuation: structuredClone(params.initialCatalogContinuation),
                  },
                },
              }
            : {}),
          ...(existingEntry === undefined
            ? { spawnDepth: creatorSession ? 0 : (params.spawnDepth ?? 0) }
            : {}),
          ...(existingEntry === undefined ? spawnToolPolicy : {}),
          ...(existingEntry === undefined && incognito ? { incognito: true as const } : {}),
        };
        const explicitParentSessionKey =
          (creatorSession ? undefined : canonicalParentSessionKey) ??
          normalizeOptionalString(initializedEntry.parentSessionKey);
        const newStandaloneRoot = createdNewEntry && standaloneRoot && !explicitParentSessionKey;
        const entry: InternalSessionEntry = {
          ...initializedEntry,
          ...inheritSessionCreateParentFields({
            parent: currentParentSessionEntry,
            overrides: params,
            newExplicitChild: createdNewEntry && Boolean(canonicalParentSessionKey),
            newStandaloneRoot,
            newChatRoot:
              newStandaloneRoot && (creation?.via === "operator" || Boolean(creatorSession)),
            selectedModel: initializedEntry.modelOverride,
          }),
          ...buildSessionParentLink({
            parentSessionKey: explicitParentSessionKey,
            parent: explicitParentSessionKey ? currentParentSessionEntry : undefined,
            captureSpawnAuthority:
              createdNewEntry && params.creation?.via === "spawn" && Boolean(spawnToolPolicy),
            requesterSenderIsOwner: params.creation?.requesterSenderIsOwner,
          }),
          ...(createdNewEntry && params.sidebarRoot ? { sidebarRoot: true } : {}),
        };
        if (
          createdNewEntry &&
          params.nestUnderParent &&
          explicitParentSessionKey &&
          currentParentSessionEntry &&
          parentSelectedAgentId === target.agentId &&
          !entry.category &&
          isPersistentSidebarSession(params.cfg, target.canonicalKey, entry) &&
          isPersistentSidebarSession(
            params.cfg,
            explicitParentSessionKey,
            currentParentSessionEntry,
          )
        ) {
          entry.$sidebarParentKey = explicitParentSessionKey;
        }
        let validateAccountModel: (() => ErrorShape | undefined) | undefined;
        if (params.fork !== true) {
          if (createdNewEntry && !entry.authProfileOverride && personalAccountDefaults) {
            const account = await prepareSessionCreateDefaultAccount({
              cfg: params.cfg,
              agentId: target.agentId,
              entry,
              defaults: personalAccountDefaults,
              operatorAuthority,
              resetToDefault: params.model === undefined && !params.catalogTarget,
              assertCurrent: commitGuard,
            });
            if (!account.ok) {
              return account;
            }
            validateAccountModel = account.validate;
            validateRuntimeSelection = account.validate;
            commitGuard?.();
            if (account.profileId) {
              entry.authProfileOverride = account.profileId;
              entry.authProfileOverrideSource = "user-link";
              delete entry.authProfileOverrideCompactionCount;
            }
          }
        }
        const validateSelection = createSessionAccessProgramValidation({
          operatorAuthority,
          entry,
          validateModelSelection:
            validateAccountModel ?? patched.validateModelSelection ?? modelSelection.validate,
        });
        const runtimeSelection = await prepareSessionCreateRuntimeSelection({
          request: params,
          operatorAuthority,
          agentId: target.agentId,
          sessionKey: target.canonicalKey,
          storePath: target.storePath,
          existingEntry,
          entry,
          catalog: preparedModelCatalog,
          validateModelSelection: validateSelection,
        });
        if (!runtimeSelection.ok) {
          return runtimeSelection;
        }
        releaseRuntimeSelection?.();
        releaseRuntimeSelection = runtimeSelection.release;
        validateRuntimeSelection = runtimeSelection.validate;
        if (params.childSessionPublication) {
          params.childSessionPublication.claim({
            sessionKey: target.canonicalKey,
            entry,
            parentSessionKey: canonicalParentSessionKey,
            parent: currentParentSessionEntry,
            isNew: createdNewEntry,
            fork: params.fork,
          });
          entry.publicShare = prepareSessionPublicShareGrant(entry, target.canonicalKey);
        }
        if (params.fork !== true) {
          const prepared = withInitialSessionTranscript(patched, entry, params, {
            cwd: runtimeCwd,
            isNew: createdNewEntry,
          });
          if (params.beforeCreateCommit) {
            await params.beforeCreateCommit(prepared.entry, createdNewEntry);
          }
          return prepared;
        }
        if (!canonicalParentSessionKey || !currentParentSessionEntry || !parentSessionTarget) {
          return unavailableSessionRequest("failed to resolve parent session for fork");
        }
        const forkResult = await prepareGatewaySessionFork({
          request: params,
          target,
          entry,
          existingEntry,
          parent: { entry: currentParentSessionEntry, target: parentSessionTarget },
          commitGuard,
          withCommit: preparedLifecycle?.withCommit,
          creationOperation,
        });
        if (!forkResult.ok) {
          return forkResult;
        }
        if (pendingForkSetup) {
          Object.assign(forkResult.entry, projectWorkspace(forkResult.entry));
        }
        return { ...patched, ...forkResult };
      },
      {
        onPhase,
        ...(params.initialCatalogContinuation && params.atomicInitialization
          ? { certifyNotCommitted: true as const }
          : {}),
        creationOperation: params.creationOperation,
        label: creation?.via === "spawn" && creation.unclaimedLabel ? undefined : label,
        ...(params.initialEntry
          ? {
              activeSessionKey: target.canonicalKey,
              requireWriteSuccess: true,
            }
          : {}),
        commitGuard,
        followRegistration,
        ...(bindPreparedCreation || params.bindSharingCreation
          ? {
              bindCreation: (operation) => {
                commitGuard?.();
                bindPreparedCreation?.(operation);
                params.bindSharingCreation?.(operation);
                creationOperation = operation;
              },
            }
          : {}),
        ...(preparedLifecycle?.withCommit ? { withCommit: preparedLifecycle.withCommit } : {}),
        ...(inheritedSpawnOwner
          ? {
              resolveOwnerAssignment: () => (createdNewEntry ? inheritedSpawnOwner : undefined),
            }
          : {}),
        afterCommitted: params.afterSessionCommitted,
        onLifecycleCommitted: (entry) => {
          lifecyclePreparationCommitted = true;
          createdTargetCommitted = true;
          if (createdNewEntry && params.atomicInitialization) {
            atomicTarget = {
              session: {
                key: target.canonicalKey,
                agentId: target.agentId,
                storePath: target.storePath,
                entry: projectPublicSessionEntry(entry),
                isNew: true,
              },
              expectedEntry: structuredClone(entry),
            };
          }
          onPhase?.("publication");
          if (createdNewEntry) {
            params.onCreatedSessionCommitted?.({
              key: target.canonicalKey,
              agentId: target.agentId,
              storePath: target.storePath,
              entry,
              isNew: true,
            });
          }
        },
        ...(runtimeCwd ? { cwd: runtimeCwd } : {}),
      },
    ).catch((error: unknown) => {
      if (
        error instanceof SessionForkTooLargeError ||
        (error instanceof Error && error.name === "SessionLabelConflictError")
      ) {
        return { ...invalidSessionRequest(error.message), phase: "entry" as const };
      }
      throw error;
    });
    if (!created.ok) {
      const failure = sessionCreationFailure(created);
      return params.initialCatalogContinuation && params.atomicInitialization
        ? { ...failure, initializationNotCommitted: true }
        : failure;
    }
    onPhase?.("effects");
    createdContext = {
      key: target.canonicalKey,
      agentId: target.agentId,
      entry: projectPublicSessionEntry(created.entry),
      storePath: target.storePath,
      isNew: createdNewEntry,
    };
    if (!createdNewEntry && (params.agentRuntime !== undefined || params.model !== undefined)) {
      refreshSessionPatchQueuedSelection({
        cfg: params.cfg,
        entry: created.entry,
        patch: { key: target.canonicalKey, agentRuntime: params.agentRuntime, model: params.model },
        target: lifecycle.child,
        agentId: target.agentId,
        catalog: preparedModelCatalog?.entries,
      });
    }
    if (createdNewEntry) {
      await recordSessionCreated(params.cfg, {
        sessionKey: createdContext.key,
        agentId: createdContext.agentId,
        entry: createdContext.entry,
      });
    }

    if (canonicalParentSessionKey && parentSessionTarget && params.emitCommandHooks === true) {
      const parentEntry = currentParentSessionEntry;
      const { emitGatewaySessionEndPluginHook, emitGatewaySessionStartPluginHook } =
        await loadSessionLifecycleRuntime();
      if (params.succeedsParent !== false) {
        emitGatewaySessionEndPluginHook({
          cfg: params.cfg,
          sessionKey: canonicalParentSessionKey,
          sessionId: parentEntry?.sessionId,
          storePath: parentSessionTarget.storePath,
          sessionFile: canonicalParentSessionKey,
          agentId: parentSessionTarget.agentId,
          reason: "new",
          nextSessionId: created.entry.sessionId,
          nextSessionKey: target.canonicalKey,
        });
      }
      emitGatewaySessionStartPluginHook({
        sessionKey: target.canonicalKey,
        sessionId: created.entry.sessionId,
        resumedFrom: parentEntry?.sessionId,
        storePath: target.storePath,
        sessionFile: target.canonicalKey,
        agentId: target.agentId,
      });
    }

    const selectedModel = resolveSessionModelRef(params.cfg, created.entry, target.agentId);

    return {
      ok: true,
      key: target.canonicalKey,
      agentId: target.agentId,
      entry: projectPublicSessionEntry(created.entry),
      resolved: {
        modelProvider: selectedModel?.provider,
        model: selectedModel?.model,
      },
      resetExisting: false,
    };
  };

  const targetLifecycleIdentities = [
    target.canonicalKey,
    ...target.storeKeys,
    ...(requestedKey ? [requestedKey] : []),
    ...(initialTargetEntry?.sessionId ? [initialTargetEntry.sessionId] : []),
  ];
  if (
    params.fork === true &&
    params.creation?.surface === "side-chat" &&
    canonicalParentSessionKey &&
    parentSessionTarget &&
    parentSessionEntry?.sessionId
  ) {
    const visibility = resolveSessionCreateVisibility(
      params,
      initialTargetEntry,
      parentSessionEntry,
    );
    if (!visibility.ok) {
      return visibility;
    }
    await waitForSessionTranscriptRebuild(
      {
        agentId: parentSessionTarget.agentId,
        storePath: parentSessionTarget.storePath,
        sessionKey: canonicalParentSessionKey,
        sessionId: parentSessionEntry.sessionId,
      },
      () => commitGuard?.(),
      params.interruptSignal,
    );
  }
  const lifecycle = buildSessionCreateLifecycleTargets({
    target,
    targetSessionId: initialTargetEntry?.sessionId,
    targetLifecycleIdentities,
    canonicalParentSessionKey,
    parentSessionEntry,
    parentSessionTarget,
    holdParentLifecycle,
  });
  onPhase?.("lifecycleAdmission");
  try {
    const result = await runSessionMutation({
      diagnosticLabel: "create",
      policy: "allow-live",
      targets: lifecycle.targets,
      run: createChildSession,
      finalize: async () => {
        if (!lifecyclePreparationCommitted) {
          await rollbackGatewaySessionPreparation({
            prepared: preparedLifecycle,
            onError: params.onLifecycleCleanupError,
          });
        }
      },
    });
    if (!result.ok) {
      return result;
    }
    if (createdContext && !atomicTarget) {
      await recordSessionOperatorSource({
        agentId: createdContext.agentId,
        sessionKey: createdContext.key,
        storePath: createdContext.storePath,
        authority: operatorAuthority,
        log,
      });
    }
    onPhase?.("initialTurn");
    return await completeGatewaySessionCreation(
      params,
      result,
      createdContext,
      commitGuard,
      atomicTarget?.expectedEntry,
    );
  } catch (error) {
    if (atomicTarget) {
      return rollbackAtomicGatewaySessionCreation(
        atomicTarget.session,
        atomicTarget.expectedEntry,
        error,
      );
    }
    throw error;
  } finally {
    releaseRuntimeSelection?.();
  }
}
