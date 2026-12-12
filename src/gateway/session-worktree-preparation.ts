import fs from "node:fs/promises";
import path from "node:path";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import {
  captureWorkspaceFilesystemEvidence,
  createWorkspaceFilesystemSource,
} from "../agents/workspace-state-guard.js";
import {
  withWorktreeSourceWait,
  WORKTREE_CREATE_LEASE_WAIT_MS,
} from "../agents/worktrees/allocation.js";
import {
  InvalidWorktreeBaseRefError,
  namesRemoteDefault,
  resolveWorktreeBase,
} from "../agents/worktrees/base-ref.js";
import { SessionWorktreeSourceChangedError } from "../agents/worktrees/errors.js";
import { slugifyWorktreeTitle } from "../agents/worktrees/name.js";
import {
  captureWorktreeRegistryReadGuard,
  readRegistryWorktree,
  readSessionWorktreeBinding,
} from "../agents/worktrees/registry-read.js";
import { captureWorktreeRunEndContext } from "../agents/worktrees/run-end-lifecycle.js";
import { ManagedWorktreeService, WorktreeRepositoryError } from "../agents/worktrees/service.js";
import {
  withOwnedWorktreeSource,
  WorktreeSourceCaptureRequiredError,
} from "../agents/worktrees/source-access.js";
import {
  isManagedWorktreeSourcePath,
  resolveWorktreeSourceCheckoutRoot,
  withManagedWorktreeSource,
  withSessionWorktreeSource,
} from "../agents/worktrees/source-owner.js";
import { findWorktreeSource, readWorktreeSource } from "../agents/worktrees/source-store.js";
import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeSource,
  WorktreeSourceStage,
  WorktreeWaitBudget,
} from "../agents/worktrees/types.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasInternalHookListeners } from "../hooks/internal-hooks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { findGitRootAsync } from "../infra/git-root.js";
import { listWorkspaceProjects } from "../projects/project-registry.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { generateWorktreeSessionTitle } from "./dashboard-session-title.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import {
  canRequesterUseRepositoryUrl,
  hasFullProjectAccess,
  type ProjectRequester,
  resolveRequesterProject,
} from "./project-access.js";
import { prepareSessionCreateFilesystemRoot } from "./server-methods/session-create-root.js";
import type {
  PrepareGatewaySessionLifecycle,
  PreparedGatewaySessionLifecycle,
} from "./session-create-service.types.js";
import {
  resolveSessionProjectRootForRecord,
  resolveSpawnParentWorktreeSource,
  type SpawnParentWorktreeSource,
  selectSessionWorktreeProjectSource,
} from "./session-project-source.js";
import { prepareSessionRepositoryWorkspace } from "./session-repository-preparation.js";
import { invalidSessionRequest } from "./session-request-error.js";
import { resolveExplicitSessionName } from "./session-title-state.js";
import {
  createSessionWorktreeBinding,
  prepareSessionWorktreeCwd,
} from "./session-worktree-binding.js";
import type { createRepositoryWorkspaceMutationService } from "./worker-environments/repository-workspace-mutation.js";
import { forkSessionRepositoryWorkspace } from "./worker-environments/session-repository-checkpoints.js";

const SESSION_BRANCH_SLUG_MAX_LENGTH = 40;

/**
 * Resolve registered sources identically for dashboard and native child sessions.
 * This hands out source, so restricted requesters get a fresh visibility answer.
 */
export async function resolveSessionProjectRoot(
  cfg: OpenClawConfig,
  projectId: string,
  worktree: boolean,
  requester: ProjectRequester,
): Promise<Result<string, ErrorShape>> {
  const project = await resolveRequesterProject(cfg, projectId, requester, { fresh: true });
  if (!project) {
    return invalidSessionRequest(`unknown project id: ${projectId}`);
  }
  return resolveSessionProjectRootForRecord(project, worktree);
}

type AcceptedWorktreeSource = NonNullable<
  PreparedGatewaySessionLifecycle["pendingWorktree"]
>["source"];

