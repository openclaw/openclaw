import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import {
  MCP_WORKSPACE_BINDING_ARGUMENT,
  type McpWorkspaceBindingOwner,
} from "../../gateway/mcp-grant-store.js";
import { resolveAuthorizedWorktreeRepository } from "../../gateway/worktree-authorization.js";
import { withLocalOnlyGit } from "../../infra/git-transport-policy.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { CliBackendWorktreeRefusalError } from "../../plugins/cli-backend-errors.js";
import type { CliBackendWorktreeCapability } from "../../plugins/cli-backend.types.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  readAdmittedRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../admitted-run-context.js";
import { WorktreeRepositoryError } from "../worktrees/errors.js";
import { slugifyWorktreeTitle } from "../worktrees/name.js";
import {
  captureNativeWorktreeCheckoutIdentity,
  CLI_NATIVE_WORKTREE_OWNER_PREFIX,
} from "../worktrees/owner.js";
import type { ResolvedRepository } from "../worktrees/repository-paths.js";
import type { ManagedWorktreeRecord } from "../worktrees/types.js";
import type { PreparedCliRunContext } from "./types.js";

const log = createSubsystemLogger("agents/cli-worktrees");

function nativeWorktreeRefusal(error: unknown): unknown {
  if (error instanceof WorktreeRepositoryError) {
    return new CliBackendWorktreeRefusalError(
      error.reason === "unborn"
        ? "repository-empty"
        : extractErrorCode(error) === "ERR_WORKTREE_GIT_NOT_CHECKOUT"
          ? "repository-required"
          : "repository-denied",
      { cause: error },
    );
  }
  if (
    collectNestedErrorCandidates(error).some((candidate) =>
      [
        "ERR_WORKTREE_GIT_TRANSPORT_REQUIRED",
        "ERR_WORKTREE_GIT_OBJECTS_MISSING",
        "ERR_WORKTREE_GIT_METADATA_UNAVAILABLE",
      ].includes(String(extractErrorCode(candidate))),
    )
  ) {
    return new CliBackendWorktreeRefusalError("repository-unavailable", { cause: error });
  }
  return error;
}

