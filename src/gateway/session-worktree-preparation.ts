import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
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
  prepareLocalDefault,
  resolveWorktreeBase,
} from "../agents/worktrees/base-ref.js";
import {
  SessionWorktreeSourceChangedError,
  WorktreePendingContentionError,
  WorktreeSlotLimitError,
  type WorktreeCapacityRefusal,
} from "../agents/worktrees/errors.js";
import { insideGitCheckout, runGit } from "../agents/worktrees/git.js";
import {
  captureWorktreeRegistryReadGuard,
  readRegistryWorktree,
  readSessionWorktreeBinding,
} from "../agents/worktrees/registry-read.js";
import {
  resolveRepositoryFromRealPath,
  resolveRepositoryPaths,
} from "../agents/worktrees/repository-paths.js";
import { captureWorktreeRunEndContext } from "../agents/worktrees/run-end-lifecycle.js";
import { ManagedWorktreeService, WorktreeRepositoryError } from "../agents/worktrees/service.js";
import type {
  CreateManagedWorktreeParams,
  WorktreeSetupRepository,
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
import { requireGitCommandOutput } from "../infra/git-exec.js";
import { parseConfiguredProjectGitUrl } from "../projects/project-git-url.runtime.js";
import {
  findProjectsByCanonicalGitUrl,
  listWorkspaceProjects,
  resolveProjectRegistry,
  resolveRecordedProjectByRoot,
} from "../projects/project-registry.js";
import type { ProjectRegistryRecord } from "../projects/project-registry.types.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { generateWorktreeSessionTitle } from "./dashboard-session-title.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import {
  canRequesterUseRepositoryUrl,
  hasFullProjectAccess,
  type ProjectRequester,
  resolveRequesterProject,
} from "./project-access.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { isSyntheticGatewayCaller } from "./server-methods/gateway-personal-caller.js";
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
import { invalidSessionRequest, nonGitWorktreeSourceMessage } from "./session-request-error.js";
import { resolveExplicitSessionName } from "./session-title-state.js";
import {
  createSessionWorktreeBinding,
  prepareSessionWorktreeCwd,
  sessionBranchSlug,
} from "./session-worktree-binding.js";
import type { createRepositoryWorkspaceMutationService } from "./worker-environments/repository-workspace-mutation.js";
import { forkSessionRepositoryWorkspace } from "./worker-environments/session-repository-checkpoints.js";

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

export async function resolveSessionWorktreeBase(
  workspace: string,
  baseRef: string,
  signal?: AbortSignal,
  commitGuard?: () => void,
  markEffects?: () => void,
): Promise<Result<string, ErrorShape>> {
  try {
    const base = await resolveWorktreeBase(
      workspace,
      baseRef,
      signal,
      commitGuard,
      "preserve",
      undefined,
      () => {
        markEffects?.();
        return prepareLocalDefault(workspace, signal, commitGuard, "preserve");
      },
    );
    return ok(base.commit);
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

type WorktreeTarget = Parameters<PrepareGatewaySessionLifecycle>[0];

function requiresSessionSandbox(cfg: OpenClawConfig, target: WorktreeTarget) {
  return (
    target.sandboxRequired === true ||
    target.entry?.sandbox === "required" ||
    resolveSandboxRuntimeStatus({
      cfg,
      agentId: target.agentId,
      sessionKey: target.key,
      preparedSessionEntry: target.entry ?? null,
    }).sandboxed
  );
}

function isDirectSetupClient(client: GatewayClient) {
  const info = client.connect.client;
  return (
    (info?.id === GATEWAY_CLIENT_NAMES.CLI && info.mode === GATEWAY_CLIENT_MODES.CLI) ||
    (info?.id === GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT && info.mode === GATEWAY_CLIENT_MODES.BACKEND)
  );
}

type SessionSetupCaller = {
  runId: string | undefined;
  authority: AdmittedRunOperatorAuthority | undefined;
  getCurrentConfig: () => OpenClawConfig;
  client?: GatewayClient | null;
};

function hasCurrentRepositoryPrincipal(
  client: GatewayClient,
  authority: AdmittedRunOperatorAuthority | undefined,
) {
  const principal = client.internal?.remoteIngressPrincipal;
  const ingress = authority?.ingress;
  if (
    !principal ||
    !authority ||
    !ingress ||
    !client.internal?.authenticatedOperator ||
    !isDeepStrictEqual(principal.principal, ingress.principal) ||
    principal.signal.aborted ||
    principal.signal !== ingress.signal ||
    principal.bindingId !== ingress.bindingId ||
    principal.pluginId !== ingress.pluginId ||
    principal.audienceId !== ingress.audienceId ||
    principal.authenticatedUserProfile.profileId !== authority.profileId ||
    client.authenticatedUserProfile?.profileId !== authority.profileId ||
    !principal.scopes.includes(ADMIN_SCOPE) ||
    !ingress.scopeCeiling.includes(ADMIN_SCOPE) ||
    !authority.scopes.includes(ADMIN_SCOPE)
  ) {
    return false;
  }
  try {
    principal.assertCurrent();
    return true;
  } catch {
    return false;
  }
}

function isSessionSetupOperator(params: SessionSetupCaller, repositoryOnly = false) {
  const { client, authority, runId, getCurrentConfig } = params;
  if (
    !runId ||
    (client !== undefined &&
      (!client ||
        client.connect.role !== "operator" ||
        client.internal?.sessionCreation?.requesterSessionKey ||
        isSyntheticGatewayCaller(client)))
  ) {
    return false;
  }
  if (client?.internal?.remoteIngressPrincipal || authority?.ingress) {
    if (!repositoryOnly || !client || !hasCurrentRepositoryPrincipal(client, authority)) {
      return false;
    }
  } else if (client && !client.connId) {
    return false;
  }
  return (
    (!authority || (authority.grant.owner && !authority.signal?.aborted)) &&
    (!client || (!client.invalidated && !client.connectionSignal?.aborted)) &&
    !getCurrentConfig().cloudWorkers?.requiredProfile &&
    (client ? client.connect.scopes : authority?.scopes)?.includes(ADMIN_SCOPE) === true
  );
}

export function canInitializeSessionRepository(params: SessionSetupCaller) {
  return Boolean(params.client) && isSessionSetupOperator(params, true);
}

const SETUP_GIT_URL =
  /^(?:https:\/\/[A-Za-z0-9.-]+(?::443)?\/|ssh:\/\/git@[A-Za-z0-9.-]+(?::22)?\/|git@[A-Za-z0-9.-]+:)[\w.-]+\/[\w.-]+\/?$/u;

function setupGitUrl(value: string | undefined) {
  return value && SETUP_GIT_URL.test(value) ? parseConfiguredProjectGitUrl(value)?.url : undefined;
}

type SetupCheckout = WorktreeSetupRepository & { worktreePath: string };

export const SESSION_SETUP_SKIPPED =
  "Repository setup was skipped because OpenClaw could not verify the selected repository. Check the repository and its Git origin before requesting a new worktree.";
const SESSION_SETUP_PENDING =
  "Repository setup is unconfirmed. Check the new worktree for the expected setup results before using it. If you disconnect, you may miss a warning.";

export async function captureSessionSetupRepository(
  workspace: string,
  selection?: { gitUrl?: string; project: ProjectRegistryRecord },
  checkout?: SetupCheckout,
  onSource?: (root: string) => void,
) {
  try {
    const directory = await fs.realpath(workspace);
    const repository = await resolveRepositoryFromRealPath(directory, workspace);
    const { sourceRoot, repoRoot, commonDir, originUrl } = repository;
    onSource?.(sourceRoot);
    if (
      checkout &&
      (checkout.sourceRoot !== sourceRoot ||
        checkout.repoRoot !== repoRoot ||
        checkout.commonDir !== commonDir ||
        checkout.originUrl !== originUrl)
    ) {
      return undefined;
    }
    const local =
      selection?.project.source === "registered" && !selection.gitUrl
        ? selection.project
        : undefined;
    if (local && local.repoRoot !== sourceRoot) {
      return undefined;
    }
    const clone = local ? undefined : selection;
    const checkouts = new Set([sourceRoot, repoRoot]);
    let project: ProjectRegistryRecord | undefined;
    for (const root of checkouts) {
      const record =
        clone && root === sourceRoot
          ? clone.project
          : await resolveRecordedProjectByRoot(root, { source: "cloned" });
      if (!record) {
        continue;
      }
      if (project || record.repoRoot !== root) {
        return undefined;
      }
      project = record;
    }
    const cloneOrigin = setupGitUrl(project?.originUrl);
    if (
      project &&
      (!cloneOrigin ||
        (clone && directory !== sourceRoot) ||
        (clone?.gitUrl && clone.gitUrl !== cloneOrigin))
    ) {
      return undefined;
    }
    if (local || cloneOrigin) {
      const matchesOrigin = (url: string) =>
        !/[\r\n]/u.test(url) &&
        (!local || url === (local.originUrl ?? "")) &&
        (!cloneOrigin || setupGitUrl(url) === cloneOrigin);
      if (!matchesOrigin(originUrl)) {
        return undefined;
      }
      if (checkout) {
        checkouts.add(checkout.worktreePath);
      }
      for (const cwd of checkouts) {
        const origins = await runGit(cwd, ["remote", "get-url", "--all", "origin"]);
        if (!originUrl) {
          const missing =
            origins.termination === "exit" &&
            origins.code === 2 &&
            !origins.stdout &&
            !origins.stdoutTruncatedBytes;
          if (!missing) {
            return undefined;
          }
          continue;
        }
        const effective = requireGitCommandOutput("git remote get-url --all origin", origins);
        if (!matchesOrigin(effective.replace(/\r?\n$/u, ""))) {
          return undefined;
        }
      }
    }
    const roots = await Promise.all(
      [...new Set([directory, sourceRoot, repoRoot, commonDir])].map(async (root) => {
        const stat = await fs.stat(root, { bigint: true });
        if (!stat.isDirectory() || !stat.ino) {
          return undefined;
        }
        return [root, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
      }),
    );
    return roots.every(Boolean)
      ? sha256Hex(
          JSON.stringify([
            directory,
            sourceRoot,
            repoRoot,
            commonDir,
            originUrl,
            roots,
            project?.id,
          ]),
        )
      : undefined;
  } catch {
    return undefined;
  }
}

export async function requestedSetupRepository(
  cfg: OpenClawConfig,
  workspace: string,
  selection: {
    projectId?: string;
    projectGitUrl?: string;
    checkout?: SetupCheckout;
    onSource?: (root: string) => void;
  },
) {
  const { projectId, projectGitUrl, checkout, onSource } = selection;
  if (!projectGitUrl) {
    if (projectId) {
      const project = await resolveProjectRegistry(cfg, projectId).catch(() => undefined);
      if (!project || project.id !== projectId) {
        return undefined;
      }
      if (project.source === "registered" || project.source === "cloned") {
        return captureSessionSetupRepository(workspace, { project }, checkout, onSource);
      }
    }
    return captureSessionSetupRepository(workspace, undefined, checkout, onSource);
  }
  const gitUrl = setupGitUrl(projectGitUrl);
  if (!gitUrl) {
    return undefined;
  }
  const projects = await findProjectsByCanonicalGitUrl(cfg, gitUrl).catch(() => undefined);
  if (!checkout && projects?.length === 0) {
    return "fresh-clone";
  }
  const project = projects?.length === 1 ? projects[0] : undefined;
  return (
    project &&
    captureSessionSetupRepository(
      checkout ? workspace : project.repoRoot,
      { gitUrl, project },
      checkout,
      onSource,
    )
  );
}

export function sessionWorktreeSetupRequest(params: SessionSetupCaller) {
  const { client, authority, runId, getCurrentConfig } = params;
  if (!isSessionSetupOperator(params) || (client && !isDirectSetupClient(client))) {
    return false;
  }
  const recovered = captureQueuedOperatorRecoverySource(authority);
  if (recovered?.kind === "gateway" && recovered.snapshot.sourceIngress !== "internal") {
    return false;
  }
  const connection = client?.connId;
  const source = recovered?.kind === "gateway" ? recovered : connection;
  if (!source) {
    return false;
  }
  let sourceRoot: string | undefined;
  return {
    onSource: (root: string) => {
      sourceRoot = root;
    },
    async hasPossibleSetup() {
      if (!sourceRoot) {
        return true;
      }
      const script = await fs
        .stat(path.join(sourceRoot, ".openclaw", "worktree-setup.sh"))
        .catch(() => undefined);
      return script?.isFile() === true && (script.mode & 0o111) !== 0;
    },
    sourceFor(target: { agentId: string; sessionKey: string }, repository: string | undefined) {
      return (
        repository &&
        sha256Hex(JSON.stringify([runId, source, target.agentId, target.sessionKey, repository]))
      );
    },
    allows: (target: WorktreeTarget) =>
      (!client || (client.connId === connection && isDirectSetupClient(client))) &&
      isSessionSetupOperator(params) &&
      !requiresSessionSandbox(getCurrentConfig(), target),
  };
}

export type SessionWorktreeSetupRequest = ReturnType<typeof sessionWorktreeSetupRequest>;

type SessionWorktreePreparationResult =
  | { ok: true; value: PreparedGatewaySessionLifecycle }
  | { ok: false; error: ErrorShape; capacityRefusal?: WorktreeCapacityRefusal };

async function resolveSessionWorktreeSandboxSource(params: {
  cfg: OpenClawConfig;
  projectId?: string;
  requestedProjectId?: string;
  workspace: string;
  sessionKey: string;
  targetAgentId: string;
  signal?: AbortSignal;
  commitGuard?: () => void;
}) {
  const selected = await selectSessionWorktreeProjectSource(params.projectId, params.signal);
  params.commitGuard?.();
  if (selected) {
    return { ok: true as const, selected };
  }
  const root = await prepareSessionCreateFilesystemRoot({
    cfg: params.cfg,
    enforceSandboxContainment: true,
    sandboxRequired: true,
    requestedProjectId: params.requestedProjectId,
    sessionCwd: params.workspace,
    sessionKey: params.sessionKey,
    targetAgentId: params.targetAgentId,
  });
  params.commitGuard?.();
  if (!root.ok) {
    return root;
  }
  return { ok: true as const, selected: undefined };
}

export async function prepareSessionWorktree(params: {
  cfg: OpenClawConfig;
  target: Parameters<PrepareGatewaySessionLifecycle>[0];
  workspace: string | { kind: "empty" };
  name?: string;
  baseRef?: string;
  checkoutCommit?: string;
  checkoutFromRef?: boolean;
  label?: string;
  runSetupScript:
    | false
    | {
        repository: string;
        projectGitUrl?: string;
        allows: () => boolean;
        onRepositoryMismatch?: () => void;
      };
  signal?: AbortSignal;
  commitGuard?: () => void;
  markEffects?: () => void;
  withSource?: WorktreeSourceStage;
  waitBudget?: WorktreeWaitBudget;
  acceptedSource?: AcceptedWorktreeSource;
  withRollback?: SpawnParentWorktreeSource["withRollback"];
  onProgress?: CreateManagedWorktreeParams["onProgress"];
  prepareCheckout?: CreateManagedWorktreeParams["prepareCheckout"];
  onPromptReady?: (prepared: PreparedGatewaySessionLifecycle) => Promise<void>;
}): Promise<SessionWorktreePreparationResult> {
  const { target, commitGuard } = params;
  const waitBudget = params.waitBudget ?? { remainingMs: WORKTREE_CREATE_LEASE_WAIT_MS };
  const context = captureWorktreeRunEndContext(process.env);
  const env = { ...process.env, ...context.environment };
  const worktrees = new ManagedWorktreeService({ env, getConfig: () => params.cfg });
  const sandboxRequired = requiresSessionSandbox(params.cfg, target);
  const setup = !sandboxRequired && params.runSetupScript;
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
    if (sandboxRequired && workspace && !withSource) {
      const projectId =
        target.projectId ??
        target.entry?.projectId ??
        (params.acceptedSource?.kind === "project" ? params.acceptedSource.id : undefined);
      const sandboxSource = await resolveSessionWorktreeSandboxSource({
        cfg: params.cfg,
        projectId,
        requestedProjectId: target.projectId ?? target.entry?.projectId,
        workspace,
        sessionKey: target.key,
        targetAgentId: target.agentId,
        signal: params.signal,
        commitGuard,
      });
      if (!sandboxSource.ok) {
        return sandboxSource;
      }
      const { selected } = sandboxSource;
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
    const boundId = normalizeOptionalString(target.entry?.worktree?.id);
    const existing = await readSessionWorktreeBinding(context, boundId, target.key);
    commitGuard?.();
    const repository =
      workspace && (existing || params.onPromptReady)
        ? await resolveRepositoryPaths(workspace)
        : undefined;
    await checkSource();
    if (existing && (existing.ownerKind !== "session" || existing.ownerId !== target.key)) {
      return err(
        errorShape(ErrorCodes.UNAVAILABLE, "session worktree binding has a different owner"),
      );
    }
    let existingDirectory = false;
    if (existing) {
      try {
        existingDirectory = (await fs.lstat(existing.path)).isDirectory();
      } catch {}
    }
    if (existing && existingDirectory) {
      if (repository && existing.repoRoot !== repository.canonicalRoot) {
        return invalidSessionRequest("session worktree belongs to a different repository");
      }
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
      suggestedName: sessionBranchSlug(params.label),
      signal: params.signal,
      commitGuard,
      withSource,
      waitBudget,
      withRollback,
      onProgress: params.onProgress,
      ...(params.onPromptReady &&
      !sandboxRequired &&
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
    params.markEffects?.();
    const {
      record: worktree,
      materialized,
      sourceRoot,
    } = workspace
      ? await worktrees.createWithOutcome({
          ...createParams,
          repoRoot: workspace,
          baseRef: params.baseRef,
          checkoutCommit: params.checkoutCommit,
          checkoutFromRef: params.checkoutFromRef,
          prepareCheckout: params.prepareCheckout,
          runSetupScript: setup && setup.allows(),
          canStartSetup: setup
            ? {
                matchesRepository: async (checkout, worktreePath) => {
                  const current = await requestedSetupRepository(params.cfg, workspace, {
                    projectId: target.projectId,
                    projectGitUrl: setup.projectGitUrl,
                    checkout: { ...checkout, worktreePath },
                  });
                  if (current !== setup.repository) {
                    setup.onRepositoryMismatch?.();
                    return false;
                  }
                  return true;
                },
                allows: setup.allows,
              }
            : undefined,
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
      const spawnedCwd = await prepareSessionWorktreeCwd(worktree.path, sourceRoot, workspace);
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
    const capacityRefusal =
      error instanceof WorktreeSlotLimitError
        ? error.reason
        : error instanceof WorktreePendingContentionError
          ? "capacity-pending"
          : undefined;
    return {
      ok: false,
      error: errorShape(
        invalidRequest ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        formatErrorMessage(error),
      ),
      ...(capacityRefusal ? { capacityRefusal } : {}),
    };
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
  const root = path.resolve(source.workspace);
  return listWorkspaceProjects(cfg).some((project) => path.resolve(project.repoRoot) === root);
}

export async function prepareSessionWorktreeCreation(params: {
  cfg: OpenClawConfig;
  target: Parameters<PrepareGatewaySessionLifecycle>[0];
  workspace?: string | { kind: "empty" };
  inheritParentKey?: string;
  inheritedRepositoryAuthority?: AdmittedRunOperatorAuthority;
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
  runSetupScript: SessionWorktreeSetupRequest;
  onSetupWarning?: (warning: string) => void;
  signal?: AbortSignal;
  commitGuard: () => void;
  markEffects?: () => void;
  onTitleError: (error: unknown) => void;
  onTitleStateChanged: () => void;
}): ReturnType<PrepareGatewaySessionLifecycle> {
  const {
    cfg,
    target: lifecycleTarget,
    signal,
    commitGuard,
    name,
    baseRef,
    deferWorktree,
  } = params;
  const waitBudget = { remainingMs: WORKTREE_CREATE_LEASE_WAIT_MS };
  commitGuard();
  const request = params.runSetupScript;
  const setup = request && request.allows(lifecycleTarget) ? request : false;
  const acceptedWorktree = params.inheritParentKey ? lifecycleTarget.entry?.worktree : undefined;
  const acceptedPending = params.inheritParentKey
    ? lifecycleTarget.entry?.pendingWorktree
    : undefined;
  if (acceptedPending && !acceptedPending.workspace) {
    if (lifecycleTarget.entry?.pendingProjectGitUrl) {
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
    const authority = params.inheritedRepositoryAuthority;
    const runSetupScript = repository.runSetupScript && authority?.grant.owner === true;
    const assertCurrent = composeSessionSourceAssertion(
      [parentSource.assertCurrent],
      (assertSources) => {
        commitGuard();
        assertSources();
        if (runSetupScript) {
          authority.signal?.throwIfAborted();
        }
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
          runSetupScript,
          assertCurrent,
          markEffects: params.markEffects,
        },
      )(lifecycleTarget);
    }
    const store = getSessionRepositoryWorkspaceStore();
    const source = captureOpenClawStateWorkerContext({ path: store.path });
    const target = { agentId: lifecycleTarget.agentId, sessionKey: lifecycleTarget.key };
    const options = {
      branchPrefix: cfg.repositoryBranchPrefix,
      runSetupScript,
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
    params.markEffects?.();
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
  if (
    typeof workspace === "string" &&
    !params.projectGitUrl &&
    !(await insideGitCheckout(workspace))
  ) {
    return invalidSessionRequest(nonGitWorktreeSourceMessage(params.workspace));
  }
  const repository =
    setup && typeof workspace === "string"
      ? await requestedSetupRepository(cfg, workspace, {
          projectId: lifecycleTarget.projectId,
          projectGitUrl: params.projectGitUrl,
          onSource: setup.onSource,
        })
      : undefined;
  if (
    setup &&
    typeof workspace === "string" &&
    (!repository || deferWorktree) &&
    (await setup.hasPossibleSetup()) &&
    setup.allows(lifecycleTarget)
  ) {
    params.onSetupWarning?.(repository ? SESSION_SETUP_PENDING : SESSION_SETUP_SKIPPED);
  }
  commitGuard();
  const resolvedBase =
    typeof workspace === "string" &&
    baseRef &&
    !params.projectGitUrl &&
    !lifecycleTarget.entry?.worktree &&
    !(
      deferWorktree &&
      params.hasInitialTurn &&
      (await namesRemoteDefault(workspace, baseRef, signal, commitGuard))
    )
      ? withSource
        ? await withWorktreeSourceWait(withSource, waitBudget, (current) =>
            resolveSessionWorktreeBase(
              workspace,
              baseRef,
              signal,
              () => {
                commitGuard();
                current.assertCurrent();
              },
              params.markEffects,
            ),
          )
        : await resolveSessionWorktreeBase(
            workspace,
            baseRef,
            signal,
            commitGuard,
            params.markEffects,
          )
      : undefined;
  if (resolvedBase && !resolvedBase.ok) {
    return resolvedBase;
  }
  const baseCommit = resolvedBase?.value;
  if (deferWorktree && typeof workspace === "string") {
    if (requiresSessionSandbox(cfg, lifecycleTarget) && !withSource && !params.projectGitUrl) {
      const effectiveProjectId =
        projectId ?? lifecycleTarget.projectId ?? lifecycleTarget.entry?.projectId;
      const sandboxSource = await resolveSessionWorktreeSandboxSource({
        cfg,
        projectId: effectiveProjectId,
        requestedProjectId: effectiveProjectId,
        workspace,
        sessionKey: lifecycleTarget.key,
        targetAgentId: lifecycleTarget.agentId,
        signal,
        commitGuard,
      });
      if (!sandboxSource.ok) {
        return sandboxSource;
      }
    }
    return {
      ok: true,
      value: {
        projectId,
        withCommit,
        ...(setup
          ? {
              worktreeSetupSource: setup.sourceFor(
                {
                  agentId: lifecycleTarget.agentId,
                  sessionKey: lifecycleTarget.key,
                },
                repository,
              ),
            }
          : {}),
        pendingWorktree: {
          ...(params.projectGitUrl ? {} : { workspace }),
          ...(inheritedSource?.source || acceptedPending?.source
            ? { source: inheritedSource?.source ?? acceptedPending?.source }
            : {}),
          name,
          baseRef,
          baseCommit,
          titleSource: params.titleSource,
        },
      },
    };
  }
  const needsTitle = !name && !params.label && lifecycleTarget.titleModelSelection !== null;
  if (needsTitle && lifecycleTarget.entry) {
    params.markEffects?.();
  }
  const title =
    needsTitle && lifecycleTarget.entry
      ? await generateWorktreeSessionTitle({
          cfg,
          agentId: lifecycleTarget.agentId,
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
    checkoutFromRef: resolvedBase !== undefined,
    label: params.label ?? title ?? resolveExplicitSessionName(lifecycleTarget.entry),
    runSetupScript:
      setup && repository && !params.projectGitUrl
        ? {
            repository,
            allows: () => setup.allows(lifecycleTarget),
            onRepositoryMismatch: () => {
              if (setup.allows(lifecycleTarget)) {
                params.onSetupWarning?.(SESSION_SETUP_SKIPPED);
              }
            },
          }
        : false,
    signal,
    commitGuard,
    markEffects: params.markEffects,
    withSource,
    waitBudget,
    withRollback: inheritedSource?.withRollback,
  });
  return prepared.ok
    ? ok({ ...prepared.value, projectId, ...(withCommit ? { withCommit } : {}) })
    : prepared;
}