/** Resolve explicit session selections through the same typed error boundary. */
export async function resolveSessionWorktreeBase(
  workspace: string,
  baseRef: string,
  signal?: AbortSignal,
  commitGuard?: () => void,
): Promise<Result<string, ErrorShape>> {
  try {
    return ok((await resolveWorktreeBase(workspace, baseRef, signal, commitGuard)).commit);
  } catch (error) {
    commitGuard?.();
    return err(
      errorShape(
        error instanceof InvalidWorktreeBaseRefError
          ? ErrorCodes.INVALID_REQUEST
          : ErrorCodes.UNAVAILABLE,
        formatErrorMessage(error),
      ),
    );
  }
}

/** Only an explicit administrator may run repository setup on the Gateway host. */
export function canRunSessionWorktreeSetup(
  requiredProfile: string | undefined,
  scopes: readonly string[] | undefined,
): boolean {
  return !requiredProfile && scopes?.includes(ADMIN_SCOPE) === true;
}

/** One worktree preparation owner for synchronous creation and admitted first turns. */
export async function prepareSessionWorktree(params: {
  cfg: OpenClawConfig;
  target: Parameters<PrepareGatewaySessionLifecycle>[0];
  workspace: string | { kind: "empty" };
  name?: string;
  baseRef?: string;
  checkoutCommit?: string;
  label?: string;
  runSetupScript: boolean;
  signal?: AbortSignal;
  commitGuard?: () => void;
  withSource?: WorktreeSourceStage;
  waitBudget?: WorktreeWaitBudget;
  acceptedSource?: AcceptedWorktreeSource;
  preparedSource?: ManagedWorktreeSource;
  withRollback?: SpawnParentWorktreeSource["withRollback"];
  onProgress?: CreateManagedWorktreeParams["onProgress"];
  prepareCheckout?: CreateManagedWorktreeParams["prepareCheckout"];
  onPromptReady?: (prepared: PreparedGatewaySessionLifecycle) => Promise<void>;
}): ReturnType<PrepareGatewaySessionLifecycle> {
  const { target, commitGuard } = params;
  const waitBudget = params.waitBudget ?? { remainingMs: WORKTREE_CREATE_LEASE_WAIT_MS };
  const context = captureWorktreeRunEndContext(process.env);
  const env = { ...process.env, ...context.environment };
  const worktrees = new ManagedWorktreeService({ env, getConfig: () => params.cfg });
  const sandboxRequired =
    target.sandboxRequired === true ||
    target.entry?.sandbox === "required" ||
    resolveSandboxRuntimeStatus({
      cfg: params.cfg,
      agentId: target.agentId,
      sessionKey: target.key,
      preparedSessionEntry: target.entry ?? null,
    }).sandboxed;
  let withSource = params.withSource;
  let withRollback = params.withRollback;
  const checkSource = async () => {
    commitGuard?.();
    if (withSource) {
      await withWorktreeSourceWait(withSource, waitBudget, (current) => {
        commitGuard?.();
        current.assertCurrent();
      });
    }
  };
  try {
    await checkSource();
    const workspace = typeof params.workspace === "string" ? params.workspace : undefined;
    if (sandboxRequired && workspace && !withSource && params.acceptedSource?.kind === "worktree") {
      const accept = captureWorktreeRegistryReadGuard(context, "source-record");
      const source = await readRegistryWorktree(context, params.acceptedSource.id);
      const assertSourceCurrent = accept(source);
      commitGuard?.();
      const filesystem = await captureWorkspaceFilesystemEvidence(workspace);
      const root = filesystem.canonical;
      if (!source || source.ownerKind !== "session" || source.repoRoot !== root) {
        throw new SessionWorktreeSourceChangedError(
          "Accepted managed source is no longer available",
        );
      }
      const assertHostCurrent = composeSessionSourceAssertion([
        commitGuard,
        createWorkspaceFilesystemSource(filesystem, () => {}),
      ]);
      const assertCurrent = composeSessionSourceAssertion([assertHostCurrent, assertSourceCurrent]);
      // An archived parent retains this registry/snapshot owner. Its session is
      // no longer the child's authority once the locked creation accepted intent.
      withSource = async (run) => {
        assertCurrent();
        return await run({
          assertCurrent,
          signal: params.signal,
          workerAuthority: {
            assertCurrent: assertHostCurrent,
            workspaceEvidence: [filesystem],
            predicates: [
              {
                kind: "source-record",
                id: source.id,
                ownerId: source.ownerId,
                repoRoot: root,
                repoFingerprint: source.repoFingerprint,
              },
            ],
          },
        });
      };
    }
    // Registry custody authorizes source-only preparation, not direct host access.
    // Requester visibility (project-access.ts) is enforced when the session, spawn
    // or inherited child is created; this admitted turn only materializes that choice.
    // The resulting session is executed through its private sandbox projection.
    if (sandboxRequired && workspace && !withSource) {
      const projectId =
        target.projectId ??
        target.entry?.projectId ??
        (params.acceptedSource?.kind === "project" ? params.acceptedSource.id : undefined);
      const selected = await selectSessionWorktreeProjectSource(projectId, params.signal);
      if (selected) {
        const filesystem = await captureWorkspaceFilesystemEvidence(workspace);
        const expectedRoot = filesystem.canonical;
        withSource = async (run, acquisition) =>
          await selected.withCurrent((current) => {
            const assertCurrent = composeSessionSourceAssertion(
              [
                commitGuard,
                current.assertCurrent,
                createWorkspaceFilesystemSource(filesystem, () => {}),
              ],
              (assertSources) => {
                assertSources();
                if (!current.project || current.project.repoRoot !== expectedRoot) {
                  throw new SessionWorktreeSourceChangedError(
                    "Selected project changed during guest workspace preparation",
                  );
                }
              },
            );
            assertCurrent();
            return run({
              ...current,
              assertCurrent,
              workerAuthority: {
                assertCurrent,
                workspaceEvidence: [filesystem],
              },
            });
          }, acquisition);
        withRollback = selected.withRollback;
      }
    }
    // Raw paths and workspace aliases retain the selected-agent boundary.
    if (sandboxRequired && workspace && !withSource) {
      const root = await prepareSessionCreateFilesystemRoot({
        cfg: params.cfg,
        enforceSandboxContainment: true,
        sandboxRequired: true,
        requestedProjectId: target.projectId ?? target.entry?.projectId,
        sessionCwd: workspace,
        sessionKey: target.key,
        targetAgentId: target.agentId,
      });
      commitGuard?.();
      if (!root.ok) {
        return root;
      }
    }
    const boundId = normalizeOptionalString(target.entry?.worktree?.id);
    const existing = await readSessionWorktreeBinding(context, boundId, target.key);
    commitGuard?.();
    if (existing && (existing.ownerKind !== "session" || existing.ownerId !== target.key)) {
      return err(
        errorShape(ErrorCodes.UNAVAILABLE, "session worktree binding has a different owner"),
      );
    }
    let existingDirectory = false;
    if (existing) {
      try {
        existingDirectory = (await fs.lstat(existing.path)).isDirectory();
      } catch {
        existingDirectory = false;
      }
    }
    if (workspace && !params.preparedSource && !existingDirectory) {
      const prepare = async (assertCurrent: () => void) => {
        const record =
          params.acceptedSource?.kind === "worktree"
            ? await readRegistryWorktree(context, params.acceptedSource.id)
            : undefined;
        const selected =
          params.acceptedSource?.kind === "source"
            ? await readWorktreeSource(env, params.acceptedSource.id)
            : undefined;
        const continueWithSource = (source?: ManagedWorktreeSource) =>
          withSessionWorktreeSource(
            {
              env,
              cfg: params.cfg,
              agentId: target.agentId,
              sessionKey: target.key,
              repoRoot: workspace,
              sourceBoundary: withSource
                ? workspace
                : sandboxRequired
                  ? resolveAgentWorkspaceDir(params.cfg, target.agentId)
                  : path.parse(workspace).root,
              admittedWorkspace: withSource
                ? workspace
                : sandboxRequired
                  ? resolveAgentWorkspaceDir(params.cfg, target.agentId)
                  : undefined,
              projectId: target.projectId ?? target.entry?.projectId,
              source,
              baseRef: params.baseRef,
              checkoutCommit: params.checkoutCommit,
              signal: params.signal,
              assertCurrent,
            },
            (current) =>
              Promise.resolve({
                source: current.source,
                commit: current.commit,
                baseRef: current.baseRef,
              }),
          );
        if (record) {
          return withManagedWorktreeSource(
            { env, cfg: params.cfg, record, signal: params.signal, commitGuard: assertCurrent },
            (current) => continueWithSource(current.source),
          );
        }
        if (params.acceptedSource?.kind === "source" && !selected) {
          throw new SessionWorktreeSourceChangedError(
            "Accepted managed source is no longer available",
          );
        }
        return continueWithSource(selected);
      };
      const prepared = await (withSource
        ? withWorktreeSourceWait(withSource, waitBudget, (current) =>
            prepare(() => {
              commitGuard?.();
              current.assertCurrent();
            }),
          )
        : prepare(() => commitGuard?.()));
      return prepareSessionWorktree({
        ...params,
        withSource,
        withRollback,
        preparedSource: prepared.source,
        checkoutCommit: prepared.commit,
        baseRef: params.baseRef ?? prepared.baseRef,
      });
    }
    // New allocations return their source root; reuse and early prompts need it beforehand.
    const repository =
      workspace && (params.preparedSource || existing) && (existing || params.onPromptReady)
        ? {
            sourceRoot: await resolveWorktreeSourceCheckoutRoot(
              env,
              workspace,
              params.preparedSource?.originPath ??
                existing!.source?.originPath ??
                existing!.repoRoot,
            ),
            canonicalRoot: params.preparedSource?.repoRoot ?? existing!.repoRoot,
          }
        : undefined;
    await checkSource();
    if (existing && existingDirectory) {
      if (
        workspace &&
        (params.preparedSource
          ? existing.repoRoot !== params.preparedSource.repoRoot
          : !(await isManagedWorktreeSourcePath(env, existing, workspace)))
      ) {
        return invalidSessionRequest("session worktree belongs to a different repository");
      }
      // Replaying the recorded selection reuses the checkout; changing it must not rebase it.
      if (
        (params.name && existing.name !== params.name) ||
        (params.baseRef && existing.baseRef !== params.baseRef)
      ) {
        return invalidSessionRequest(
          `session is already bound to worktree ${existing.name} (${existing.branch})`,
        );
      }
    }
    await checkSource();
    const createParams = {
      ownerKind: "session" as const,
      ownerId: target.key,
      name: params.name,
      suggestedName: slugifyWorktreeTitle(params.label ?? "", SESSION_BRANCH_SLUG_MAX_LENGTH),
      signal: params.signal,
      commitGuard,
      withSource,
      waitBudget,
      withRollback,
      onProgress: params.onProgress,
      // Sandboxes require a published registry owner before creating their projection.
      // Nested cwd discovery also retains complete checkout as its prompt boundary.
      ...(params.onPromptReady &&
      !sandboxRequired &&
      // Bootstrap hooks can read configured or custom paths outside the prepared files.
      !hasInternalHookListeners("agent", "bootstrap") &&
      repository &&
      workspace === repository.sourceRoot
        ? {
            onPromptReady: async (
              worktree: Parameters<NonNullable<CreateManagedWorktreeParams["onPromptReady"]>>[0],
            ) => {
              commitGuard?.();
              await params.onPromptReady!({
                spawnedCwd: worktree.path,
                sessionRoot: worktree.path,
                worktree: createSessionWorktreeBinding(worktree, workspace),
              });
              commitGuard?.();
            },
          }
        : {}),
    };
    const {
      record: worktree,
      materialized,
      sourceRoot,
    } = workspace
      ? await worktrees.createWithOutcome({
          ...createParams,
          repoRoot: workspace,
          source: params.preparedSource,
          baseRef: params.baseRef,
          checkoutCommit: params.checkoutCommit,
          prepareCheckout: params.prepareCheckout,
          runSetupScript: sandboxRequired ? false : params.runSetupScript,
          provisionIgnoredFiles: !sandboxRequired,
        })
      : { ...(await worktrees.createEmptyWithOutcome(createParams)), sourceRoot: undefined };
    const rollback = materialized
      ? async () => await worktrees.rollbackPreparation(worktree, withRollback)
      : undefined;
    const accept = async (
      assertSourceCurrent?: () => void,
    ): Promise<Result<PreparedGatewaySessionLifecycle, ErrorShape>> => {
      commitGuard?.();
      assertSourceCurrent?.();
      const spawnedCwd = await prepareSessionWorktreeCwd(
        worktree.path,
        sourceRoot ?? repository?.sourceRoot,
        workspace,
      );
      const sessionRoot = await fs.realpath(worktree.path);
      commitGuard?.();
      assertSourceCurrent?.();
      return ok({
        spawnedCwd,
        sessionRoot,
        worktree: createSessionWorktreeBinding(
          worktree,
          workspace ?? worktree.repoRoot,
          target.entry?.worktree,
        ),
        ...(rollback ? { rollback } : {}),
        ...(withSource
          ? {
              withCommit: async <T>(
                run: (assertCurrent: SessionSourceAssertion, signal?: AbortSignal) => Promise<T>,
              ) =>
                await withWorktreeSourceWait(withSource!, waitBudget, (current) =>
                  run(current.assertCurrent, current.signal),
                ),
            }
          : {}),
      });
    };
    try {
      return withSource
        ? await withWorktreeSourceWait(withSource, waitBudget, (current) =>
            accept(current.assertCurrent),
          )
        : await accept();
    } catch (error) {
      const failures = [error];
      try {
        await rollback?.();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `${formatErrorMessage(error)}; worktree cleanup failed: ${formatErrorMessage(failures[1])}`,
          { cause: error },
        );
      }
      throw error;
    }
  } catch (error) {
    // Closed delegated authority remains an exception for its admission owner.
    commitGuard?.();
    if (
      collectNestedErrorCandidates(error).some(
        (cause) => cause instanceof SessionWorktreeSourceChangedError,
      )
    ) {
      throw error;
    }
    const invalidRequest =
      error instanceof WorktreeRepositoryError || error instanceof InvalidWorktreeBaseRefError;
    return err(
      errorShape(
        invalidRequest ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        formatErrorMessage(error),
      ),
    );
  }
}

