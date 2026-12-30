import { isDeepStrictEqual } from "node:util";
import { ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { createCausedAbortError } from "../../agents/run-termination.js";
import { WORKTREE_CREATE_LEASE_WAIT_MS } from "../../agents/worktrees/allocation.js";
import { namesRemoteDefault, resolveDefaultBranchBase } from "../../agents/worktrees/base-ref.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { withSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import { captureSessionEntryMetadataRead } from "../../config/sessions/session-entry-source-authority.js";
import {
  sessionEntryCommitGuardOptions,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { retainSessionHistoryWorkerDatabase } from "../../config/sessions/session-transcript-worker-runtime.js";
import { sessionWorktreeSetupConsent } from "../../config/sessions/session-worktree-intent.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { toErrorObject } from "../../infra/errors.js";
import {
  getSqliteDatabaseAdmissionIdentityForPath,
  retainSqliteDatabaseAdmissionForPath,
} from "../../infra/sqlite-database-admission.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import {
  materializeProjectClone,
  prepareProjectCloneDefaultBase,
  refreshProjectClone,
} from "../../projects/project-clone.js";
import { parseConfiguredProjectGitUrl } from "../../projects/project-git-url.runtime.js";
import {
  resolveProjectDirectory,
  resolveProjectRegistry,
  resolveRecordedProjectByRoot,
} from "../../projects/project-registry.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  getRpcSourceProjectSessionActive,
  isRpcSourceRegistered,
  requestRpcSourceCancellation,
} from "../../sessions/session-controller.rpc-sources.js";
import { ensureSessionDiffBaseline } from "../../sessions/session-diff-baseline.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { githubApiToken } from "../github-public-api.js";
import { projectRequesterForClient, resolveProjectAccess } from "../project-access.js";
import { prepareGatewayProjectGitHubIdentity } from "../project-github-identity.js";
import { commitPreparedSessionWorkspace } from "../session-lifecycle-preparation.js";
import { resolveSessionProjectRootForRecord } from "../session-project-source.js";
import { invalidSessionRequest } from "../session-request-error.js";
import { resolveExplicitSessionName } from "../session-title-state.js";
import {
  captureSessionSetupRepository,
  prepareSessionWorktree,
  requestedSetupRepository,
  SESSION_SETUP_SKIPPED,
  sessionWorktreeSetupRequest,
  type SessionWorktreeSetupRequest,
  resolveSessionWorktreeBase,
} from "../session-worktree-preparation.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { GatewayClient } from "./client-types.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const SESSION_PROJECT_OWNERSHIP_ERROR =
  "Session changed while preparing its project; retry the task.";
const workspacePreparations = new KeyedAsyncQueue();

type RepositorySource = NonNullable<SessionsCreateParams["repository"]>;

export async function resolveRequestedSessionProject(
  cfg: OpenClawConfig,
  params: Pick<SessionsCreateParams, "projectId" | "worktree">,
  client: GatewayClient | null,
  {
    cwd,
    existingTargetEntry,
  }: {
    cwd?: string;
    existingTargetEntry?: Pick<InternalSessionEntry, "projectId">;
  } = {},
): Promise<Result<{ projectId?: string; root?: string; worktree: boolean }, ErrorShape>> {
  const projectId = normalizeOptionalString(params.projectId);
  const requester = projectRequesterForClient(client, cfg);
  const clone =
    !projectId &&
    cwd &&
    (!existingTargetEntry || existingTargetEntry.projectId || params.worktree === true)
      ? await resolveRecordedProjectByRoot(cwd, { source: "cloned" })
      : undefined;
  const project = projectId ? await resolveProjectRegistry(cfg, projectId) : clone;
  const access = project
    ? await resolveProjectAccess(cfg, project, requester, { fresh: true })
    : undefined;
  if (projectId && !access) {
    return invalidSessionRequest(`unknown project id: ${projectId}`);
  }
  if (!project) {
    return ok({ worktree: params.worktree === true });
  }
  if (!access) {
    return invalidSessionRequest("requested working directory is unavailable");
  }
  const worktree = project.source === "cloned" || access === "granted" || params.worktree === true;
  const root = await resolveSessionProjectRootForRecord(project, worktree);
  return root.ok ? ok({ projectId: project.id, root: root.value, worktree }) : root;
}

