import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { WorktreeCapacityRefusal } from "../agents/worktrees/errors.js";
import { publishTranscriptUpdate } from "../config/sessions/session-accessor.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.sqlite-transcript-reports.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
import { SWITCHED_WORKSPACE_GENERATION } from "../config/sessions/session-prior-workspace-boundary.js";
import {
  isSwitchableProjectSession,
  isUnboundProjectSession,
} from "../config/sessions/session-project-eligibility.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../sessions/session-controller.lifecycle.js";
import type { SkillSnapshot } from "../skills/types.js";
import { resolveRequesterProject, type ProjectRequester } from "./project-access.js";
import { emitSessionsChanged } from "./server-methods/session-change-event.js";
import { assertRequiredWorkerSessionCreateCurrent } from "./server-methods/session-create-required-worker.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { prepareSessionFileWorkspace } from "./session-file-workspace.js";
import { commitPreparedSessionWorkspace } from "./session-lifecycle-preparation.js";
import {
  describeProjectSwitchRequesterBlocker,
  describeSessionProjectSandboxBlocker,
} from "./session-project-move-policy.js";
import { resolveSessionProjectRootForRecord } from "./session-project-source.js";
import {
  listUnsavedIgnoredFiles,
  SessionCheckoutNotSavedError,
  withParkedSessionCheckout,
} from "./session-project-switch.js";
import { resolveExplicitSessionName } from "./session-title-state.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import {
  findSessionWorkspaceBlocker,
  type SessionWorkspaceBlocker,
} from "./session-work-blocker.js";
import {
  applyUnsavedWork,
  CarryWorkRefusedError,
  deleteCarryRef,
  importCarriedWork,
  type CarrySource,
} from "./session-workspace-carry.js";
import { prepareSessionWorktree } from "./session-worktree-preparation.js";
import {
  readSessionWorkerPlacementAsync,
  resolveSessionWorkerPlacementMutationError,
} from "./worker-environments/session-placement-lifecycle.js";

const log = createSubsystemLogger("gateway/project-move");

// An explicit refusal before the workspace commit. An unexpected error can lose
// the result after committing, so it does not establish that nothing moved.
export class ProjectMoveDeclinedError extends Error {
  constructor(
    message: string,
    readonly reason?:
      | "project-unavailable"
      | CarryWorkRefusedError["reason"]
      | SessionWorkspaceBlocker["kind"]
      | WorktreeCapacityRefusal,
  ) {
    super(message);
  }
}

/**
 * Moves the workspace boundary into the checkout history and closes `priorWorkspace`, so a
 * version that predates switching refuses old file links instead of opening another project's.
 */
function recordProjectSwitch(params: {
  entry: InternalSessionEntry;
  from: { worktreeId: string; projectId: string };
  worktreeId: string;
  workspaceDir: string;
  through: { generation: string | null; maxSeq: number | null };
}): Pick<InternalSessionEntry, "priorWorkspace" | "pastCheckouts"> {
  const { entry, from, worktreeId, workspaceDir, through } = params;
  const { sessionId, priorWorkspace: prior } = entry;
  const recorded = entry.pastCheckouts ?? [];
  const firstMove =
    recorded.length === 0 && prior?.sessionId === sessionId && prior.worktreeId === from.worktreeId
      ? [{ sessionId, through: prior.through }]
      : [];
  const githubPullRequest = entry.worktree?.githubPullRequest;
  return {
    priorWorkspace: {
      sessionId,
      worktreeId,
      workspaceDir: prior?.workspaceDir ?? workspaceDir,
      fileRoot: prior?.fileRoot ?? workspaceDir,
      through: { generation: SWITCHED_WORKSPACE_GENERATION, maxSeq: 0 },
    },
    pastCheckouts: [
      ...recorded,
      ...firstMove,
      { ...from, sessionId, through, ...(githubPullRequest ? { githubPullRequest } : {}) },
    ],
  };
}

export class ProjectSwitchIgnoredFilesError extends ProjectMoveDeclinedError {
  constructor(readonly files: string[]) {
    const shown = files.slice(0, 10).join(", ");
    const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
    super(
      `Switching would delete ignored files that are not saved: ${shown}${more}. Nothing was moved; confirm to switch anyway.`,
    );
  }
}