async function canRequesterInheritParentSource(
  cfg: OpenClawConfig,
  source: NonNullable<Awaited<ReturnType<typeof resolveSpawnParentWorktreeSource>>>,
  requester: ProjectRequester,
): Promise<boolean> {
  if (hasFullProjectAccess(requester)) {
    return true;
  }
  if (source.kind === "repository") {
    return await canRequesterUseRepositoryUrl(cfg, source.repository.url, requester, {
      fresh: true,
    });
  }
  if (source.projectId) {
    return (
      (await resolveRequesterProject(cfg, source.projectId, requester, { fresh: true })) !==
      undefined
    );
  }
  // A cwd-based worktree has no registry identity; only an agent workspace (a
  // workspace pseudo-project, governed by roles.agents) is allowed.
  const root = path.resolve(source.workspace);
  return listWorkspaceProjects(cfg).some((project) => path.resolve(project.repoRoot) === root);
}

/** Select and prepare worktree intent while the existing session lifecycle owns the target. */
export async function prepareSessionWorktreeCreation(params: {
  cfg: OpenClawConfig;
  target: Parameters<PrepareGatewaySessionLifecycle>[0];
  workspace?: string | { kind: "empty" };
  inheritParentKey?: string;
  /** Inherited children receive the parent's source, so the child's requester must reach it. */
  projectRequester: ProjectRequester;
  repositoryMutations?: Pick<ReturnType<typeof createRepositoryWorkspaceMutationService>, "fork">;
  projectGitUrl?: string;
  name?: string;
  baseRef?: string;
  deferWorktree: boolean;
  hasInitialTurn?: boolean;
  label?: string;
  titleSource: string;
  currentUserMessage?: string;
  useRequestedTitleSelection: boolean;
  runSetupScript: boolean;
  signal?: AbortSignal;
  commitGuard: () => void;
  onTitleError: (error: unknown) => void;
  onTitleStateChanged: () => void;
}): ReturnType<PrepareGatewaySessionLifecycle> {
  const { cfg, target: lifecycleTarget, signal, commitGuard, name } = params;
  let { baseRef } = params;
  const waitBudget = { remainingMs: WORKTREE_CREATE_LEASE_WAIT_MS };
  commitGuard();
  const acceptedWorktree = params.inheritParentKey ? lifecycleTarget.entry?.worktree : undefined;
  const acceptedPending = params.inheritParentKey
    ? lifecycleTarget.entry?.pendingWorktree
    : undefined;
  baseRef ??= acceptedPending?.baseRef;
  const inheritedBaseCommit =
    baseRef === acceptedPending?.baseRef ? acceptedPending?.baseCommit : undefined;
  if (acceptedPending && !acceptedPending.workspace) {
    if (lifecycleTarget.entry?.pendingProjectGitUrl) {
      // The admitted first-turn owner materializes this child's recorded clone intent.
      return ok({});
    }
    return err(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Saved worktree workspace is invalid; select the repository and retry.",
      ),
    );
  }
  const parentSource =
    params.inheritParentKey &&
    !acceptedWorktree &&
    !acceptedPending &&
    !lifecycleTarget.entry?.repositoryWorkspaceId
      ? await resolveSpawnParentWorktreeSource(params.inheritParentKey, lifecycleTarget.agentId, {
          signal,
        })
      : undefined;
  if (
    parentSource &&
    !(await canRequesterInheritParentSource(cfg, parentSource, params.projectRequester))
  ) {
    return invalidSessionRequest(
      "The parent session's project is not available to this requester.",
    );
  }
  commitGuard();
  if (parentSource?.kind === "repository") {
    if (name || baseRef) {
      return invalidSessionRequest(
        "Inherited repository helpers use the accepted base; omit worktreeName and worktreeBaseRef.",
      );
    }
    if (params.hasInitialTurn || params.deferWorktree) {
      return invalidSessionRequest(
        "Create the repository helper without an initial turn, dispatch it with sessions.dispatch, then send the message with sessions.send.",
      );
    }
    const { repository } = parentSource;
    const assertCurrent = composeSessionSourceAssertion(
      [parentSource.assertCurrent],
      (assertSources) => {
        commitGuard();
        assertSources();
      },
    );
    if (!repository.baseCommit && !repository.diskAuthority) {
      return await prepareSessionRepositoryWorkspace(
        {
          url: repository.url,
          ...(repository.requestedRef ? { ref: repository.requestedRef } : {}),
        },
        {
          branchPrefix: cfg.repositoryBranchPrefix,
          runSetupScript: repository.runSetupScript && params.runSetupScript,
          assertCurrent,
        },
      )(lifecycleTarget);
    }
    const store = getSessionRepositoryWorkspaceStore();
    const source = captureOpenClawStateWorkerContext({ path: store.path });
    const target = { agentId: lifecycleTarget.agentId, sessionKey: lifecycleTarget.key };
    const options = {
      branchPrefix: cfg.repositoryBranchPrefix,
      runSetupScript: params.runSetupScript,
      assertCurrent,
    };
    if (repository.diskAuthority && !params.repositoryMutations) {
      return err(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Repository child export is unavailable; reconnect the original disk and retry.",
        ),
      );
    }
    const workspace = repository.diskAuthority
      ? await params.repositoryMutations!.fork({
          ...options,
          target,
          repository,
          sessionId: parentSource.sessionId,
          agentId: repository.agentId,
          sessionKey: repository.sessionKey,
        })
      : await forkSessionRepositoryWorkspace({
          ...options,
          ...target,
          store,
          sourceWorkspaceId: repository.workspaceId,
        });
    return ok({
      repositoryWorkspaceId: workspace.workspaceId,
      withCommit: (run) => run(assertCurrent, signal),
      rollback: () =>
        store.delete({
          workspaceId: workspace.workspaceId,
          assertCurrent: () => source.admission.assertCurrent(),
        }),
    });
  }
  const inheritedSource = parentSource;
  const withSource = inheritedSource?.withCurrent;
  // The child keeps the project identity of the source it inherits.
  const projectId = inheritedSource?.projectId;
  const withCommit: PreparedGatewaySessionLifecycle["withCommit"] = withSource
    ? async (run) =>
        await withWorktreeSourceWait(withSource, waitBudget, (current) => {
          current.assertCurrent();
          return run(current.assertCurrent, current.signal);
        })
    : undefined;
  const workspace =
    params.workspace ??
    acceptedWorktree?.canonicalWorkspaceDir ??
    acceptedWorktree?.repoRoot ??
    acceptedPending?.workspace ??
    inheritedSource?.workspace ??
    resolveAgentWorkspaceDir(cfg, lifecycleTarget.agentId);
  if (withSource) {
    await withWorktreeSourceWait(withSource, waitBudget, (current) => {
      commitGuard();
      current.assertCurrent();
    });
  }
  let preparedSource: ManagedWorktreeSource | undefined;
  let baseCommit = inheritedBaseCommit;
  const deferred = (
    selectedWorkspace: string,
  ): Result<PreparedGatewaySessionLifecycle, ErrorShape> =>
    ok({
      projectId,
      withCommit,
      pendingWorktree: {
        ...(params.projectGitUrl ? {} : { workspace: selectedWorkspace }),
        ...(preparedSource || inheritedSource?.source || acceptedPending?.source
          ? {
              source: preparedSource
                ? { kind: "source" as const, id: preparedSource.id }
                : (inheritedSource?.source ?? acceptedPending?.source),
            }
          : {}),
        name,
        baseRef,
        baseCommit,
        titleSource: params.titleSource,
      },
    });
  let preparationSource = withSource;
  if (typeof workspace === "string" && !params.projectGitUrl && !lifecycleTarget.entry?.worktree) {
    if (!withSource) {
      const selectedProjectId =
        projectId ?? lifecycleTarget.projectId ?? lifecycleTarget.entry?.projectId;
      const selectedProject = selectedProjectId
        ? await resolveRequesterProject(cfg, selectedProjectId, params.projectRequester, {
            fresh: true,
          })
        : undefined;
      if (selectedProjectId && !selectedProject) {
        return invalidSessionRequest(`unknown project id: ${selectedProjectId}`);
      }
      if (!selectedProject || selectedProject.source === "workspace") {
        const root = await prepareSessionCreateFilesystemRoot({
          cfg,
          enforceSandboxContainment: true,
          sandboxRequired:
            lifecycleTarget.sandboxRequired === true ||
            lifecycleTarget.entry?.sandbox === "required",
          requestedProjectId: selectedProjectId,
          sessionCwd: workspace,
          sessionKey: lifecycleTarget.key,
          targetAgentId: lifecycleTarget.agentId,
        });
        commitGuard();
        if (!root.ok) {
          return root;
        }
      } else if ((await fs.realpath(selectedProject.repoRoot)) !== (await fs.realpath(workspace))) {
        return invalidSessionRequest("Selected project no longer owns the requested repository");
      } else {
        const selected = await selectSessionWorktreeProjectSource(selectedProject.id, signal);
        if (!selected) {
          throw new SessionWorktreeSourceChangedError("Selected project is no longer available");
        }
        preparationSource = (run, acquisition) =>
          selected.withCurrent(async (current) => {
            if (!current.project || current.project.repoRoot !== selectedProject.repoRoot) {
              throw new SessionWorktreeSourceChangedError(
                "Selected project changed during source capture",
              );
            }
            current.assertCurrent();
            return run(current);
          }, acquisition);
      }
    }
    if (params.deferWorktree) {
      const context = captureWorktreeRunEndContext(process.env);
      const env = { ...process.env, ...context.environment };
      const accepted = inheritedSource?.source ?? acceptedPending?.source;
      const source =
        accepted?.kind === "source"
          ? await readWorktreeSource(env, accepted.id)
          : accepted?.kind === "worktree"
            ? (await readRegistryWorktree(context, accepted.id))?.source
            : await findWorktreeSource(env, (await findGitRootAsync(workspace)) ?? workspace);
      if (
        baseRef &&
        baseRef !== "HEAD" &&
        !baseCommit &&
        source &&
        source.exposedAt === undefined &&
        (accepted || source.ownership === "host")
      ) {
        const explicitBase = baseRef;
        try {
          const pinned = await withOwnedWorktreeSource(
            { env, source, signal, commitGuard },
            async ({ source: current, guard }) => {
              if (
                await namesRemoteDefault(
                  current.storagePath,
                  explicitBase,
                  guard.signal,
                  guard.commitGuard,
                )
              ) {
                return undefined;
              }
              return resolveSessionWorktreeBase(
                current.storagePath,
                explicitBase,
                guard.signal,
                guard.commitGuard,
              );
            },
          );
          if (pinned && !pinned.ok) {
            return pinned;
          }
          if (pinned?.ok) {
            preparedSource = source;
            baseCommit = pinned.value;
          }
        } catch (error) {
          if (!(error instanceof WorktreeSourceCaptureRequiredError)) {
            throw error;
          }
        }
      }
      if (
        !inheritedSource?.source &&
        !acceptedPending?.source &&
        !(await findGitRootAsync(workspace))
      ) {
        return invalidSessionRequest(`not a git checkout: ${workspace}`);
      }
      return deferred(workspace);
    }
    const context = captureWorktreeRunEndContext(process.env);
    const env = { ...process.env, ...context.environment };
    const accepted = inheritedSource?.source ?? acceptedPending?.source;
    const prepare = async (assertCurrent: () => void) => {
      const record =
        accepted?.kind === "worktree"
          ? await readRegistryWorktree(context, accepted.id)
          : undefined;
      const selectedSource =
        accepted?.kind === "source" ? await readWorktreeSource(env, accepted.id) : undefined;
      const sandboxedSource =
        lifecycleTarget.sandboxRequired === true ||
        lifecycleTarget.entry?.sandbox === "required" ||
        resolveSandboxRuntimeStatus({
          cfg,
          agentId: lifecycleTarget.agentId,
          sessionKey: lifecycleTarget.key,
          preparedSessionEntry: lifecycleTarget.entry ?? null,
        }).sandboxed;
      const admittedWorkspace = preparationSource
        ? workspace
        : sandboxedSource
          ? resolveAgentWorkspaceDir(cfg, lifecycleTarget.agentId)
          : undefined;
      const select = (source?: ManagedWorktreeSource) =>
        withSessionWorktreeSource(
          {
            env,
            cfg,
            agentId: lifecycleTarget.agentId,
            sessionKey: lifecycleTarget.key,
            repoRoot: workspace,
            sourceBoundary: admittedWorkspace ?? path.parse(workspace).root,
            admittedWorkspace,
            projectId: projectId ?? lifecycleTarget.projectId ?? lifecycleTarget.entry?.projectId,
            source,
            baseRef,
            checkoutCommit: baseCommit,
            signal,
            assertCurrent,
          },
          async (current) => ({
            source: current.source,
            commit: current.commit,
            baseRef: current.baseRef,
          }),
        );
      if (record) {
        return withManagedWorktreeSource(
          { env, cfg, record, signal, commitGuard: assertCurrent },
          (current) => select(current.source),
        );
      }
      if (accepted?.kind === "source" && !selectedSource) {
        throw new SessionWorktreeSourceChangedError(
          "Accepted managed source is no longer available",
        );
      }
      return select(selectedSource);
    };
    try {
      const selected = await (preparationSource
        ? withWorktreeSourceWait(preparationSource, waitBudget, (current) =>
            prepare(() => {
              commitGuard();
              current.assertCurrent();
            }),
          )
        : prepare(commitGuard));
      preparedSource = selected.source;
      baseCommit = selected.commit;
      baseRef ??= selected.baseRef;
    } catch (error) {
      commitGuard();
      return err(
        errorShape(
          error instanceof InvalidWorktreeBaseRefError || error instanceof WorktreeRepositoryError
            ? ErrorCodes.INVALID_REQUEST
            : ErrorCodes.UNAVAILABLE,
          formatErrorMessage(error),
        ),
      );
    }
  }
  if (params.deferWorktree && typeof workspace === "string") {
    return deferred(workspace);
  }
  // Empty creates have no persisted generation until the lifecycle owner commits.
  const title =
    !name && !params.label && lifecycleTarget.entry && lifecycleTarget.titleModelSelection !== null
      ? await generateWorktreeSessionTitle({
          cfg,
          agentId: lifecycleTarget.agentId,
          // Pre-commit naming uses the saved account until this chat owns a new selection.
          entry: params.useRequestedTitleSelection
            ? { ...lifecycleTarget.entry, ...lifecycleTarget.titleModelSelection }
            : lifecycleTarget.entry,
          sessionId: lifecycleTarget.entry.sessionId,
          sessionKey: lifecycleTarget.key,
          storePath: lifecycleTarget.storePath,
          currentUserMessage: params.currentUserMessage,
          userMessage: params.titleSource,
          commitGuard,
          withSource,
          waitBudget,
          onError: params.onTitleError,
          onTitleStateChanged: params.onTitleStateChanged,
        })
      : undefined;
  const prepared = await prepareSessionWorktree({
    cfg,
    target: lifecycleTarget,
    workspace,
    name,
    baseRef,
    checkoutCommit: baseCommit,
    preparedSource,
    label: params.label ?? title ?? resolveExplicitSessionName(lifecycleTarget.entry),
    runSetupScript: params.runSetupScript,
    signal,
    commitGuard,
    withSource,
    waitBudget,
    withRollback: inheritedSource?.withRollback,
  });
  return prepared.ok
    ? ok({ ...prepared.value, projectId, ...(withCommit ? { withCommit } : {}) })
    : prepared;
}