export function prepareCliWorktreeCapability(params: {
  context: PreparedCliRunContext;
  signal: AbortSignal;
}): { capability: CliBackendWorktreeCapability; settle: () => Promise<void> } {
  const run = params.context.params;
  const { instanceId } = run.admittedRunContext.operationalRunInstance;
  const cwd = params.context.cwd ?? params.context.workspaceDir;
  const executionHost = run.sessionEntry?.execHost ?? "gateway";
  const authority = readAdmittedRunOperatorAuthority(run.admittedRunContext);
  const creationAllowed =
    authority !== undefined && operatorScopeSatisfied("operator.write", authority.scopes);
  const admitted = resolveAdmittedRunActiveAssertion(run.admittedRunContext, params.signal);
  let settling = false;
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    if (!admitted || settling) {
      throw new CliBackendWorktreeRefusalError("inactive-run");
    }
    try {
      admitted.assertScopeCurrent();
    } catch (cause) {
      throw new CliBackendWorktreeRefusalError("inactive-run", { cause });
    }
  };
  let repository: Promise<ResolvedRepository> | undefined;
  const owned = new Map<
    string,
    {
      id: string;
      ownerId: string;
      release: () => Promise<void>;
      assertCheckoutCurrent: () => void;
      bind: (cwd: string) => string;
      admitRepositoryBinding: (record: ManagedWorktreeRecord) => Promise<void>;
    }
  >();
  const retiredPaths = new Set<string>();
  const tasks = new Map<string, Promise<string>>();
  const capability: CliBackendWorktreeCapability = Object.freeze({
    create: AsyncLocalStorage.bind(
      (request: Parameters<CliBackendWorktreeCapability["create"]>[0]) =>
        withLocalOnlyGit(async () => {
          assertCurrent();
          const signal = request.signal
            ? AbortSignal.any([params.signal, request.signal])
            : params.signal;
          signal.throwIfAborted();
          if (
            !creationAllowed ||
            !authority ||
            !params.context.hasNativeWorktreeCreationAuthority?.()
          ) {
            throw new CliBackendWorktreeRefusalError("permission-denied");
          }
          if (executionHost === "node") {
            throw new CliBackendWorktreeRefusalError("worker-required");
          }
          const prepareWorkspace = params.context.prepareNativeWorktreeWorkspaceBinding;
          if (!prepareWorkspace) {
            throw new CliBackendWorktreeRefusalError("workspace-unavailable");
          }
          let admitWorkspace: ReturnType<typeof prepareWorkspace>;
          try {
            admitWorkspace = prepareWorkspace();
          } catch (cause) {
            throw cause instanceof CliBackendWorktreeRefusalError
              ? cause
              : new CliBackendWorktreeRefusalError("workspace-unavailable", { cause });
          }
          const { resolveRepository } = await import("../worktrees/repository-paths.js");
          const source = await (repository ??= (async () => {
            const resolved = await resolveRepository(cwd);
            if (
              !(await resolveAuthorizedWorktreeRepository(
                resolved.repoRoot,
                run.config ?? {},
                authority.scopes,
              ))
            ) {
              throw new CliBackendWorktreeRefusalError("repository-denied");
            }
            return resolved;
          })().catch((error: unknown) => {
            repository = undefined;
            throw error;
          }));
          const requested = await resolveRepository(path.resolve(cwd, request.repository));
          if (requested.repoRoot !== source.repoRoot || requested.commonDir !== source.commonDir) {
            throw new CliBackendWorktreeRefusalError("repository-denied");
          }
          const slug = slugifyWorktreeTitle(request.name);
          if (!slug) {
            throw new CliBackendWorktreeRefusalError("invalid-request");
          }
          const taskKey = createHash("sha256")
            .update(`${instanceId}\0${request.name}`)
            .digest("hex");
          const ownerId = `${CLI_NATIVE_WORKTREE_OWNER_PREFIX}${instanceId}:${taskKey}`;
          const name = `native-${taskKey.slice(0, 12)}-${slug}`.slice(0, 64).replace(/-+$/u, "");
          let task = tasks.get(ownerId);
          while (task) {
            const cachedPath = await task;
            if (tasks.get(ownerId) !== task) {
              task = tasks.get(ownerId);
              continue;
            }
            const cached = owned.get(cachedPath);
            if (cached?.ownerId === ownerId) {
              try {
                cached.assertCheckoutCurrent();
                return { path: cachedPath };
              } catch {
                tasks.delete(ownerId);
                retiredPaths.add(cachedPath);
                await cached.release();
                if (owned.get(cachedPath) === cached) {
                  owned.delete(cachedPath);
                }
              }
            } else {
              tasks.delete(ownerId);
            }
            task = tasks.get(ownerId);
          }
          task = (async () => {
            const { requireGit } = await import("../worktrees/git.js");
            const { managedWorktrees } = await import("../worktrees/service.js");
            const { acquireWorktreeRunLease } = await import("../worktrees/run-lease.js");
            const checkoutCommit = await requireGit(
              source.sourceRoot,
              ["rev-parse", "--verify", "HEAD^{commit}"],
              {
                signal,
                beforeRun: assertCurrent,
                env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
              },
            );
            const record = await managedWorktrees.create({
              repoRoot: source.sourceRoot,
              name,
              checkoutCommit,
              ownerKind: "manual",
              ownerId,
              runSetupScript: false,
              provisionIgnoredFiles: false,
              signal,
              commitGuard: assertCurrent,
              admitCreation: async (target) => {
                if (target.repoRoot !== source.repoRoot || target.ownerId !== ownerId) {
                  throw new CliBackendWorktreeRefusalError("repository-denied");
                }
              },
            });
            const checkoutIsCurrent = captureNativeWorktreeCheckoutIdentity(
              record.path,
              source.commonDir,
            );
            const lease = await acquireWorktreeRunLease(record.id, {
              source: { context: captureOpenClawStateWorkerContext(), record },
            });
            const bindings = new Map<string, McpWorkspaceBindingOwner>();
            let handedBack = false;
            const assertCheckoutCurrent = () => {
              if (!checkoutIsCurrent()) {
                for (const binding of bindings.values()) {
                  binding.revoke();
                }
                bindings.clear();
                throw new CliBackendWorktreeRefusalError("checkout-changed");
              }
            };
            const bind = (toolCwd: string) => {
              if (handedBack) {
                throw new CliBackendWorktreeRefusalError("checkout-retired");
              }
              assertCheckoutCurrent();
              let binding = bindings.get(toolCwd);
              if (!binding) {
                try {
                  binding = admitWorkspace({
                    workspaceDir: record.path,
                    cwd: toolCwd,
                    isCurrent: checkoutIsCurrent,
                  });
                } catch (cause) {
                  throw new CliBackendWorktreeRefusalError("workspace-unavailable", { cause });
                }
                bindings.set(toolCwd, binding);
              }
              return binding.binding;
            };
            owned.set(record.path, {
              id: record.id,
              ownerId,
              assertCheckoutCurrent,
              release: () => {
                handedBack = true;
                for (const binding of bindings.values()) {
                  binding.revoke();
                }
                bindings.clear();
                return lease.release();
              },
              bind,
              admitRepositoryBinding: async (target) => {
                assertCheckoutCurrent();
                if (
                  target.id !== record.id ||
                  target.path !== record.path ||
                  target.repoRoot !== record.repoRoot ||
                  target.repoFingerprint !== record.repoFingerprint ||
                  target.ownerKind !== record.ownerKind ||
                  target.ownerId !== ownerId
                ) {
                  throw new CliBackendWorktreeRefusalError("cleanup-denied");
                }
              },
            });
            retiredPaths.delete(record.path);
            return record.path;
          })();
          tasks.set(ownerId, task);
          const pending = task;
          void pending.catch(() => {
            if (tasks.get(ownerId) === pending) {
              tasks.delete(ownerId);
            }
          });
          return { path: await task };
        }).catch((error: unknown) => {
          throw nativeWorktreeRefusal(error);
        }),
    ),
    remove: AsyncLocalStorage.bind(
      (request: Parameters<CliBackendWorktreeCapability["remove"]>[0]) =>
        withLocalOnlyGit(async () => {
          assertCurrent();
          const record = owned.get(request.path);
          if (!record) {
            throw new CliBackendWorktreeRefusalError("cleanup-denied");
          }
          const signal = request.signal
            ? AbortSignal.any([params.signal, request.signal])
            : params.signal;
          const { managedWorktrees } = await import("../worktrees/service.js");
          tasks.delete(record.ownerId);
          await record.release();
          record.assertCheckoutCurrent();
          const removed = await managedWorktrees.removeIfLossless(record.id, {
            signal,
            commitGuard: assertCurrent,
            admitRepositoryBinding: record.admitRepositoryBinding,
          });
          if (owned.get(request.path) === record) {
            owned.delete(request.path);
            retiredPaths.add(request.path);
          }
          return { removed };
        }).catch((error: unknown) => {
          throw nativeWorktreeRefusal(error);
        }),
    ),
    bindMcpToolCall: AsyncLocalStorage.bind(async (request) => {
      assertCurrent();
      const input = { ...request.input };
      delete input[MCP_WORKSPACE_BINDING_ARGUMENT];
      const requestedPath = path.resolve(cwd, request.cwd);
      for (const [root, record] of owned) {
        if (isPathInside(root, requestedPath)) {
          record.assertCheckoutCurrent();
          const requested = await fs.realpath(requestedPath);
          if (!isPathInside(root, requested)) {
            throw new CliBackendWorktreeRefusalError("workspace-denied");
          }
          return { ...input, [MCP_WORKSPACE_BINDING_ARGUMENT]: record.bind(requested) };
        }
      }
      if ([...retiredPaths].some((root) => isPathInside(root, requestedPath))) {
        throw new CliBackendWorktreeRefusalError("checkout-retired");
      }
      const requested = await fs.realpath(requestedPath);
      for (const [root, record] of owned) {
        if (isPathInside(root, requested)) {
          return { ...input, [MCP_WORKSPACE_BINDING_ARGUMENT]: record.bind(requested) };
        }
      }
      if ([...retiredPaths].some((root) => isPathInside(root, requested))) {
        throw new CliBackendWorktreeRefusalError("checkout-retired");
      }
      const parent = await fs.realpath(cwd);
      if (!isPathInside(parent, requested)) {
        throw new CliBackendWorktreeRefusalError("workspace-denied");
      }
      return input;
    }),
  });
  return {
    capability,
    settle: () =>
      withLocalOnlyGit(async () => {
        settling = true;
        await Promise.allSettled(tasks.values());
        if (!owned.size) {
          return;
        }
        const { managedWorktrees } = await import("../worktrees/service.js");
        for (const [worktreePath, record] of owned) {
          try {
            await record.release();
            record.assertCheckoutCurrent();
            await managedWorktrees.removeIfLossless(record.id, {
              admitRepositoryBinding: record.admitRepositoryBinding,
              commitGuard: () => {
                if (owned.get(worktreePath) !== record) {
                  throw new Error("Native worktree cleanup already settled.");
                }
              },
            });
            owned.delete(worktreePath);
          } catch (error) {
            log.warn(
              `Native worktree ${record.id} retained after cleanup failed: ${String(error)}`,
            );
          }
        }
      }),
  };
}