async function describeSwitchBlocker(params: {
  context: GatewayRequestContext;
  target: { agentId: string; sessionKey: string };
  entry: InternalSessionEntry;
  requester: ProjectRequester;
}): Promise<string | undefined> {
  const { context, target, entry } = params;
  const requesterBlocker = describeProjectSwitchRequesterBlocker(params.requester);
  if (requesterBlocker) {
    return requesterBlocker;
  }
  const sandboxed =
    entry.sandbox === "required" ||
    resolveSandboxRuntimeStatus({
      cfg: context.getRuntimeConfig(),
      ...target,
      preparedSessionEntry: entry,
    }).sandboxed;
  if (sandboxed) {
    return "A sandboxed conversation cannot switch projects yet; nothing was moved.";
  }
  await readSessionWorkerPlacementAsync({ context, sessionId: entry.sessionId });
  return resolveSessionWorkerPlacementMutationError({
    action: "switch",
    context,
    key: target.sessionKey,
    sessionId: entry.sessionId,
  })?.message;
}

/** What a switch would refuse on, so the options list and the tool can say so up front. */
export async function previewProjectSwitch(params: {
  context: GatewayRequestContext;
  session: { agentId: string; sessionKey: string };
  requester: ProjectRequester;
}): Promise<{ projectId: string; blocker?: string; ignoredFiles: string[] } | undefined> {
  const { context, session: target } = params;
  const { entry } = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: context.getRuntimeConfig(),
    agentId: target.agentId,
    key: target.sessionKey,
    projection: "full",
  });
  if (!entry || !isSwitchableProjectSession(entry)) {
    return undefined;
  }
  const blocker = await describeSwitchBlocker({ ...params, target, entry });
  return {
    projectId: entry.projectId,
    ...(blocker ? { blocker } : {}),
    ignoredFiles: blocker ? [] : await listUnsavedIgnoredFiles(entry.worktree.id),
  };
}

