import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { CliBackendWorktreeCapability } from "../../plugins/cli-backend.types.js";
import {
  type AdmittedRunContext,
  resolveAdmittedRunActiveAssertion,
} from "../admitted-run-context.js";
import { resolveBeforeToolCallApprovalOutcome } from "../agent-tools.before-tool-call.approval.js";
import { buildHarnessHostRequester } from "../harness/host-requester.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../tools/gateway-caller-context.js";
import { slugifyWorktreeTitle } from "../worktrees/name.js";
import type { ResolvedRepository } from "../worktrees/repository-paths.js";
import type { ManagedWorktreeCreationTarget } from "../worktrees/types.js";
import type { PreparedCliRunContext } from "./types.js";

const log = createSubsystemLogger("agents/cli-worktrees");
const admittedWorktreeApprovals = new WeakMap<AdmittedRunContext, Map<string, Promise<void>>>();

/** Native worktree hooks borrow one host-issued run, never native or repository policy. */
export function prepareCliWorktreeCapability(params: {
  context: PreparedCliRunContext;
  signal: AbortSignal;
  onPendingApproval: (delta: number) => void;
}): { capability: CliBackendWorktreeCapability; settle: () => Promise<void> } {
  const run = params.context.params;
  const { runId: taskId, instanceId } = run.admittedRunContext.operationalRunInstance;
  const cwd = params.context.cwd ?? params.context.workspaceDir;
  const executionHost = run.sessionEntry?.execHost ?? "gateway";
  const ownerPluginId = params.context.backendResolved.pluginId;
  const admitted = resolveAdmittedRunActiveAssertion(run.admittedRunContext, params.signal);
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    if (!admitted) {
      throw new Error("Native worktree creation needs an active OpenClaw run. Start a new turn.");
    }
    // Admission freezes policy. Only the captured run binding and Stop signal remain live.
    admitted.assertScopeCurrent();
  };
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: run.admittedRunContext,
    receiptAuthority: assertCurrent,
    approvalSignals: [params.signal],
    agentId: run.agentId,
    sessionKey: run.sessionKey,
    turnSourceChannel: run.messageChannel ?? run.messageProvider,
    turnSourceTo: run.chatId ?? run.currentChannelId,
    turnSourceAccountId: run.agentAccountId,
    turnSourceThreadId: run.currentThreadTs,
  });
  // Repository identity is selected by the executor's cwd. It is not supplied by the plugin.
  let repository: Promise<ResolvedRepository> | undefined;
  const owned = new Map<string, { id: string; ownerId: string }>();
  let approvals = admittedWorktreeApprovals.get(run.admittedRunContext);
  if (!approvals) {
    approvals = new Map();
    admittedWorktreeApprovals.set(run.admittedRunContext, approvals);
  }
  const grantedScopes = approvals;
  const tasks = new Map<string, Promise<string>>();
  const approve = (target: ManagedWorktreeCreationTarget, signal: AbortSignal) => {
    const key = JSON.stringify([
      instanceId,
      target.repoRoot,
      target.path,
      target.ownerId,
      executionHost,
    ]);
    let approval = grantedScopes.get(key);
    if (!approval) {
      approval = (async () => {
        params.onPendingApproval(1);
        try {
          const outcome = await withGatewayToolCallerIdentity(caller, () =>
            resolveBeforeToolCallApprovalOutcome({
              toolName: "worktrees.create",
              signal,
              baseParams: { repository: target.repoRoot, destination: target.path },
              result: {
                requireApproval: {
                  pluginId: ownerPluginId,
                  title: "Create a worktree on the computer running OpenClaw?",
                  description: `Allow task ${taskId} to create and reuse ${target.path} from ${target.repoRoot} on the computer running OpenClaw?`,
                  allowedDecisions: ["allow-once", "deny"],
                },
              },
              ctx: {
                agentId: run.agentId,
                config: run.config,
                cwd,
                workspaceDir: params.context.workspaceDir,
                sessionKey: run.sessionKey,
                sessionId: run.sessionId,
                runId: taskId,
                trigger: run.trigger,
                approvalReviewerDeviceId: run.approvalReviewerDeviceId,
                requester: buildHarnessHostRequester(run),
                turnSourceChannel: run.messageChannel ?? run.messageProvider,
                turnSourceTo: run.chatId ?? run.currentChannelId,
                turnSourceAccountId: run.agentAccountId,
                turnSourceThreadId: run.currentThreadTs,
              },
            }),
          );
          if (!outcome || outcome.blocked) {
            throw new Error(
              outcome?.blocked
                ? outcome.reason
                : "Native worktree approval is unavailable. Start an interactive OpenClaw task to request approval.",
            );
          }
          assertCurrent();
          signal.throwIfAborted();
        } finally {
          params.onPendingApproval(-1);
        }
      })();
      grantedScopes.set(key, approval);
      void approval.catch(() => grantedScopes.delete(key));
    }
    return approval;
  };
  const capability: CliBackendWorktreeCapability = Object.freeze({
    create: AsyncLocalStorage.bind(
      async (request: Parameters<CliBackendWorktreeCapability["create"]>[0]) => {
        assertCurrent();
        const signal = request.signal
          ? AbortSignal.any([params.signal, request.signal])
          : params.signal;
        signal.throwIfAborted();
        if (!caller || !ownerPluginId) {
          throw new Error(
            "Native worktree creation needs an admitted agent session that can receive host approvals. Start an interactive OpenClaw task.",
          );
        }
        if (executionHost === "node") {
          throw new Error(
            "This worktree request is for the computer running OpenClaw. Use the selected worker’s worktree action.",
          );
        }
        const { resolveRepository } = await import("../worktrees/repository-paths.js");
        const source = await (repository ??= resolveRepository(cwd));
        const requested = await resolveRepository(path.resolve(cwd, request.repository));
        if (requested.repoRoot !== source.repoRoot || requested.commonDir !== source.commonDir) {
          throw new Error(
            "Native worktree repository is outside this task. Start a task in that repository to request host admission.",
          );
        }
        const slug = slugifyWorktreeTitle(request.name);
        if (!slug) {
          throw new Error("Native worktree needs a nonempty name.");
        }
        const taskKey = createHash("sha256").update(`${instanceId}\0${request.name}`).digest("hex");
        const ownerId = `cli-native:${instanceId}:${taskKey}`;
        const name = `native-${taskKey.slice(0, 12)}-${slug}`.slice(0, 64).replace(/-+$/u, "");
        let task = tasks.get(ownerId);
        if (!task) {
          task = (async () => {
            const { requireGit } = await import("../worktrees/git.js");
            const { managedWorktrees } = await import("../worktrees/service.js");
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
                  throw new Error(
                    "Native worktree target is outside this task’s admitted repository. Start a task in that repository.",
                  );
                }
                await approve(target, signal);
              },
            });
            owned.set(record.path, { id: record.id, ownerId });
            return record.path;
          })();
          tasks.set(ownerId, task);
          void task.catch(() => tasks.delete(ownerId));
        }
        const result = await task;
        assertCurrent();
        signal.throwIfAborted();
        return { path: result };
      },
    ),
    remove: AsyncLocalStorage.bind(
      async (request: Parameters<CliBackendWorktreeCapability["remove"]>[0]) => {
        assertCurrent();
        const record = owned.get(request.path);
        if (!record) {
          throw new Error(
            "Native worktree removal is outside this task. Use the owning worktree's cleanup action.",
          );
        }
        const signal = request.signal
          ? AbortSignal.any([params.signal, request.signal])
          : params.signal;
        const { managedWorktrees } = await import("../worktrees/service.js");
        const removed = await managedWorktrees.removeIfLossless(record.id, {
          signal,
          commitGuard: assertCurrent,
        });
        if (removed) {
          owned.delete(request.path);
          tasks.delete(record.ownerId);
        }
        return { removed };
      },
    ),
  });
  return {
    capability,
    settle: async () => {
      // The executor has stopped native input and joined its iterator. Cleanup keeps
      // custody of exactly these issued records after the turn's admission closes.
      await Promise.allSettled(tasks.values());
      if (!owned.size) {
        return;
      }
      const { managedWorktrees } = await import("../worktrees/service.js");
      for (const [worktreePath, record] of owned) {
        try {
          await managedWorktrees.removeIfLossless(record.id, {
            commitGuard: () => {
              if (owned.get(worktreePath) !== record) {
                throw new Error("Native worktree cleanup already settled.");
              }
            },
          });
          owned.delete(worktreePath);
        } catch (error) {
          log.warn(`Native worktree ${record.id} retained after cleanup failed: ${String(error)}`);
        }
      }
    },
  };
}
