import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  validateSessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { TranscriptPin } from "../../config/sessions/session-delivery-generation.types.js";
import { sessionEntryForkedFromParent } from "../../config/sessions/session-entry-lineage.js";
import { resolveSessionPublicShare } from "../../config/sessions/session-public-share.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { type ChatRef, chatRef } from "../../sessions/chat-ref.js";
import { assertPreparedSkillLibrarySelection } from "../../skills/library/selection.js";
import { resolveChatAttachmentMaxBytes } from "../chat-attachment-policy.js";
import { buildDashboardSessionTitleSource } from "../dashboard-session-title.js";
import {
  acceptGatewayDeviceSourceAuthority,
  bindGatewayDeviceRevocation,
} from "../device-revocation.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForRequiredScope } from "../method-scopes.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { getNodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import {
  hasFullProjectAccess,
  projectRequesterForClient,
  resolveRequesterProjectByGitUrl,
} from "../project-access.js";
import { repositoryDispatchCredentialReader } from "../repository-dispatch.js";
import { startSessionCreateDiagnostics } from "../session-create-diagnostics.js";
import { buildDashboardSessionKey, resolveSessionCreateTargetKey } from "../session-create-key.js";
import { resolveSessionCreateCatalogSelectionError } from "../session-create-model-selection.js";
import { createGatewaySession } from "../session-create-service.js";
import type { PreparedGatewaySessionLifecycle } from "../session-create-service.types.js";
import { readRequestedSessionCreateTarget } from "../session-create-target.js";
import {
  attributeAgentToolSessionCreation,
  resolveOperatorSessionCreation,
  validateAgentToolSessionCreation,
} from "../session-creation-provenance.js";
import { prepareSessionDeviceFolder } from "../session-device-folder.js";
import { notifyPublicSessionPublished } from "../session-publication-grant.js";
import { prepareSessionRepositoryWorkspace } from "../session-repository-preparation.js";
import {
  resolveRequestedSessionAgentId as resolveRequestedGlobalAgentId,
  resolveSessionCreateAgentId,
} from "../session-request-agent.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import {
  sessionWorktreeSetupRequest,
  canInitializeSessionRepository,
  prepareSessionWorktreeCreation,
} from "../session-worktree-preparation.js";
import { prepareSkillLibrarySessionCreation } from "../skill-library-session.js";
import { gatewayClientUploadPolicyError } from "../upload-policy.js";
import {
  INCOMPLETE_RECORDING_MESSAGE,
  initialAudioInspection,
  hasChatPhotoReference,
  recordingAdmissionError,
} from "./attachment-normalize.js";
import {
  holdCreatedDashboardSessionTitle,
  scheduleCreatedDashboardSessionTitle,
} from "./chat-send-background.js";
import { isAttendedSessionCreator, isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import { respondError } from "./response.js";
import { resolveRegisteredCatalogCreateTarget } from "./session-catalog.js";
import { emitSessionsChanged, emitSessionTitleChanged } from "./session-change-event.js";
import { registerCommittedSessionCategory } from "./session-create-category.js";
import { idempotentDurableSessionCreate } from "./session-create-durable.js";
import {
  dispatchSessionCreateInitialTurn,
  resolveSessionCreateInitialTurn,
  validateSessionCreateInitialMentions,
  isFreshChatSendStarted,
} from "./session-create-initial-turn.js";
import {
  normalizeSessionProjectGitUrl,
  prepareSessionWorkspaceForRun,
  resolveRequestedSessionProject,
  resolveSessionRepositoryCreation,
  validateSessionProjectPreparation,
  validateSessionWorktreeSelection,
} from "./session-create-project.js";
import {
  assertRequiredWorkerSessionCreateCurrent,
  prepareRequiredWorkerCreatedSession,
  prepareRequiredWorkerSessionCreate,
} from "./session-create-required-worker.js";
import {
  prepareSessionCreateFilesystemRoot,
  prepareSessionCreateRequestedCwd,
  resolveSessionCreateRootParameters,
  sessionWorkspaceReuseError,
} from "./session-create-root.js";
import {
  prepareSessionCreateOpening,
  reportCreatedVisibleSpawn,
  resolveSessionCreateSpawnContext,
  rollBackUnstartedSpawnChild,
  validateSessionCreateSpawnRequest,
} from "./session-create-spawn.js";
import { createSessionModelCatalogWait } from "./session-model-catalog-wait.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestHandlers } from "./types.js";
import { prepareSessionModelAccountAccess } from "./users-model-account-access.js";
import { assertValidParams } from "./validation.js";

export const sessionCreateHandlers: GatewayRequestHandlers = {
  "sessions.create": idempotentDurableSessionCreate(async (options) => {
    using diagnostics = startSessionCreateDiagnostics();
    const {
      params,
      respond,
      context,
      client,
      sessionMutationAuthorization,
      signal,
      hasCurrentClientAuthority,
    } = options;
    if (!assertValidParams(params, validateSessionsCreateParams, "sessions.create", respond)) {
      return;
    }
    const uploadError = gatewayClientUploadPolicyError({
      method: "sessions.create",
      requestParams: params,
      client,
      context,
    });
    if (uploadError) {
      return respond(false, undefined, uploadError);
    }
    const { message: initialMessage, task, ...creationParams } = params;
    const p = { ...structuredClone(creationParams), message: initialMessage, task };
    const requiredWorker = prepareRequiredWorkerSessionCreate(p, context.getRuntimeConfig());
    if (requiredWorker.error) {
      return respond(false, undefined, requiredWorker.error);
    }
    const { requiredProfile, automaticEmptyWorkspace } = requiredWorker;
    const requestAuthority = readGatewayRequestMutationAuthority(options);
    const getCurrentConfig = context.getRuntimeConfig;
    const requestingOperatorProfileId = client?.authenticatedUserProfile?.profileId;
    const operatorRoleActor = client?.internal?.operatorRoleActor
      ? { ...client.internal.operatorRoleActor }
      : undefined;
    const emptyWorkspace = p.worktreeSource === "empty";
    const worktreeSelectionError = validateSessionWorktreeSelection(p);
    if (worktreeSelectionError) {
      return respond(false, undefined, worktreeSelectionError);
    }
    const parentSessionKey = normalizeOptionalString(p.parentSessionKey);
    const creation = resolveOperatorSessionCreation(client, { allowTrustedHint: true });
    if (
      p.surface === "side-chat" &&
      (creation.via !== "operator" || !parentSessionKey || !p.fork || p.spawnDepth)
    ) {
      return respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Side chat requires an operator-created fork of a parent session",
        ),
      );
    }
    if (p.surface === "plugin-dock" && creation.via !== "operator") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Dock conversations require operator creation"),
      );
      return;
    }
    diagnostics?.mark("skillLibrary");
    const preparedCreation = await prepareSkillLibrarySessionCreation(
      client,
      context.getRuntimeConfig,
      { ...creation, ...(p.surface ? { surface: p.surface } : {}) },
    );
    const toolRequester = client?.internal?.agentToolCaller;
    const agentCreated =
      preparedCreation.via === "operator" && preparedCreation.requesterSessionKey !== undefined;
    const creationError = validateAgentToolSessionCreation(client, preparedCreation);
    if (creationError) {
      return respond(false, undefined, creationError);
    }
    const spawnRequesterSessionKey =
      preparedCreation.via === "spawn"
        ? normalizeOptionalString(preparedCreation.requesterSessionKey)
        : undefined;
    const spawnError = validateSessionCreateSpawnRequest(preparedCreation, p);
    if (spawnError) {
      return respond(false, undefined, spawnError);
    }
    const requestedModel = normalizeOptionalString(p.model);
    diagnostics?.mark("modelAccountAccess");
    let personalAccounts: Awaited<ReturnType<typeof prepareSessionModelAccountAccess>>;
    try {
      personalAccounts = await prepareSessionModelAccountAccess(options, requestedModel);
    } catch (error) {
      if (!(error instanceof ModelAccountConnectAuthorityError)) {
        throw error;
      }
      return respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, error.message));
    }
    diagnostics?.mark("preflight");
    const { personalModelSelection, personalAccountDefaults } = personalAccounts;
    const cfg = getCurrentConfig();
    const sessionCreation = attributeAgentToolSessionCreation(preparedCreation, toolRequester);
    const handleAuthorityError = (error: unknown): undefined => {
      if (error instanceof ModelAccountConnectAuthorityError) {
        respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, error.message));
        return undefined;
      }
      throw error;
    };
    const assertSessionCreateCurrent = Object.assign(
      bindGatewayDeviceRevocation(() => {
        requestAuthority.assertCurrent();
        assertRequiredWorkerSessionCreateCurrent(getCurrentConfig(), requiredProfile, p);
        sessionMutationAuthorization?.assertCurrent();
        assertPreparedSkillLibrarySelection(sessionCreation.skillLibrarySelections);
      }, hasCurrentClientAuthority),
      { retain: sessionMutationAuthorization?.retain },
    );
    const deviceFolderAuthority: { assertCurrent?: () => void } = {};
    const commitGuard = () => {
      assertSessionCreateCurrent();
      if (agentCreated || spawnRequesterSessionKey) {
        toolRequester?.assertCurrent?.();
      }
      personalModelSelection?.assertCurrent();
      personalAccountDefaults?.assertCurrent();
      deviceFolderAuthority.assertCurrent?.();
    };
    await using operatorCapture = {
      preparation: prepareGatewayOperatorRunAuthority({
        client,
        context,
        hasCurrentClientAuthority,
        invocationAuthority: { assertCurrent: commitGuard, signal },
      }),
      async [Symbol.asyncDispose]() {
        const captured = await this.preparation.catch(() => undefined);
        captured?.release();
      },
    };
    void operatorCapture.preparation.catch(() => {});
    const catalogId = normalizeOptionalString(p.catalogId);
    const catalogError = resolveSessionCreateCatalogSelectionError(p);
    if (catalogError) {
      return respond(false, undefined, catalogError);
    }
    const explicitlyRequestedKey = normalizeOptionalString(p.key);
    const explicitlyRequestedAgent = resolveSessionCreateAgentId(cfg, {
      key: explicitlyRequestedKey,
      agentId: p.agentId,
      parentSessionKey,
    });
    if (!explicitlyRequestedAgent.ok) {
      return respond(false, undefined, explicitlyRequestedAgent.error);
    }
    const catalogTarget = catalogId
      ? resolveRegisteredCatalogCreateTarget(catalogId, explicitlyRequestedAgent.agentId, cfg)
      : undefined;
    if (catalogTarget && !catalogTarget.ok) {
      respond(
        false,
        undefined,
        errorShape(
          catalogTarget.unknownCatalog ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
          catalogTarget.message,
        ),
      );
      return;
    }
    if (p.attachments?.some(hasChatPhotoReference)) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "Send a new chat's first photo inline.");
      return;
    }
    const initialTurn = resolveSessionCreateInitialTurn(p);
    const hasRecording = p.attachments?.some((item) => item.type === "native-audio") === true;
    if (!initialTurn) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        hasRecording
          ? INCOMPLETE_RECORDING_MESSAGE
          : "sessions.create attachments require usable content",
      );
      return;
    }
    const { attachments, hasInitialTurn, message } = initialTurn;
    const recordingError = recordingAdmissionError(cfg, hasRecording);
    if (recordingError) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, recordingError);
      return;
    }
    const attachmentMaxBytes = resolveChatAttachmentMaxBytes(cfg);
    const inspectAudio = attachments && initialAudioInspection(attachments, attachmentMaxBytes);
    if (inspectAudio?.length) {
      diagnostics?.mark("recordingInspection");
      const { initialRecordingError } = await import("../chat-attachments.js");
      const error = await initialRecordingError(inspectAudio, attachmentMaxBytes, signal);
      commitGuard();
      if (error) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, error);
        return;
      }
    }
    const initialTitleSource = buildDashboardSessionTitleSource({
      message: message ?? "",
      attachments,
    });
    const repositoryCreation = resolveSessionRepositoryCreation(p, hasInitialTurn);
    if (!repositoryCreation.ok) {
      return respond(false, undefined, repositoryCreation.error);
    }
    const repository = repositoryCreation.value;
    let sessionKey = explicitlyRequestedKey;
    const initialRunId = randomUUID();
    if (p.mentions?.length) {
      diagnostics?.mark("mentions");
      if (catalogId || p.incognito) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Human mentions are unavailable for this session mode. Remove the selected mentions to continue.",
        );
        return;
      }
      sessionKey ??= buildDashboardSessionKey(explicitlyRequestedAgent.agentId);
      const mentionError = await validateSessionCreateInitialMentions({
        client,
        context,
        agentId: explicitlyRequestedAgent.agentId,
        sessionKey,
        message,
        mentions: p.mentions,
        visibility: p.visibility,
        runId: initialRunId,
      });
      if (mentionError) {
        return respond(false, undefined, mentionError);
      }
    }
    if (p.deviceFolder) {
      diagnostics?.mark("deviceFolder");
    }
    const preparedFolder = p.deviceFolder
      ? await prepareSessionDeviceFolder({
          folder: p.deviceFolder,
          transport: getNodeWorkerSupervisorTransport(context.nodeRegistry),
          assertCurrent: commitGuard,
          signal,
        })
      : undefined;
    if (preparedFolder && !preparedFolder.ok) {
      return respond(false, undefined, preparedFolder.error);
    }
    const deviceFolder = preparedFolder?.value.deviceFolder;
    deviceFolderAuthority.assertCurrent = preparedFolder?.value.assertCurrent;
    let requestedCwd = normalizeOptionalString(p.cwd);
    const requestedExecNode = normalizeOptionalString(p.execNode);
    let requestedProjectId = normalizeOptionalString(p.projectId);
    let requestedProjectGitUrl = p.projectGitUrl;
    const projectPreparationError = validateSessionProjectPreparation({
      cwd: requestedCwd,
      execNode: requestedExecNode,
      gitUrl: requestedProjectGitUrl,
      hasInitialTurn,
      projectId: requestedProjectId,
    });
    if (projectPreparationError) {
      return respond(false, undefined, projectPreparationError);
    }
    diagnostics?.mark("projectResolve");
    const projectRequester = projectRequesterForClient(client, cfg);
    if (requestedProjectGitUrl && !hasFullProjectAccess(projectRequester)) {
      const project = await resolveRequesterProjectByGitUrl(
        cfg,
        requestedProjectGitUrl,
        projectRequester,
      );
      if (!project) {
        return respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "This repository isn't a project this session can open. Pass the projectId of a registered project, or ask a Gateway admin to register the repository.",
          ),
        );
      }
      p.projectId = project.id;
      requestedProjectGitUrl = p.projectGitUrl = undefined;
    }
    const clientScopes = Array.isArray(client?.connect?.scopes) ? [...client.connect.scopes] : [];
    const preparedCwd = await prepareSessionCreateRequestedCwd({
      cfg,
      requestedCwd,
      requestedExecNode,
      permissionMode: p.permissionMode,
      clientPresent: client !== null,
      clientScopes,
    });
    if (!preparedCwd.ok) {
      return respond(false, undefined, preparedCwd.error);
    }
    requestedCwd = preparedCwd.value;
    const worktreeBaseRef = normalizeOptionalString(p.worktreeBaseRef);
    const explicitSessionLabel = normalizeOptionalString(p.label);
    const preparedDisplayName = normalizeOptionalString(p.displayName);
    const sessionAgentId = explicitlyRequestedAgent.agentId;
    const requestedTarget = explicitlyRequestedKey
      ? await readRequestedSessionCreateTarget(
          { cfg },
          sessionAgentId,
          resolveSessionCreateTargetKey({
            cfg,
            agentId: sessionAgentId,
            requestedKey: explicitlyRequestedKey,
          }),
        )
      : undefined;
    const existingTargetEntry = requestedTarget?.entry;
    const reuseError = sessionWorkspaceReuseError(p, automaticEmptyWorkspace, existingTargetEntry);
    if (reuseError) {
      return respond(false, undefined, reuseError);
    }
    const requestedProject = await resolveRequestedSessionProject(cfg, p, client, {
      cwd: requestedExecNode ? undefined : requestedCwd,
      existingTargetEntry,
    });
    if (!requestedProject.ok) {
      return respond(false, undefined, requestedProject.error);
    }
    requestedProjectId = requestedProject.value.projectId;
    const projectRoot = requestedProject.value.root;
    if (requestedProject.value.worktree || requestedProjectGitUrl) {
      p.worktree = true;
    }
    const deferWorktree =
      p.worktree === true &&
      !emptyWorkspace &&
      !existingTargetEntry &&
      (hasInitialTurn ||
        (Boolean(requestedProjectId || requestedProjectGitUrl) &&
          !requiredProfile &&
          !parentSessionKey &&
          !p.incognito &&
          !catalogTarget &&
          !agentCreated &&
          !normalizeOptionalString(p.worktreeName) &&
          preparedCreation.via === "operator" &&
          client?.connect.role === "operator" &&
          client.connect.client?.id === GATEWAY_CLIENT_IDS.CONTROL_UI &&
          !isSyntheticGatewayCaller(client)));
    if (repository) {
      sessionKey ??= buildDashboardSessionKey(sessionAgentId, { incognito: p.incognito });
    }
    let preparedWorktree: PreparedGatewaySessionLifecycle | undefined;
    let readSetupWarning: (() => string | undefined) | undefined;
    const sessionExecCwd = requestedExecNode ? requestedCwd : undefined;
    let sessionCwd = requestedExecNode ? undefined : (projectRoot ?? requestedCwd);
    let prepareLifecycle: Parameters<typeof createGatewaySession>[0]["prepareLifecycle"];
    const skipFilesystemRoot = repository || emptyWorkspace || deviceFolder || p.worktree === true;
    if (!skipFilesystemRoot) {
      diagnostics?.mark("filesystemRoot");
    }
    const preparedRoot = skipFilesystemRoot
      ? undefined
      : await prepareSessionCreateFilesystemRoot({
          cfg,
          enforceSandboxContainment: Boolean(sessionCwd && !requestedExecNode),
          requestedExecNode,
          requestedProjectId,
          sessionCwd,
          sessionKey,
          targetAgentId: sessionAgentId,
        });
    try {
      commitGuard();
    } catch (error) {
      return handleAuthorityError(error);
    }
    if (preparedRoot && !preparedRoot.ok) {
      return respond(false, undefined, preparedRoot.error);
    }
    sessionCwd = preparedRoot?.value.sessionCwd;
    const setupCaller = async () =>
      options.req?.method === "sessions.create" &&
      !requiredProfile &&
      !agentCreated &&
      preparedCreation.via === "operator" && {
        runId: initialRunId,
        client,
        authority: (await operatorCapture.preparation)?.authority,
        getCurrentConfig,
      };
    const spawnAgentId =
      spawnRequesterSessionKey &&
      spawnRequesterSessionKey === parentSessionKey &&
      sessionCreation.actor?.type === "agent"
        ? normalizeAgentId(sessionCreation.actor.id)
        : undefined;
    const spawnRepositoryOperator =
      spawnAgentId &&
      !requiredProfile &&
      options.req?.method === "sessions.create" &&
      client?.internal?.syntheticClient &&
      client.internal.operatorRunAuthority &&
      toolRequester?.assertCurrent &&
      toolRequester.sessionKey === spawnRequesterSessionKey &&
      normalizeAgentId(toolRequester.agentId) === spawnAgentId
        ? operatorCapture.preparation
        : undefined;
    if (repository) {
      prepareLifecycle = async (target) => {
        const caller = await setupCaller();
        const spawn = (await spawnRepositoryOperator)?.authority;
        return prepareSessionRepositoryWorkspace(repository, {
          branchPrefix: cfg.repositoryBranchPrefix,
          runSetupScript: caller
            ? canInitializeSessionRepository(caller)
            : spawn?.grant.owner === true,
          assertCurrent: () => {
            commitGuard();
            spawn?.signal?.throwIfAborted();
          },
          markEffects: options.markSessionCreateEffects,
        })(target);
      };
    }
    if (p.worktree === true) {
      const agentId = explicitlyRequestedAgent.agentId;
      let targetKey = sessionKey;
      let preservesUnspecifiedKey = false;
      if (
        !targetKey &&
        parentSessionKey &&
        p.emitCommandHooks === true &&
        !hasInitialTurn &&
        cfg.session?.dmScope === "main"
      ) {
        const parentRequestedAgent = resolveRequestedGlobalAgentId(cfg, parentSessionKey, agentId);
        if (!parentRequestedAgent.ok) {
          return respond(false, undefined, parentRequestedAgent.error);
        }
        const parent = await loadGatewaySessionEntryReadOnlyInWorker({
          cfg,
          key: parentSessionKey,
          agentId: parentRequestedAgent.agentId,
          assertActive: commitGuard,
        });
        const parentAgentId = parentRequestedAgent.agentId;
        if (
          parent.entry?.sessionId &&
          parent.canonicalKey === resolveAgentMainSessionKey({ cfg, agentId: parentAgentId })
        ) {
          targetKey = parent.canonicalKey;
          preservesUnspecifiedKey = true;
        }
      }
      targetKey ??= buildDashboardSessionKey(agentId, { incognito: p.incognito });
      sessionKey = preservesUnspecifiedKey ? undefined : targetKey;
      const inheritParentWorktree =
        !emptyWorkspace &&
        !projectRoot &&
        !requestedCwd &&
        !requestedProjectGitUrl &&
        spawnAgentId === agentId;
      prepareLifecycle = async (lifecycleTarget) => {
        const caller = creationParams.worktree === true && (await setupCaller());
        const setup = caller && sessionWorktreeSetupRequest(caller);
        const prepared = await prepareSessionWorktreeCreation({
          cfg,
          target: lifecycleTarget,
          workspace: emptyWorkspace ? { kind: "empty" } : (projectRoot ?? requestedCwd),
          inheritParentKey: inheritParentWorktree ? spawnRequesterSessionKey : undefined,
          inheritedRepositoryAuthority: inheritParentWorktree
            ? (await spawnRepositoryOperator)?.authority
            : undefined,
          projectRequester: projectRequesterForClient(client, cfg),
          repositoryMutations: context.workerRepositoryWorkspaceMutationService,
          projectGitUrl: requestedProjectGitUrl,
          name: normalizeOptionalString(p.worktreeName),
          baseRef: worktreeBaseRef,
          deferWorktree,
          hasInitialTurn,
          label: explicitSessionLabel ?? preparedDisplayName,
          titleSource: initialTitleSource,
          currentUserMessage: message,
          useRequestedTitleSelection: Boolean(requestedModel && !personalModelSelection),
          runSetupScript: setup,
          onSetupWarning: (warning) => {
            readSetupWarning = () => (setup && setup.allows(lifecycleTarget) ? warning : undefined);
          },
          signal,
          commitGuard,
          markEffects: options.markSessionCreateEffects,
          onTitleError: (error) =>
            sessionLog.warn(`worktree title failed: ${formatErrorMessage(error)}`),
          onTitleStateChanged: () =>
            emitSessionTitleChanged(context, {
              sessionKey: lifecycleTarget.key,
              sessionId: lifecycleTarget.entry?.sessionId,
              agentId: lifecycleTarget.agentId,
            }),
        });
        if (prepared.ok) {
          preparedWorktree = prepared.value;
        }
        return prepared;
      };
    }
    let committedPublicShare: ReturnType<typeof resolveSessionPublicShare>;
    let runPayload: Record<string, unknown> | undefined;
    let sessionSourceAccepted = false;
    let runError: ErrorShape | undefined;
    let runMeta: Record<string, unknown> | undefined;
    let committedChild: { chat: ChatRef; pin: TranscriptPin } | undefined;
    const catalogWait = createSessionModelCatalogWait([signal, client?.connectionSignal]);
    const waitForModelCatalog = async <T>(operation: () => Promise<T>) =>
      catalogWait.run(operation, (await operatorCapture.preparation)?.authority.signal);
    using naming = new DisposableStack();
    const createParams: Parameters<typeof createGatewaySession>[0] = {
      cfg,
      getCurrentConfig,
      onPhase: diagnostics?.mark,
      operatorAuthority: operatorCapture.preparation,
      key: sessionKey,
      requestedTarget,
      creationOperation: options.sessionCreationOperation,
      agentId: sessionAgentId,
      label: p.label,
      displayName: preparedDisplayName,
      category: p.category,
      ...(catalogTarget
        ? { catalogTarget: catalogTarget.target }
        : { model: requestedModel, agentRuntime: p.agentRuntime }),
      personalModelSelection,
      personalAccountDefaults,
      contextWindow: p.contextWindow,
      thinkingLevel: p.thinkingLevel,
      cyberAccessProgram: p.cyberAccessProgram,
      fastMode: p.fastMode,
      projectId: requestedProjectId,
      deviceFolder,
      pendingProjectGitUrl: normalizeSessionProjectGitUrl(requestedProjectGitUrl),
      incognito: p.incognito,
      ...(client?.connect ? { requestingOperatorScopes: clientScopes } : {}),
      callerCanConsentToNativeRuntime:
        clientScopes.includes(ADMIN_SCOPE) && !isSyntheticGatewayCaller(client),
      ...(requestingOperatorProfileId ? { requestingOperatorProfileId } : {}),
      ...(operatorRoleActor ? { operatorRoleActor } : {}),
      visibility: p.visibility,
      allowExistingModelSelection: authorizeOperatorScopesForRequiredScope(
        ADMIN_SCOPE,
        clientScopes,
      ).allowed,
      parentSessionKey,
      spawnDepth: p.spawnDepth,
      ...resolveSessionCreateRootParameters(p, preparedRoot?.value),
      permissionMode: p.permissionMode,
      applyAgentPermissionDefault:
        isAttendedSessionCreator(client) ||
        (agentCreated && preparedCreation.applyAgentPermissionDefault === true),
      recordFullAccessConsent:
        p.permissionMode === "full" &&
        client !== null &&
        clientScopes.includes(ADMIN_SCOPE) &&
        !isSyntheticGatewayCaller(client),
      ...(p.toolOverrides !== undefined ? { toolOverrides: p.toolOverrides } : {}),
      ...(p.communication !== undefined ? { communication: p.communication } : {}),
      prepareLifecycle,
      markEffects: options.markSessionCreateEffects,
      onLifecycleCleanupError: (error) =>
        sessionLog.warn(
          `failed to finalize session worktree lifecycle: ${formatErrorMessage(error)}`,
        ),
      execNode: requestedExecNode,
      execCwd: sessionExecCwd,
      clearExecBinding: !requestedExecNode,
      clearSpawnedCwd: p.worktree !== true && !sessionCwd,
      worktree: p.worktree,
      fork: p.fork,
      forkFrom: p.forkFrom,
      ...resolveSessionCreateSpawnContext({
        client,
        creation: sessionCreation,
        agentId: sessionAgentId,
        model: requestedModel,
        parentSessionKey,
        fork: p.fork,
        forkFrom: p.forkFrom,
        emitCommandHooks: p.emitCommandHooks,
      }),
      succeedsParent: p.succeedsParent,
      sidebarRoot: p.sidebarRoot,
      nestUnderParent: p.nestUnderParent,
      emitCommandHooks: p.emitCommandHooks,
      resetMainWhenUnspecified: !hasInitialTurn,
      commandSource: "webchat",
      creation: sessionCreation,
      childSessionPublication: sessionCreation.childSessionPublication,
      authorizedPluginId: normalizeOptionalString(client?.internal?.pluginRuntimeOwnerId),
      armSessionDiffBaselineCapture: !repository && !deviceFolder,
      waitForModelCatalog,
      loadGatewayModelCatalogSnapshot: () =>
        waitForModelCatalog(() =>
          context.loadGatewayModelCatalogSnapshot({ agentId: sessionAgentId }),
        ),
      commitGuard,
      bindSharingCreation: (operation) =>
        sessionMutationAuthorization?.bindCreation?.(p, operation),
      followSharingRegistration: sessionMutationAuthorization?.followRegistration,
      readSessionSharing: sessionMutationAuthorization?.readTargetSharing,
      getCurrentSessionAccessCap: () => operatorSessionCap(client, getCurrentConfig()),
      afterSessionCommitted: (entry, source) =>
        registerCommittedSessionCategory(
          entry.category === normalizeOptionalString(p.category) ? entry.category : undefined,
          context,
          source,
        ),
      onCreatedSessionCommitted: (committed) => {
        holdCreatedDashboardSessionTitle(
          naming,
          committed,
          hasInitialTurn ? initialTitleSource : (!committed.entry.incognito && p.titleSource) || "",
        );
        committedPublicShare = resolveSessionPublicShare(committed.entry);
        committedChild = {
          chat: chatRef({
            agentId: committed.agentId,
            storePath: committed.storePath,
            sessionKey: committed.key,
          }),
          pin: committed.entry,
        };
        sessionMutationAuthorization?.recordCreatedSession?.({
          agentId: committed.agentId,
          sessionKey: committed.key,
          storePath: committed.storePath,
          sessionId: committed.entry.sessionId,
          entry: committed.entry,
          lifecycleRevision: committed.entry.lifecycleRevision,
        });
        if ((hasInitialTurn || requiredProfile) && requestAuthority.family === "worker") {
          sessionSourceAccepted = acceptGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
        }
      },
      afterCreate: async (session) => {
        await prepareRequiredWorkerCreatedSession({
          requiredProfile,
          pendingWorktree: Boolean(preparedWorktree?.pendingWorktree),
          requestedProjectGitUrl,
          prepare: context.workerPlacementDispatchService?.withRequiredSession,
          session,
          assertCurrent: assertSessionCreateCurrent,
          retainDispatch: sessionMutationAuthorization?.retain,
          readNativeCredential:
            repository && requiredProfile
              ? repositoryDispatchCredentialReader({
                  sessionId: session.entry.sessionId,
                  sessionKey: session.key,
                  agentId: session.agentId,
                  client,
                  hasCurrentClientAuthority,
                  requestDigest: sha256Hex(JSON.stringify({ requiredProfile, repository })),
                  assertCurrent: assertSessionCreateCurrent,
                })
              : undefined,
          signal,
        });
        if (committedPublicShare && sessionCreation.childSessionPublication) {
          // The reporter can expose this link to a crawler before the initial turn starts.
          await notifyPublicSessionPublished(
            session.agentId,
            committedPublicShare.id,
            session.entry,
          );
        }
        await reportCreatedVisibleSpawn(
          cfg,
          sessionCreation,
          session,
          Boolean(committedPublicShare),
        );
        if (!hasInitialTurn) {
          scheduleCreatedDashboardSessionTitle(session, cfg, context, p.titleSource);
          if (session.isNew && preparedWorktree?.pendingWorktree) {
            const resolvedWorktreeBase = preparedWorktree.pendingWorktree.baseCommit;
            const release = assertSessionCreateCurrent.retain?.();
            const authority = (await operatorCapture.preparation)?.authority;
            const releaseOperator = authority?.retain?.();
            const warmWorkspace = async () => {
              using lifetime = new DisposableStack();
              if (release) {
                lifetime.defer(release);
              }
              if (releaseOperator) {
                lifetime.defer(releaseOperator);
              }
              await prepareSessionWorkspaceForRun({
                cfg,
                context,
                agentId: session.agentId,
                sessionKey: session.key,
                storePath: session.storePath,
                entry: { ...session.entry },
                resolvedWorktreeBase,
                assertCurrent: assertSessionCreateCurrent,
                signal: AbortSignal.any(
                  [signal, client?.connectionSignal, authority?.signal].filter(
                    (source): source is AbortSignal => source !== undefined,
                  ),
                ),
              });
            };
            void warmWorkspace().catch((error: unknown) => {
              sessionLog.warn(`worktree preparation failed: ${formatErrorMessage(error)}`);
            });
          }
          return;
        }
        await dispatchSessionCreateInitialTurn(options, {
          opening: prepareSessionCreateOpening({
            client,
            context,
            creation: sessionCreation,
            session,
            agentCreated,
            sourceAccepted: sessionSourceAccepted,
            assertCurrent: assertSessionCreateCurrent,
          }),
          session,
          initialTurn,
          resolvedWorktreeBase: preparedWorktree?.pendingWorktree?.baseCommit,
          request: p,
          runId: initialRunId,
          assertCurrent: assertSessionCreateCurrent,
          respond: (ok, payload, error, meta) => {
            if (ok && payload && typeof payload === "object") {
              runPayload = payload as Record<string, unknown>;
            } else {
              runError = error;
            }
            runMeta = meta;
          },
        });
      },
    };
    const created = await createGatewaySession(createParams).catch((error: unknown) => {
      if (error === catalogWait.unavailable) {
        respond(false, undefined, catalogWait.unavailable.error);
        return undefined;
      }
      return handleAuthorityError(error);
    });
    if (!created) {
      return;
    }
    if (!created.ok) {
      return respond(false, undefined, created.error);
    }
    if (created.postCommit.status === "failed") {
      runError = errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(created.postCommit.error));
    }
    const createdWorktree = preparedWorktree?.worktree
      ? {
          id: preparedWorktree.worktree.id,
          path: preparedWorktree.sessionRoot,
          branch: preparedWorktree.worktree.branch,
        }
      : undefined;
    const responseEntry = sessionEntryForkedFromParent(created.entry)
      ? { ...created.entry, forkedFromParent: true as const }
      : created.entry;
    const freshSession = !created.resetExisting;
    const runStarted =
      freshSession &&
      isFreshChatSendStarted({
        payload: runPayload,
        cached: runMeta?.cached === true,
      });
    if (
      freshSession &&
      committedChild &&
      sessionCreation.via === "spawn" &&
      sessionCreation.completionOwnerSessionKey &&
      !requiredProfile &&
      hasInitialTurn &&
      !runStarted &&
      runError &&
      (await rollBackUnstartedSpawnChild({
        client,
        context,
        assertCurrent: requestAuthority.assertCurrent,
        ...committedChild,
      }))
    ) {
      diagnostics?.mark("response");
      respond(false, undefined, runError);
      diagnostics?.mark("handlerExit");
      return;
    }

    diagnostics?.mark("response");
    const setupWarning = readSetupWarning?.();
    respond(true, {
      ok: true,
      key: created.key,
      sessionId: created.entry.sessionId,
      entry: responseEntry,
      runStarted,
      publicRead: Boolean(committedPublicShare),
      ...(freshSession && runPayload ? runPayload : {}),
      ...(freshSession && runError ? { runError } : {}),
      resolved: created.resolved,
      ...(createdWorktree ? { worktree: createdWorktree } : {}),
      ...(setupWarning ? { warnings: [setupWarning] } : {}),
    });
    diagnostics?.mark("handlerExit");
    for (const reason of [freshSession ? "create" : "new", ...(runStarted ? ["send"] : [])]) {
      emitSessionsChanged(context, {
        sessionKey: created.key,
        agentId: created.agentId,
        reason,
      });
    }
  }),
};