export function resolveSessionRepositoryCreation(
  params: SessionsCreateParams,
  hasInitialTurn: boolean,
): Result<RepositorySource | undefined, ErrorShape> {
  if (!params.repository) {
    return ok(undefined);
  }
  const url = normalizeSessionProjectGitUrl(params.repository.url);
  const ref = params.repository.ref?.trim();
  if (!url || (ref !== undefined && (!ref || ref.startsWith("-") || /\s|\0/u.test(ref)))) {
    return invalidSessionRequest(
      "Use a GitHub repository URL and a nonempty branch, tag, or commit ref.",
    );
  }
  if (
    params.cwd ||
    params.execNode ||
    params.projectId ||
    params.projectGitUrl ||
    params.worktree !== undefined ||
    params.worktreeBaseRef ||
    params.worktreeName ||
    params.catalogId
  ) {
    return invalidSessionRequest(
      "sessions.create repository cannot be combined with local workspace or catalog options.",
    );
  }
  if (hasInitialTurn) {
    return invalidSessionRequest(
      "Create the repository session without an initial turn, dispatch it with sessions.dispatch, then send the message with sessions.send.",
    );
  }
  return ok({ url, ...(ref ? { ref } : {}) });
}

export function validateSessionWorktreeSelection(
  params: SessionsCreateParams,
): ErrorShape | undefined {
  if (
    params.worktreeSource === "empty" &&
    (params.worktree !== true ||
      params.cwd ||
      params.projectId ||
      params.projectGitUrl ||
      params.repository ||
      params.catalogId ||
      params.execNode ||
      params.worktreeBaseRef)
  ) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create worktreeSource=empty requires worktree=true and cannot include another workspace source, catalog, execNode, or worktreeBaseRef",
    );
  }
  if (normalizeOptionalString(params.execNode) && params.worktree === true) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create worktree cannot target execNode",
    );
  }
  if (
    (normalizeOptionalString(params.worktreeBaseRef) ||
      normalizeOptionalString(params.worktreeName)) &&
    params.worktree !== true
  ) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create worktreeBaseRef/worktreeName require worktree=true",
    );
  }
  return undefined;
}

export function normalizeSessionProjectGitUrl(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 2048
    ? parseConfiguredProjectGitUrl(value)?.url
    : undefined;
}

export function validateSessionProjectPreparation(params: {
  cwd?: string;
  execNode?: string;
  gitUrl?: string;
  hasInitialTurn: boolean;
  projectId?: string;
}): ErrorShape | undefined {
  if (!params.gitUrl) {
    return params.projectId && (params.cwd || params.execNode)
      ? errorShape(
          ErrorCodes.INVALID_REQUEST,
          "sessions.create projectId cannot be combined with cwd or execNode",
        )
      : undefined;
  }
  if (!normalizeSessionProjectGitUrl(params.gitUrl)) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "Use a GitHub HTTPS or git@github.com repository URL. Local paths and file URLs are not accepted.",
    );
  }
  if (params.projectId || params.cwd || params.execNode) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create projectGitUrl cannot be combined with projectId, cwd, or execNode",
    );
  }
  return params.hasInitialTurn
    ? undefined
    : errorShape(
        ErrorCodes.INVALID_REQUEST,
        "sessions.create projectGitUrl requires an initial turn",
      );
}

