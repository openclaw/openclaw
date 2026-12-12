import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateSessionsBranchesListParams,
  validateSessionsBranchesSwitchParams,
  validateSessionsForkParams,
  validateSessionsRewindParams,
  type SessionsBranchesSwitchParams,
  type SessionsRewindParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ErrorCode } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { mutateSqliteSessionAtMessage } from "../../config/sessions/session-accessor.sqlite-message-cut.js";
import { withSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { readMessageCutEditorFields } from "../../config/sessions/session-message-cut-plan.js";
import { SESSION_MESSAGE_CUT_MAX_BYTES } from "../../config/sessions/session-message-cut-read.js";
import type { SessionMessageCutResult as MessageCutMutationResult } from "../../config/sessions/session-message-cut.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  captureSessionTarget,
  isCompetingSessionControllerWorkActive,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
  type SessionControllerStopCapture,
} from "../../sessions/session-controller.stop.js";
import { recordSessionCreated } from "../../sessions/session-created.js";
import { withSessionInitializationSource } from "../../sessions/session-initialization.js";
import {
  captureSessionUpstreamLinkReadSource,
  prepareSessionUpstreamPresence,
} from "../../sessions/session-upstream-links-runtime.js";
import { resolveChatAttachmentFrameBudgetBytes } from "../../shared/chat-attachment-frame-budget.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { resolveChatAttachmentMaxBytes } from "../chat-attachment-policy.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "../operator-role-policy.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";
import { buildDashboardSessionKey } from "../session-create-key.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { withPreparedSessionEventRow } from "../session-event-prepared-row.js";
import {
  resolveRequestedSessionAgentId as resolveRequestedGlobalAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "../session-request-agent.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { readSessionMessageByIdAsync } from "../session-transcript-readers.js";
import { withGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import type { GatewaySessionEntryRead } from "../session-utils-store.js";
import { getWorkerInferenceSessionControl } from "../worker-environments/inference-control-internal.js";
import {
  readSessionWorkerPlacementAsync,
  resolveSessionWorkerPlacementMutationError,
} from "../worker-environments/session-placement-lifecycle.js";
import { forkSessionRepositoryWorkspace } from "../worker-environments/session-repository-checkpoints.js";
import { createSessionMessageCutRunProjector } from "./session-active-runs.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { prepareSessionForkFilesystemRoot } from "./session-create-root.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import {
  MessageCutEditorCarryoverError,
  prepareMessageCutEditorReply,
} from "./session-rewind-editor-media.js";
import { rejectSessionMessageCutFailure } from "./session-rewind-failure-log.js";
import { prepareRewindRepositoryEntries } from "./session-rewind-repository-entries.js";
import { waitForTerminalSessionRunSettlement } from "./session-run-settlement.js";
import { listSessionBranchesForGateway } from "./sessions-branches-list.js";
import {
  createLocalMessageCutGuards,
  EXTERNAL_CONVERSATION_ERROR,
  prepareUpstreamForkCurrentGuard,
  resolveUpstreamForkHarness,
} from "./sessions-fork-runtime-guard.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type MessageCutAction = "fork" | "rewind" | "switch";

export const sessionRewindHandlers: GatewayRequestHandlers = {
  "sessions.branches.list": defineValidatedGatewayHandler(
    "sessions.branches.list",
    validateSessionsBranchesListParams,
    listSessionBranchesForGateway,
  ),
  "sessions.branches.switch": defineValidatedGatewayHandler(
    "sessions.branches.switch",
    validateSessionsBranchesSwitchParams,
    (options) => mutateSessionAtMessage(options, "switch"),
  ),
  "sessions.rewind": defineValidatedGatewayHandler(
    "sessions.rewind",
    validateSessionsRewindParams,
    (options) => mutateSessionAtMessage(options, "rewind"),
  ),
  "sessions.fork": defineValidatedGatewayHandler(
    "sessions.fork",
    validateSessionsForkParams,
    (options) => mutateSessionAtMessage(options, "fork"),
  ),
};

async function mutateSessionAtMessage(
  options: Omit<GatewayRequestHandlerOptions, "params"> & {
    params: SessionsBranchesSwitchParams | SessionsRewindParams;
  },
  action: MessageCutAction,
): Promise<void> {
  const { params, respond, context } = options;
  const sessionKey = params.sessionKey.trim();
  const cfg = context.getRuntimeConfig();
  const requestedAgent = resolveRequestedGlobalAgentId(cfg, sessionKey, params.agentId);
  if (!requestedAgent.ok) {
    respond(false, undefined, requestedAgent.error);
    return;
  }
  const run = () =>
    withGatewaySessionEntryReadOnly(
      { key: sessionKey, cfg, agentId: requestedAgent.agentId, excludeInternalEffects: true },
      async (initial, assertSourceCurrent) =>
        mutatePreparedSessionAtMessage({
          options,
          action,
          cfg,
          requestedAgentId: requestedAgent.agentId,
          initial,
          assertSourceCurrent,
        }),
    );
  const assertCurrent = () => {
    options.sessionMutationCommitGuard?.();
    options.sessionMutationAuthorization?.assertCurrent();
  };
  const handled = await withSessionActorStorage(
    { sessionKey, agentId: requestedAgent.agentId },
    {
      lifetime: { assertCurrent, assertReadable: assertCurrent },
      authority: { assertCurrent, authorize() {} },
    },
    async () => {
      await run();
      return true;
    },
  );
  if (!handled) {
    await run();
  }
}

async function mutatePreparedSessionAtMessage({
  options,
  action,
  cfg,
  requestedAgentId,
  initial,
  assertSourceCurrent,
}: {
  options: Parameters<typeof mutateSessionAtMessage>[0];
  action: MessageCutAction;
  cfg: OpenClawConfig;
  requestedAgentId: string;
  initial: GatewaySessionEntryRead;
  assertSourceCurrent: () => void;
}): Promise<void> {
  const { params, respond, context, client } = options;
  const includeAttachmentWarnings = hasGatewayClientCap(
    client?.connect.caps,
    GATEWAY_CLIENT_CAPS.SESSION_EDITOR_ATTACHMENT_WARNINGS,
  );
  const memory = getSessionActorStorageBinding({
    sessionKey: initial.canonicalKey,
    agentId: initial.agentId,
    storePath: initial.storePath,
  });
  const reject = (message: string, code: ErrorCode = ErrorCodes.INVALID_REQUEST) =>
    respond(false, undefined, errorShape(code, message));
  const { sessionMutationCommitGuard, sessionMutationAuthorization } = options;
  const assertMutationCurrent = () => {
    assertSourceCurrent();
    sessionMutationCommitGuard?.();
    sessionMutationAuthorization?.assertCurrent();
  };
  const sessionKey = params.sessionKey.trim();
  const entryId = ("leafEntryId" in params ? params.leafEntryId : params.entryId).trim();
  const loadCurrent = () =>
    withGatewaySessionEntryReadOnly(
      { key: sessionKey, cfg, agentId: requestedAgentId, excludeInternalEffects: true },
      async (current) => {
        assertMutationCurrent();
        return current;
      },
    );
  if (!initial.entry?.sessionId) {
    reject(`session not found: ${sessionKey}`);
    return;
  }
  const rejectInitializing = (pending: boolean | undefined) => {
    if (!pending) {
      return false;
    }
    reject(`Session ${sessionKey} is initializing; retry ${action} later.`, ErrorCodes.UNAVAILABLE);
    return true;
  };
  if (rejectInitializing(initial.entry.initializationPending)) {
    return;
  }
  if (action === "fork") {
    const creationError = authorizeGatewaySessionCreation({
      cfg,
      client,
      agentId: initial.agentId,
    });
    if (creationError) {
      respond(false, undefined, creationError);
      return;
    }
  }
  const initialSessionId = initial.entry.sessionId;
  const initialLifecycleRevision = initial.entry.lifecycleRevision;
  const upstreamContext = captureSessionUpstreamLinkReadSource();
  let upstreamPresence: Awaited<ReturnType<typeof prepareSessionUpstreamPresence>>;
  try {
    upstreamPresence = await prepareSessionUpstreamPresence(
      upstreamContext,
      initial.canonicalKey,
      initial.agentId,
    );
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    rejectSessionMessageCutFailure(action, "upstream presence", error, reject);
    return;
  }
  using preparedUpstream = upstreamPresence;
  const upstreamLink = action === "fork" ? preparedUpstream.link : undefined;
  assertMutationCurrent();

  const lifecycleIdentities = [
    sessionKey,
    initial.canonicalKey,
    initialSessionId,
    initialLifecycleRevision,
  ];
  const terminalSettled = await waitForTerminalSessionRunSettlement({
    context,
    storePath: initial.storePath,
    requestedKey: sessionKey,
    canonicalKey: initial.canonicalKey,
    sessionId: initialSessionId,
    agentId: requestedAgentId,
    signal: options.signal,
  });
  let blockedByActiveRun = false;
  const controllerTarget = captureSessionTarget({
    storeScope: initial.storePath,
    sessionKey: initial.canonicalKey ?? sessionKey,
    aliases: lifecycleIdentities,
    incarnation: initialSessionId,
    agentId: requestedAgentId,
  });
  let queuedWork: SessionControllerStopCapture | undefined;
  await runSessionMutation({
    target: controllerTarget,
    prepare: async () => {
      const current = await loadCurrent();
      const projectActiveRun = createSessionMessageCutRunProjector(context.resolveGatewayContext);
      // A message cut cannot disturb its source or invalidate queued work on failure.
      // Reject live work before transcript mutation instead of interrupting it.
      blockedByActiveRun =
        !terminalSettled ||
        isCompetingSessionControllerWorkActive(
          initial.storePath,
          lifecycleIdentities,
          controllerTarget.agentId,
        ) ||
        (getWorkerInferenceSessionControl(context.workerEnvironmentService)?.hasSession(
          initialSessionId,
        ) ??
          false) ||
        projectActiveRun({
          storePath: current.storePath,
          resolveGatewayContext: context.resolveGatewayContext,
          requestedKey: sessionKey,
          canonicalKey: current.canonicalKey,
          sessionId: initialSessionId,
          agentId: requestedAgentId,
          defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey),
        }).active;
      queuedWork = captureSessionControllerStop({
        targets: [controllerTarget],
        includeActive: false,
        includeQueued: true,
        resolveGatewayContext: context.resolveGatewayContext,
      });
    },
    run: async () => {
      // A queued sharing mutation can revoke participation without rotating the source identity.
      // Revalidate under the shared lifecycle fence before delegating or writing history.
      assertMutationCurrent();
      if (blockedByActiveRun) {
        reject(
          action === "switch"
            ? "Branch switch is unavailable while the agent is working."
            : `${action === "fork" ? "Fork" : "Rewind"} is unavailable while the agent is working.`,
          ErrorCodes.UNAVAILABLE,
        );
        return;
      }
      const current = await loadCurrent();
      if (
        !current.entry ||
        (!memory &&
          (current.entry?.sessionId !== initialSessionId ||
            current.entry.lifecycleRevision !== initialLifecycleRevision ||
            current.storePath !== initial.storePath ||
            current.canonicalKey !== initial.canonicalKey ||
            current.agentId !== initial.agentId))
      ) {
        reject(`Session ${sessionKey} changed; retry ${action}.`);
        return;
      }
      if (rejectInitializing(current.entry.initializationPending)) {
        return;
      }
      upstreamContext.assertCurrent();
      const archived = current.entry.archivedAt !== undefined;
      if ((archived || upstreamLink) && action !== "fork") {
        const message = archived
          ? `${action === "switch" ? "Branch switch" : "Rewind"} is unavailable for archived sessions.`
          : EXTERNAL_CONVERSATION_ERROR;
        reject(message);
        return;
      }
      await readSessionWorkerPlacementAsync({ context, sessionId: current.entry.sessionId });
      const placementError = resolveSessionWorkerPlacementMutationError({
        action,
        context,
        key: sessionKey,
        sessionId: current.entry.sessionId,
      });
      if (placementError) {
        reject(placementError.message);
        return;
      }
      const targetKey =
        action === "fork"
          ? buildDashboardSessionKey(current.agentId, {
              incognito:
                current.entry.incognito === true || isIncognitoSessionKey(current.canonicalKey),
            })
          : current.canonicalKey;
      const expectedState = {
        sessionId: current.entry.sessionId,
        lifecycleRevision: current.entry.lifecycleRevision,
      };
      const upstreamForkHarness = upstreamLink
        ? resolveUpstreamForkHarness(upstreamLink)
        : undefined;
      if (upstreamLink && !upstreamForkHarness) {
        reject(EXTERNAL_CONVERSATION_ERROR);
        return;
      }
      const creation = resolveOperatorSessionCreation(client);
      const sandbox = action === "fork" ? resolveCreatorSandbox(cfg, creation) : undefined;
      let upstreamForkGuard: {
        assertCurrent: () => void;
        assertRollbackCurrent: () => void;
        release?: () => void;
      };
      try {
        upstreamForkGuard =
          upstreamLink && upstreamForkHarness
            ? await prepareUpstreamForkCurrentGuard({
                client,
                commitGuard: assertMutationCurrent,
                context,
                forkHarness: upstreamForkHarness,
                requestedAgentId,
                sessionKey,
                source: current,
                targetKey,
              })
            : {
                assertCurrent: assertMutationCurrent,
                assertRollbackCurrent: assertMutationCurrent,
              };
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          respond(false, undefined, error.error);
          return;
        }
        throw error;
      }
      const upstreamFork = await (async () => {
        try {
          return upstreamLink && upstreamForkHarness
            ? await withSessionInitializationSource(upstreamForkGuard, (assertCurrent) => {
                const forkParams = {
                  targetKey,
                  sandbox,
                  source: {
                    agentId: current.agentId,
                    sessionId: initialSessionId,
                    sessionKey: current.canonicalKey,
                    storePath: current.storePath,
                    entryId,
                  },
                  upstream: {
                    catalogId: upstreamLink.catalogId,
                    hostId: upstreamLink.hostId,
                    kind: upstreamLink.upstreamKind,
                    threadId: upstreamLink.threadId,
                    ref: upstreamLink.upstreamRef,
                  },
                };
                return upstreamForkHarness.contract === "v2"
                  ? upstreamForkHarness.sessionFork.fork({
                      ...forkParams,
                      assertCurrent,
                    })
                  : upstreamForkHarness.sessionFork.fork(forkParams);
              })
            : undefined;
        } finally {
          upstreamForkGuard.release?.();
        }
      })();
      if (upstreamFork?.status === "failed") {
        respond(
          false,
          undefined,
          errorShape(
            upstreamFork.code === "upstream-unavailable"
              ? ErrorCodes.UNAVAILABLE
              : ErrorCodes.INVALID_REQUEST,
            upstreamFork.message,
            { details: { reason: upstreamFork.code } },
          ),
        );
        return;
      }
      if (upstreamFork?.status === "created") {
        // Canonical fork lineage stays upstream. Linked sessions intentionally do not enter
        // the local branch graph; branch listing/switching remains rejected for them above.
        respond(
          true,
          {
            sessionKey: upstreamFork.key,
            ...(upstreamFork.editorText !== undefined
              ? { editorText: upstreamFork.editorText }
              : {}),
          },
          undefined,
        );
        emitSessionsChanged(context, {
          sessionKey: upstreamFork.key,
          agentId: requestedAgentId,
          reason: "fork",
        });
        return;
      }
      const recipient = {
        requestId: options.req.id,
        forkKey: action === "fork" ? targetKey : undefined,
        client: client?.connect.client,
        isBrowser: Boolean(client?.browserOrigin),
        acceptsWarnings: includeAttachmentWarnings,
      };
      let editor: ReturnType<typeof readMessageCutEditorFields> | undefined;
      let editorReply: Awaited<ReturnType<typeof prepareMessageCutEditorReply>> | undefined;
      const editorProfileId =
        creation.actor?.type === "human" && creation.actor.source === "profile"
          ? creation.actor.id
          : undefined;
      if (
        action !== "switch" &&
        hasGatewayClientCap(client?.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_EDITOR_STORED_VIDEO)
      ) {
        try {
          const message = await readSessionMessageByIdAsync(
            {
              agentId: current.agentId,
              sessionKey: current.canonicalKey,
              sessionId: current.entry.sessionId,
              storePath: current.storePath,
              sessionEntry: current.entry,
            },
            entryId,
            {
              currentOnly: true,
              maxBytes: SESSION_MESSAGE_CUT_MAX_BYTES,
              allowResetArchiveFallback: false,
              historyVisibility: {
                requireVisible: "editor",
                sessionStartedAt: current.entry.sessionStartedAt,
              },
            },
            options.signal,
          );
          if (message.oversized) {
            throw new MessageCutEditorCarryoverError("too-large");
          }
          if (message.historyHidden) {
            reject("This message is unavailable. Choose another message.");
            return;
          }
          const selected = asOptionalRecord(message.message);
          if (message.found && selected?.role === "user") {
            editor = readMessageCutEditorFields(selected);
            if (editor.editorMediaRefs?.some((ref) => ref.contentType.startsWith("video/"))) {
              editorReply = await prepareMessageCutEditorReply({
                ...recipient,
                allowStoredVideo: Boolean(editorProfileId),
                inlineSendMaxBytes: Math.min(
                  resolveChatAttachmentMaxBytes(cfg),
                  resolveChatAttachmentFrameBudgetBytes(MAX_PAYLOAD_BYTES),
                ),
                editor,
                source: {
                  sessionKey: current.canonicalKey,
                  agentId: current.agentId,
                  sessionId: current.entry.sessionId,
                  entryId,
                  targetSessionKey: targetKey,
                },
              });
            }
          }
        } catch (error) {
          if (error instanceof SessionMutationAuthorizationChangedError) {
            throw error;
          }
          rejectSessionMessageCutFailure(action, "local mutation", error, reject);
          return;
        }
      }
      const forkWorkspace =
        action === "fork"
          ? await prepareSessionForkFilesystemRoot({
              cfg,
              parent: current.entry,
              targetAgentId: current.agentId,
              sessionKey: targetKey,
              sandboxRequired: sandbox === "required",
            })
          : undefined;
      assertMutationCurrent();
      if (forkWorkspace && !forkWorkspace.ok) {
        respond(false, undefined, forkWorkspace.error);
        return;
      }
      let result: MessageCutMutationResult;
      let repositoryForkCommitted = false;
      let forkRepository:
        | {
            workspaceId: string;
            sourceWorkspaceId: string;
            store: ReturnType<typeof getSessionRepositoryWorkspaceStore>;
            source: ReturnType<typeof captureOpenClawStateWorkerContext>;
          }
        | undefined;
      using repositoryEntries =
        action === "fork" && current.entry.repositoryWorkspaceId
          ? await prepareRewindRepositoryEntries(current, targetKey, assertMutationCurrent)
          : undefined;
      const mutationParams = {
        agentId: current.agentId,
        commitGuard: assertMutationCurrent,
        sessionKey: current.canonicalKey,
        sessionStoreKey: current.canonicalKey,
        storePath: current.storePath,
      };
      const localGuards = createLocalMessageCutGuards({
        action,
        context,
        hasUpstream: () => preparedUpstream.current(),
      });
      try {
        if (action === "fork" && current.entry.visibility === "draft") {
          localGuards.assertForkVisibilityAllowed("draft");
        }
        if (action === "fork" && current.entry.repositoryWorkspaceId) {
          const repositories = getSessionRepositoryWorkspaceStore();
          const repositorySource = captureOpenClawStateWorkerContext({ path: repositories.path });
          const preparedSource = await repositories.prepare(current.entry.repositoryWorkspaceId);
          const source = preparedSource.workspace;
          if (!source) {
            throw new Error("Repository workspace changed before session fork");
          }
          const assertRepositoryOwnerCurrent = () => {
            repositorySource.admission.assertCurrent();
            assertMutationCurrent();
            if (
              source.agentId !== current.agentId ||
              source.sessionKey !== current.canonicalKey ||
              preparedSource.current()?.revision !== source.revision
            ) {
              throw new Error("Repository workspace changed before session fork");
            }
          };
          const assertRepositoryCurrent = () => {
            assertRepositoryOwnerCurrent();
            localGuards.assertUpstreamCurrent();
            const sourceEntry = repositoryEntries?.readSource();
            if (
              sourceEntry?.sessionId !== initialSessionId ||
              sourceEntry.lifecycleRevision !== initialLifecycleRevision ||
              sourceEntry.repositoryWorkspaceId !== source.workspaceId
            ) {
              throw new Error("Repository workspace changed before session fork");
            }
          };
          assertRepositoryCurrent();
          const forked = await forkSessionRepositoryWorkspace({
            branchPrefix: cfg.repositoryBranchPrefix,
            sourceWorkspaceId: current.entry.repositoryWorkspaceId,
            agentId: current.agentId,
            sessionKey: targetKey,
            assertCurrent: assertRepositoryCurrent,
          });
          forkRepository = {
            workspaceId: forked.workspaceId,
            sourceWorkspaceId: source.workspaceId,
            store: repositories,
            source: repositorySource,
          };
          mutationParams.commitGuard = assertRepositoryOwnerCurrent;
        }
        const forkParams = {
          ...mutationParams,
          entryId,
          targetKey,
          repositoryWorkspaceId: forkRepository?.workspaceId,
          forkWorkspace: forkWorkspace?.value,
          creation: { ...creation, sandbox },
        };
        result = await mutateSqliteSessionAtMessage(
          action === "fork" ? forkParams : { ...mutationParams, entryId },
          action,
          memory ? undefined : expectedState,
          {
            sourceRepositoryWorkspaceId: forkRepository?.sourceWorkspaceId,
            assertUpstreamCurrent: localGuards.assertUpstreamCurrent,
            assertForkVisibilityAllowed: localGuards.assertForkVisibilityAllowed,
            rewindEditorProfileId:
              action === "rewind" && editorReply?.hasStoredVideo ? editorProfileId : undefined,
            assertEditorCurrent: (candidate) => {
              if (!editor) {
                return;
              }
              if (
                (action === "rewind" &&
                  editorReply?.hasStoredVideo &&
                  !candidate.editorRewindControlId) ||
                editor.editorText !== candidate.editorText ||
                editor.editorAttachmentsIncomplete !== candidate.editorAttachmentsIncomplete ||
                !isDeepStrictEqual(editor.editorAttachments, candidate.editorAttachments) ||
                !isDeepStrictEqual(editor.editorMediaRefs, candidate.editorMediaRefs)
              ) {
                throw new Error("The message changed. Try again.");
              }
            },
          },
        );
        repositoryForkCommitted = result.status === "created";
      } catch (error) {
        if (error === localGuards.upstreamChanged) {
          respond(false, undefined, localGuards.upstreamChanged.error);
          return;
        }
        if (error instanceof SessionMutationAuthorizationChangedError) {
          throw error;
        }
        rejectSessionMessageCutFailure(action, "local mutation", error, reject);
        return;
      } finally {
        if (forkRepository && !repositoryForkCommitted) {
          const { workspaceId, store, source } = forkRepository;
          if (repositoryEntries?.isForkUnclaimed(workspaceId)) {
            await store.delete({
              workspaceId,
              assertCurrent: () => {
                source.admission.assertCurrent();
                if (!repositoryEntries?.isForkUnclaimed(workspaceId)) {
                  throw new Error("Repository fork was committed before cleanup");
                }
              },
            });
          }
        }
      }
      if (result.status !== "created") {
        const actionLabel = action === "switch" ? "branch switch" : action;
        const message = {
          conflict: `Session changed; retry ${action}.`,
          "missing-session": "session not found",
          "missing-entry": `${action === "switch" ? "branch" : "message"} entry not found: ${entryId}`,
          "not-branch-tip": `entry is not a branch tip: ${entryId}`,
          "already-active": `branch is already active: ${entryId}`,
          "not-user-message": `entry is not a user message: ${entryId}`,
          "off-active-path": `message entry is not on the active path: ${entryId}`,
          "unsupported-storage": `chat history storage does not support ${actionLabel}`,
          failed: `failed to ${actionLabel} session`,
        }[result.status];
        reject(
          message,
          result.status === "failed" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST,
        );
        return;
      }
      const committedResult = result;
      const complete = async () => {
        if (action !== "switch" && !editorReply) {
          editorReply = await prepareMessageCutEditorReply({
            ...recipient,
            editor: {
              editorText: "editorText" in committedResult ? committedResult.editorText : undefined,
              editorAttachments:
                "editorAttachments" in committedResult
                  ? committedResult.editorAttachments
                  : undefined,
              editorAttachmentsIncomplete:
                "editorAttachmentsIncomplete" in committedResult &&
                committedResult.editorAttachmentsIncomplete,
              editorMediaRefs:
                "editorMediaRefs" in committedResult ? committedResult.editorMediaRefs : undefined,
            },
          });
        }
        if (action !== "fork") {
          // The committed cut retires captured inputs while the mutation still fences claims.
          if (queuedWork) {
            cancelCapturedSessionControllerSource(queuedWork, { cause: "rewind" });
          }
        } else {
          await recordSessionCreated(cfg, {
            sessionKey: committedResult.key,
            agentId: current.agentId,
            entry: committedResult.entry,
          });
        }
        respond(
          true,
          editorReply?.finish(
            committedResult.entry.sessionId,
            "editorRewindControlId" in committedResult
              ? committedResult.editorRewindControlId
              : undefined,
          ) ?? {},
          undefined,
        );
        const payload = {
          sessionKey: action === "fork" ? committedResult.key : current.canonicalKey,
          sessionId: committedResult.entry.sessionId,
          agentId: requestedAgentId,
          reason: action === "switch" ? "branch-switch" : action,
        };
        if (memory) {
          try {
            await withPreparedSessionEventRow(
              getSessionRowProjection(context),
              payload.sessionKey,
              payload.agentId,
              (sessionRows) =>
                emitSessionsChanged(context, payload, { preparedPublication: true, sessionRows }),
            );
          } catch (error) {
            sessionLog.warn(`Session change preparation failed: ${String(error)}`);
            emitSessionsChanged(context, payload, { preparedPublication: true });
          }
        } else {
          emitSessionsChanged(context, payload);
        }
      };
      if (memory) {
        const assertCurrent = readGatewayRequestMutationAuthority(options).assertLifetimeCurrent;
        // The mutation consumed the old instance authority; publication uses live recipient policy.
        const actor = await memory.actor.storage!.acquire(committedResult.key, {
          assertCurrent,
          assertReadable: assertCurrent,
        });
        try {
          await runWithSessionActorStorage(
            { ...memory, actor, authority: { assertCurrent, authorize() {} } },
            complete,
          );
        } finally {
          await actor.release();
        }
      } else {
        await complete();
      }
    },
  });
}