export async function moveSessionIntoProject(params: {
  context: GatewayRequestContext;
  session: { agentId: string; sessionKey: string };
  carrySource:
    | CarrySource
    | ((scope: {
        assertCurrent: () => void;
        skillsSnapshot?: SkillSnapshot;
      }) => Promise<Disposable & { source: CarrySource }>);
  projectId: string;
  checkout?: string;
  discardIgnoredFiles?: boolean;
  requester: ProjectRequester;
  assertCurrent: () => void;
  signal?: AbortSignal;
}) {
  const { context, requester, signal } = params;
  const cfg = context.getRuntimeConfig();
  const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    agentId: params.session.agentId,
    key: params.session.sessionKey,
    projection: "full",
  });
  const entry = loaded.entry;
  if (!entry) {
    throw new ProjectMoveDeclinedError("This conversation could not be found; nothing was moved.");
  }
  const target = {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    storePath: loaded.storePath,
  };
  const workspaceDir = resolveAgentWorkspaceDir(cfg, target.agentId);
  const from = isSwitchableProjectSession(entry)
    ? { worktreeId: entry.worktree.id, projectId: entry.projectId }
    : undefined;
  const assertMovable = (current: InternalSessionEntry | undefined) => {
    const movable = from
      ? current && isSwitchableProjectSession(current) && current.worktree.id === from.worktreeId
      : current && isUnboundProjectSession(current, target.agentId, workspaceDir);
    if (!movable) {
      throw new ProjectMoveDeclinedError(
        "This conversation's workspace cannot move to a project. Start a new session in the project instead (sessions_spawn with visible=true and projectId); nothing was moved.",
      );
    }
  };
  assertMovable(entry);
  if (from?.projectId === params.projectId) {
    throw new ProjectMoveDeclinedError(
      "This conversation is already in that project; nothing was moved.",
    );
  }
  if (from && params.checkout) {
    throw new ProjectMoveDeclinedError(
      "checkout applies only to a conversation's first move into a project; nothing was moved.",
      "carry-checkout",
    );
  }
  if (from) {
    const blocker = await describeSwitchBlocker({ context, target, entry, requester });
    if (blocker) {
      throw new ProjectMoveDeclinedError(blocker);
    }
  }
  const sandboxBlocker = describeSessionProjectSandboxBlocker(cfg, target, entry);
  if (sandboxBlocker) {
    throw new ProjectMoveDeclinedError(sandboxBlocker);
  }
  const requiredProfile = cfg.cloudWorkers?.requiredProfile;
  const projectSelection = { projectId: params.projectId, worktree: true };
  let bindingStarted = false;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    params.assertCurrent();
    assertRequiredWorkerSessionCreateCurrent(
      context.getRuntimeConfig(),
      requiredProfile,
      projectSelection,
    );
    const blocker = findSessionWorkspaceBlocker({
      context,
      target,
      sessionId: entry.sessionId,
    });
    if (blocker) {
      const message = `This conversation still has background work, a child or a terminal: ${blocker.detail}.`;
      if (bindingStarted) {
        throw new Error(message);
      }
      throw new ProjectMoveDeclinedError(
        `${message} Finish that work, then move again; nothing was stopped or moved.`,
        blocker.kind,
      );
    }
  };
  assertCurrent();
  const { projectName, savedCheckoutExpired, ...result } = await runSessionMutation({
    target: captureSessionTarget({
      storeScope: target.storePath,
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      incarnation: entry.sessionId,
    }),
    policy: "allow-live",
    signal,
    assertCurrent,
    run: async () => {
      using resources = new DisposableStack();
      const selected = await captureSessionEntryCurrentCheckAsyncInternal({
        ...target,
        expected: { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
        fields: [],
        errorMessage: "The conversation changed while preparing its checkout; retry the move.",
      });
      resources.defer(selected.release);
      assertCurrent();
      assertMovable(selected.entry);
      const project = await resolveRequesterProject(cfg, params.projectId, requester, {
        fresh: true,
      });
      if (!project || project.source === "workspace") {
        throw new ProjectMoveDeclinedError(
          `Project ${params.projectId} is not available to you; nothing was moved.`,
          "project-unavailable",
        );
      }
      const projectRoot = await resolveSessionProjectRootForRecord(project, true);
      if (!projectRoot.ok) {
        throw new ProjectMoveDeclinedError(projectRoot.error.message, "project-unavailable");
      }
      const oldFiles = await prepareSessionFileWorkspace(
        cfg,
        target.agentId,
        target.sessionKey,
        entry,
      );
      const { watermark } = await readSessionTranscriptAnchorsAsync(
        { ...target, sessionId: entry.sessionId },
        { entryIds: [], includeWatermark: true },
        signal,
      );
      const fileRoot = oldFiles.root;
      if (!fileRoot || !watermark) {
        throw new ProjectMoveDeclinedError(
          "The conversation's earlier files are unavailable; retry the move.",
        );
      }
      assertCurrent();
      const source = params.carrySource;
      const carried = params.checkout
        ? await importCarriedWork({
            source:
              typeof source === "function"
                ? resources.use(
                    await source({ assertCurrent, skillsSnapshot: entry.skillsSnapshot }),
                  ).source
                : source,
            checkout: params.checkout,
            projectRoot: projectRoot.value,
            refName: `refs/openclaw/carry/${entry.sessionId}`,
            signal,
            assertCurrent,
          }).catch((error: unknown) => {
            if (error instanceof CarryWorkRefusedError) {
              throw new ProjectMoveDeclinedError(error.message, error.reason);
            }
            throw error;
          })
        : undefined;
      const returningPast = entry.pastCheckouts?.findLast((past) => past.projectId === project.id);
      const bind = async (returning: "restored" | "expired" | undefined) => {
        const prepared = await prepareSessionWorktree({
          cfg,
          target: {
            ...target,
            key: target.sessionKey,
            entry,
            projectId: project.id,
            sandboxRequired: entry.sandbox === "required",
          },
          workspace: projectRoot.value,
          acceptedSource: { kind: "project", id: project.id },
          checkoutCommit: carried?.commit,
          label: resolveExplicitSessionName(entry),
          runSetupScript: false,
          signal,
          commitGuard: assertCurrent,
          prepareCheckout: carried
            ? (worktreePath, guard) => applyUnsavedWork(carried.work, worktreePath, guard)
            : undefined,
        });
        if (!prepared.ok) {
          throw new ProjectMoveDeclinedError(prepared.error.message, prepared.capacityRefusal);
        }
        const worktree = prepared.value.worktree;
        if (!worktree) {
          await prepared.value.rollback?.();
          throw new ProjectMoveDeclinedError("The project checkout was not allocated.");
        }
        if (returningPast?.githubPullRequest && returningPast.worktreeId === worktree.id) {
          prepared.value.worktree = {
            ...worktree,
            githubPullRequest: returningPast.githubPullRequest,
          };
        }
        // The same guard can run through the binding and its source callbacks.
        // Once binding starts, a thrown error alone no longer proves that no move occurred.
        bindingStarted = true;
        await commitPreparedSessionWorkspace({
          prepared: prepared.value,
          projectId: project.id,
          ...(from
            ? recordProjectSwitch({
                entry,
                from,
                worktreeId: worktree.id,
                workspaceDir,
                through: watermark,
              })
            : {
                priorWorkspace: {
                  sessionId: entry.sessionId,
                  worktreeId: worktree.id,
                  workspaceDir,
                  fileRoot,
                  through: watermark,
                },
              }),
          target,
          signal,
          assertCurrent: composeSessionSourceAssertion([assertCurrent, selected.source]),
          assertEntry: (current) => {
            assertMovable(current);
            oldFiles.assertCurrent(context.getRuntimeConfig(), current);
          },
          missingSessionMessage: "The conversation disappeared during the project move.",
        });
        emitSessionsChanged(context, { ...target, reason: "project" });
        return {
          status: "moved" as const,
          projectId: project.id,
          projectName: project.displayName,
          branch: worktree.branch,
          ...(returning === "expired" ? { savedCheckoutExpired: true as const } : {}),
          ...(carried
            ? { carried: { commit: carried.commit, unsavedFiles: carried.unsavedFiles } }
            : {}),
        };
      };
      try {
        if (!from) {
          return await bind(undefined);
        }
        if (!params.discardIgnoredFiles) {
          const ignored = await listUnsavedIgnoredFiles(from.worktreeId);
          if (ignored.length > 0) {
            throw new ProjectSwitchIgnoredFilesError(ignored);
          }
        }
        return await withParkedSessionCheckout({
          sessionKey: target.sessionKey,
          currentId: from.worktreeId,
          returningId: returningPast?.worktreeId,
          assertCurrent,
          isStillBound: async () => {
            const current = await loadGatewaySessionEntryReadOnlyInWorker({
              cfg,
              agentId: target.agentId,
              key: target.sessionKey,
              projection: "full",
            });
            return current.entry?.worktree?.id === from.worktreeId;
          },
          bind,
        }).catch((error: unknown) => {
          if (error instanceof SessionCheckoutNotSavedError) {
            throw new ProjectMoveDeclinedError(error.message);
          }
          throw error;
        });
      } finally {
        if (carried) {
          await deleteCarryRef(projectRoot.value, carried.refName);
        }
      }
    },
  });
  try {
    const chat = { ...target, sessionId: entry.sessionId };
    const noted = await runWithoutOwnedSessionTranscriptWrites(() =>
      appendSessionTranscriptReport(chat, {
        kind: "custom",
        customTypes: ["openclaw.project-move"],
        selectReport: () => ({
          customType: "openclaw.project-move",
          content: `Moved to the ${projectName} project`,
          display: true,
          excludeFromContext: true,
          details: { projectName, ...(savedCheckoutExpired ? { savedCheckoutExpired } : {}) },
        }),
      }),
    );
    if (noted.ok) {
      await publishTranscriptUpdate(chat);
    } else {
      log.warn(`project move note was not added to the chat: ${noted.error.code}`);
    }
  } catch (error) {
    log.warn(`project move note was not added to the chat: ${String(error)}`);
  }
  return { ...result, ...(savedCheckoutExpired ? { savedCheckoutExpired } : {}) };
}