export function prepareSessionWorkspace(params: {
  admission: AdmittedChatSend;
  client: GatewayRequestHandlerOptions["client"];
  context: GatewayRequestHandlerOptions["context"];
  session: PreparedChatSendSession;
}) {
  const { admission, client, context, session } = params;
  const { entry, clientRunId, sessionKey } = session;
  if (!entry) {
    throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
  }
  const signal = admission.activeRunAbort.entry.input.abortSignal;
  const assertRunOwnership = () => {
    signal.throwIfAborted();
    const activeRun = admission.activeRunAbort.entry;
    const activeRunIdentity = getRpcSourceIdentity(activeRun);
    if (
      !isRpcSourceRegistered(activeRun) ||
      activeRun.input.abortSignal !== signal ||
      activeRunIdentity.sessionKey !== sessionKey ||
      activeRunIdentity.sessionId !== entry.sessionId ||
      entry.sessionId !== admission.admittedSessionId ||
      getRpcSourceLifecycleGeneration(activeRun) !== admission.lifecycleGeneration ||
      getRpcSourceProjectSessionActive(activeRun) === false ||
      activeRun.adapter.projectSessionTerminalPending === true ||
      activeRun.adapter.projectSessionTerminalPersisted === true
    ) {
      throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
    }
    assertAgentRunLifecycleGenerationCurrent(admission.lifecycleGeneration);
  };
  const promptReady = createDeferredCore();
  let preparationFailure: Error | undefined;
  let workspaceReady = false;
  const connId = client?.connId;
  const preparation = prepareSessionWorkspaceForRun({
    ...session,
    entry,
    resolvedWorktreeBase: admission.resolvedWorktreeBase,
    runId: clientRunId,
    context,
    signal,
    assertCurrent: assertRunOwnership,
    setup:
      admission.commitInitialInput &&
      sessionWorktreeSetupRequest({
        runId: clientRunId,
        client,
        authority: admission.operatorAuthority,
        getCurrentConfig: context.getRuntimeConfig,
      }),
    onSetupSkipped:
      admission.commitInitialInput && client && connId
        ? () => {
            const connected = context.getClientConnIds?.(
              (current) =>
                current.connId === connId &&
                current.connect === client.connect &&
                !current.invalidated &&
                !current.connectionSignal?.aborted,
            );
            if (!connected?.has(connId)) {
              return;
            }
            assertRunOwnership();
            context.broadcastToConnIds(
              "agent",
              {
                runId: clientRunId,
                sessionKey,
                sessionId: entry.sessionId,
                agentId: session.agentId,
                seq: 0,
                ts: Date.now(),
                stream: "notice",
                data: { phase: "warning", message: SESSION_SETUP_SKIPPED },
              },
              new Set([connId]),
              { sessionKeys: [sessionKey], agentId: session.agentId },
            );
          }
        : undefined,
    onPromptReady: session.cfg.cloudWorkers?.requiredProfile
      ? undefined
      : () => promptReady.resolve(),
  });
  const ready = preparation
    .then(async () => {
      assertRunOwnership();
      await ensureSessionDiffBaseline({
        cfg: session.cfg,
        agentId: session.agentId,
        cwd: entry.spawnedCwd!,
        entry,
        isNewSession: false,
        sessionKey,
        storePath: session.storePath,
      });
      assertRunOwnership();
      workspaceReady = true;
      promptReady.resolve();
    })
    .catch((error: unknown) => {
      if (!signal.aborted) {
        preparationFailure = toErrorObject(
          error,
          "Workspace preparation failed; check the repository and retry.",
        );
        requestRpcSourceCancellation(
          admission.activeRunAbort.entry,
          createCausedAbortError("workspace-preparation"),
        );
      }
      const failure = preparationFailure ?? error;
      promptReady.reject(failure);
      throw failure;
    });
  void ready.catch(() => {});
  void promptReady.promise.catch(() => {});
  return {
    sessionKey,
    assertCurrent: assertRunOwnership,
    promptReady: promptReady.promise,
    isReady: () => workspaceReady,
    waitUntilReady: () => ready,
    getFailure: () => preparationFailure,
  };
}

function sameSetupIntent(
  before: InternalSessionEntry | undefined,
  after: InternalSessionEntry | undefined,
) {
  return (
    before !== undefined &&
    after !== undefined &&
    isSameSessionOccurrence(before, after) &&
    before.projectId === after.projectId &&
    before.pendingProjectGitUrl === after.pendingProjectGitUrl &&
    before.sandbox === after.sandbox &&
    isDeepStrictEqual(before.pendingWorktree, after.pendingWorktree)
  );
}

function retainSetupIntent(
  sessionKey: string,
  databaseIdentity: string,
  env: NodeJS.ProcessEnv,
  lifetime: DisposableStack,
) {
  const watch = (entry?: InternalSessionEntry) =>
    retainPreparedSessionEntryPredicate({
      databaseIdentity,
      sessionKey,
      entry,
      acquiring: !entry,
      matches: sameSetupIntent,
    });
  let predicate = watch();
  lifetime.defer(() => predicate.release());
  const revision = predicate.captureRevision();
  return (source: CapturedSessionEntryReadSource, entry: InternalSessionEntry) => {
    const identity = getSqliteDatabaseAdmissionIdentityForPath(source.path);
    if (
      !identity ||
      identity.key !== databaseIdentity ||
      identity.key !== `file:${source.databaseIdentity}` ||
      identity.birthtime !== source.databaseBirthtime ||
      !predicate.acknowledge(entry, revision)
    ) {
      return undefined;
    }
    const admission = retainSqliteDatabaseAdmissionForPath(source.path);
    if (!admission) {
      return undefined;
    }
    lifetime.defer(admission.release);
    const retained = retainSessionHistoryWorkerDatabase({
      agentId: source.agentId,
      path: source.path,
      env,
    });
    lifetime.defer(retained.release);
    const assertCurrent = () => {
      retained.owner.assertCurrent();
      if (!admission.isCurrent() || !predicate.isCurrent()) {
        throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
      }
    };
    return {
      assertCurrent,
      pin(next: InternalSessionEntry) {
        assertCurrent();
        const previous = predicate;
        predicate = watch(next);
        previous.release();
      },
    };
  };
}

export async function prepareSessionWorkspaceForRun(params: {
  entry: InternalSessionEntry;
  resolvedWorktreeBase?: string;
  cfg: OpenClawConfig;
  agentId: string;
  runId: string;
  sessionKey: string;
  storePath: string;
  context: Parameters<typeof emitSessionsChanged>[0] &
    Pick<GatewayRequestHandlerOptions["context"], "logGateway">;
  signal: AbortSignal;
  assertCurrent: SessionSourceAssertion;
  setup?: SessionWorktreeSetupRequest;
  onSetupSkipped?: () => void;
  onPromptReady?: () => void;
}): Promise<void> {
  const {
    entry,
    cfg,
    agentId,
    runId: clientRunId,
    sessionKey,
    storePath,
    context,
    signal,
  } = params;
  const target = { agentId, sessionKey, storePath };
  const metadata = captureSessionEntryMetadataRead(target, params.assertCurrent);
  const assertRunOwnership = composeSessionSourceAssertion(
    [params.assertCurrent],
    (assertSources) => {
      signal.throwIfAborted();
      assertSources();
      metadata?.assertCurrent();
    },
  );
  assertRunOwnership();
  emitAgentRunStatusEvent({
    runId: clientRunId,
    sessionKey,
    agentId,
    phase: "preparing_workspace",
  });
  const prepare = () =>
    workspacePreparations.enqueue(`${storePath}\0${sessionKey}`, async () => {
      assertRunOwnership();
      using lifetime = new DisposableStack();
      let bindSetup: ReturnType<typeof retainSetupIntent> | undefined;
      const { initial, readSource, fileSetup } = await withSessionEntryReadOnlyInWorker(
        target,
        assertRunOwnership,
        async (read, owner) => {
          if (!read.ok) {
            throw read.error;
          }
          return {
            initial: read.value,
            readSource: owner.source,
            fileSetup:
              owner.source && read.value?.pendingWorktree?.setupConsent
                ? bindSetup?.(owner.source, read.value)
                : undefined,
          };
        },
        params.setup && !metadata
          ? (database, identity) => {
              bindSetup = retainSetupIntent(sessionKey, identity.key, database.env, lifetime);
            }
          : undefined,
      );
      if (!initial || !isSameSessionOccurrence(initial, entry)) {
        throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
      }
      let saved = initial;
      const assertSavedWorkspaceIntent = (current: InternalSessionEntry | undefined) => {
        assertRunOwnership();
        if (
          !current ||
          !isSameSessionOccurrence(current, entry) ||
          current.projectId !== saved.projectId ||
          current.pendingProjectGitUrl !== saved.pendingProjectGitUrl ||
          !isDeepStrictEqual(current.pendingWorktree, saved.pendingWorktree)
        ) {
          throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
        }
      };
      const gitUrl = normalizeSessionProjectGitUrl(saved.pendingProjectGitUrl);
      if (
        Object.hasOwn(saved, "pendingProjectGitUrl") &&
        (!gitUrl || gitUrl !== saved.pendingProjectGitUrl)
      ) {
        throw new Error("Saved project repository is invalid; select the repository and retry.");
      }
      if (!saved.pendingWorktree && !gitUrl) {
        Object.assign(entry, saved);
        delete entry.pendingProjectGitUrl;
        delete entry.pendingWorktree;
        return;
      }
      const configuredToken = gitUrl ? githubApiToken(process.env, cfg) : undefined;
      const projectIdentity =
        gitUrl && !configuredToken
          ? await prepareGatewayProjectGitHubIdentity({
              agentId,
              assertActive: assertRunOwnership,
              config: cfg,
              context,
            })
          : undefined;
      const projectToken = configuredToken ?? projectIdentity?.token;
      const assertProjectCurrent = () => {
        assertRunOwnership();
        if (metadata) {
          assertSavedWorkspaceIntent(metadata.readCurrent());
        }
        projectIdentity?.assertSelected();
      };
      const cloneOptions = {
        signal,
        token: projectToken,
        assertCurrent: assertProjectCurrent,
        startRun: projectIdentity?.start,
      };
      let pending = saved.pendingWorktree ?? { titleSource: "" };
      const request =
        params.setup && pending.setupConsent && (metadata || fileSetup) ? params.setup : undefined;
      const database = readSource?.databaseIdentity;
      const pinPending = async (
        intent: NonNullable<InternalSessionEntry["pendingWorktree"]>,
        source: string | undefined,
      ) => {
        const next = {
          ...intent,
          setupConsent: sessionWorktreeSetupConsent(source, database, saved, intent),
        };
        const updated = await patchSessionEntryCore(
          target,
          (current) => {
            assertSavedWorkspaceIntent(current);
            if (next.setupConsent) {
              fileSetup?.pin({ ...saved, pendingWorktree: next });
            }
            return { pendingWorktree: next };
          },
          {
            ...sessionEntryCommitGuardOptions(assertRunOwnership),
            requireWriteSuccess: true,
            skipMaintenance: true,
          },
        );
        if (!updated) {
          throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
        }
        saved = { ...saved, ...updated };
        pending = next;
      };
      const expectsFreshClone =
        gitUrl &&
        request &&
        !pending.baseCommit &&
        pending.setupConsent ===
          sessionWorktreeSetupConsent(
            request.sourceFor(target, "fresh-clone"),
            database,
            saved,
            pending,
          );
      const project = gitUrl
        ? await materializeProjectClone(
            { cfg, gitUrl },
            {
              ...cloneOptions,
              leaseWaitMs: resolveTimeoutMs(
                "agents.worktree-create-lease-wait",
                WORKTREE_CREATE_LEASE_WAIT_MS,
              ),
              observeFreshClone: expectsFreshClone
                ? async (created, assertOwned) => {
                    const identity = await captureSessionSetupRepository(created.repoRoot, {
                      gitUrl,
                      project: created,
                    });
                    const source = request.sourceFor(target, identity);
                    if (source) {
                      await assertOwned();
                      await pinPending(pending, source);
                    }
                  }
                : undefined,
            },
          )
        : undefined;
      projectIdentity?.assertSelected();
      assertRunOwnership();
      const directory = project
        ? await resolveProjectDirectory(project.repoRoot)
        : pending.workspace;
      assertRunOwnership();
      if (!directory) {
        throw new Error("Saved worktree workspace is invalid; select the repository and retry.");
      }
      const status = (phase: Parameters<typeof emitAgentRunStatusEvent>[0]["phase"]) => {
        assertRunOwnership();
        emitAgentRunStatusEvent({ runId: clientRunId, sessionKey, agentId, phase });
      };
      const repository = request
        ? project && gitUrl
          ? await captureSessionSetupRepository(
              directory,
              { gitUrl, project },
              undefined,
              request.onSource,
            )
          : await requestedSetupRepository(cfg, directory, {
              projectId: saved.projectId,
              onSource: request.onSource,
            })
        : undefined;
      const setupSource = request?.sourceFor(target, repository);
      assertProjectCurrent();
      const setup =
        setupSource &&
        pending.setupConsent === sessionWorktreeSetupConsent(setupSource, database, saved, pending)
          ? request
          : undefined;
      let acceptedBase: { baseRef?: string; baseCommit: string } | undefined;
      if (!pending.baseCommit && project?.source === "cloned") {
        const prepareDefault = async () => {
          const base = await prepareProjectCloneDefaultBase(project, cloneOptions);
          return { commit: base.baseCommit, gitOperand: base.baseRef, recordRef: base.baseRef };
        };
        const base = pending.baseRef
          ? await resolveDefaultBranchBase(
              directory,
              pending.baseRef,
              prepareDefault,
              signal,
              assertProjectCurrent,
            )
          : await prepareDefault();
        acceptedBase = base && { baseRef: base.recordRef, baseCommit: base.commit };
      }
      if (pending.baseRef && !pending.baseCommit && !acceptedBase) {
        if (await namesRemoteDefault(directory, pending.baseRef, signal)) {
          status("preparing_worktree_base");
        }
        let resolved = await resolveSessionWorktreeBase(directory, pending.baseRef, signal);
        if (
          !resolved.ok &&
          resolved.error.code === ErrorCodes.INVALID_REQUEST &&
          project?.source === "cloned"
        ) {
          await refreshProjectClone(project, cloneOptions);
          projectIdentity?.assertSelected();
          assertRunOwnership();
          resolved = await resolveSessionWorktreeBase(directory, pending.baseRef, signal);
        }
        if (!resolved.ok) {
          throw new Error(resolved.error.message);
        }
        acceptedBase = { baseCommit: resolved.value };
      }
      if (acceptedBase) {
        await pinPending({ ...pending, ...acceptedBase }, setup ? setupSource : undefined);
      }
      const worktreeTarget = {
        ...target,
        key: sessionKey,
        entry: saved,
        projectId: project?.id ?? saved.projectId,
        sandboxRequired: saved.sandbox === "required",
      };
      let setupSkipped = Boolean(
        request && !setup && params.onSetupSkipped && (await request.hasPossibleSetup()),
      );
      const result = await prepareSessionWorktree({
        cfg,
        target: worktreeTarget,
        workspace: directory,
        name: pending.name,
        baseRef: pending.baseRef,
        checkoutCommit: pending.baseCommit,
        checkoutFromRef:
          pending.baseRef !== undefined &&
          (acceptedBase !== undefined ||
            (pending.baseCommit !== undefined &&
              pending.baseCommit === params.resolvedWorktreeBase)),
        label: resolveExplicitSessionName(saved),
        runSetupScript:
          setup && repository && setup.allows(worktreeTarget)
            ? {
                repository,
                projectGitUrl: gitUrl,
                onRepositoryMismatch: () => {
                  setupSkipped = true;
                },
                allows: () => {
                  assertRunOwnership();
                  projectIdentity?.assertSelected();
                  fileSetup?.assertCurrent();
                  if (metadata && !sameSetupIntent(worktreeTarget.entry, metadata.readCurrent())) {
                    throw new Error(SESSION_PROJECT_OWNERSHIP_ERROR);
                  }
                  return setup.allows(worktreeTarget);
                },
              }
            : false,
        signal,
        commitGuard: assertProjectCurrent,
        onProgress: (stage) =>
          status(
            stage === "base"
              ? "preparing_worktree_base"
              : stage === "setup"
                ? "running_setup"
                : "creating_worktree",
          ),
        acceptedSource: pending.source,
        onPromptReady: params.onPromptReady
          ? async (promptWorkspace) => {
              const bound = await commitPreparedSessionWorkspace({
                prepared: promptWorkspace,
                signal,
                target,
                projectId: project?.id,
                assertCurrent: assertRunOwnership,
                assertEntry: assertSavedWorkspaceIntent,
                missingSessionMessage:
                  "Session disappeared while preparing its workspace; start a new session.",
              });
              saved = { ...saved, ...bound };
              Object.assign(entry, bound);
              params.onPromptReady?.();
            }
          : undefined,
      });
      if (!result.ok) {
        throw new Error(result.error.message);
      }
      const bound = await commitPreparedSessionWorkspace({
        prepared: result.value,
        signal,
        target,
        projectId: project?.id,
        assertCurrent: assertRunOwnership,
        assertEntry: assertSavedWorkspaceIntent,
        clearPendingIntent: true,
        missingSessionMessage:
          "Session disappeared while preparing its workspace; start a new session.",
      });
      Object.assign(entry, bound);
      delete entry.pendingProjectGitUrl;
      delete entry.pendingWorktree;
      assertRunOwnership();
      if (setupSkipped && request?.allows(worktreeTarget)) {
        params.onSetupSkipped?.();
      }
      emitSessionsChanged(context, { sessionKey, agentId, reason: "project" });
    });
  const handled = await withSessionActorStorage(
    target,
    {
      lifetime: { assertCurrent: assertRunOwnership, assertReadable: assertRunOwnership },
      authority: { assertCurrent: assertRunOwnership, authorize() {} },
    },
    async () => {
      await prepare();
      return true;
    },
  );
  if (!handled) {
    await prepare();
  }
  assertRunOwnership();
}
