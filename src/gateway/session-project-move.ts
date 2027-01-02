import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveSessionPermissionCoreToolPolicy } from "../agents/session-permission-exec-mode.js";
import type { WorktreeCapacityRefusal } from "../agents/worktrees/errors.js";
import { publishTranscriptUpdate } from "../config/sessions/session-accessor.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.sqlite-transcript-reports.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
import { isUnboundProjectSession } from "../config/sessions/session-project-eligibility.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { MediaFact } from "../media/media-facts.js";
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
import { describeSessionProjectSandboxBlocker } from "./session-project-move-policy.js";
import { resolveSessionProjectRootForRecord } from "./session-project-source.js";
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

function attachmentDisplayName(fact: MediaFact): string {
  const candidate = (fact.fileName ?? fact.path ?? "").split(/[\\/]/u).pop()?.trim();
  return candidate ? candidate.slice(0, 120) : "attachment";
}

// Only an already-staged copy on a plain filesystem path can be reused directly by the
// continuation; inbound URIs and relative references still go through the stager.
function resolveStagedAttachmentPath(value?: string): string | undefined {
  const raw = value?.trim();
  if (!raw || raw.startsWith("media://")) {
    return undefined;
  }
  let resolved = raw;
  if (/^file:/iu.test(resolved)) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(resolved) ? path.resolve(resolved) : undefined;
}

async function isReadableRegularFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function isPathInside(root: string | undefined, candidate: string): boolean {
  if (!root) {
    return false;
  }
  const relative = path.relative(path.resolve(root), candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function moveSessionIntoProject(params: {
  context: GatewayRequestContext;
  session: { agentId: string; sessionKey: string };
  inputs?: readonly MediaFact[];
  channel?: string;
  accountId?: string;
  /** The admitted operator ceiling from the current turn; restricts staging inside the workspace. */
  operatorAuthority?: Pick<AdmittedRunOperatorAuthority, "participationCeiling">;
  /** The permission mode retained by the continuation for this turn; defaults to the stored row. */
  retainedPermissionMode?: InternalSessionEntry["permissionMode"];
  carrySource:
    | CarrySource
    | ((scope: {
        assertCurrent: () => void;
        skillsSnapshot?: SkillSnapshot;
      }) => Promise<Disposable & { source: CarrySource }>);
  projectId: string;
  checkout?: string;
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
  const assertUnbound = (current: InternalSessionEntry | undefined) => {
    if (!current || !isUnboundProjectSession(current, target.agentId, workspaceDir)) {
      throw new ProjectMoveDeclinedError(
        "This conversation already has a project or workspace, and a conversation moves into a project only once. Start a new session in the project instead (sessions_spawn with visible=true and projectId); nothing was moved.",
      );
    }
  };
  assertUnbound(entry);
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
  const { projectName, ...moved } = await runSessionMutation({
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
      assertUnbound(selected.entry);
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
      try {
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
        const { worktree, sessionRoot, spawnedCwd } = prepared.value;
        if (!worktree) {
          await prepared.value.rollback?.();
          throw new ProjectMoveDeclinedError("The project checkout was not allocated.");
        }
        // The same guard can run through the binding and its source callbacks.
        // Once binding starts, a thrown error alone no longer proves that no move occurred.
        bindingStarted = true;
        await commitPreparedSessionWorkspace({
          prepared: prepared.value,
          projectId: project.id,
          priorWorkspace: {
            sessionId: entry.sessionId,
            worktreeId: worktree.id,
            workspaceDir,
            fileRoot,
            through: watermark,
          },
          target,
          signal,
          assertCurrent: composeSessionSourceAssertion([assertCurrent, selected.source]),
          assertEntry: (current) => {
            assertUnbound(current);
            oldFiles.assertCurrent(context.getRuntimeConfig(), current);
          },
          missingSessionMessage: "The conversation disappeared during the project move.",
        });
        emitSessionsChanged(context, { ...target, reason: "project" });
        const attachmentErrorText =
          "The conversation moved to the project, but one or more attachments from the current request could not be transferred into the new workspace (any listed under attachments were). Attach any missing files again if they are still needed.";
        const transferInputs =
          params.inputs?.filter((fact) => fact.url?.startsWith("media://inbound/")) ?? [];
        const failedNames: string[] = [];
        for (const fact of params.inputs ?? []) {
          if (!fact.url?.startsWith("media://inbound/")) {
            failedNames.push(attachmentDisplayName(fact));
          }
        }
        let attachments: { fileName?: string; path: string; previousPath?: string }[] | undefined;
        const nextWorkspaceDir = spawnedCwd ?? sessionRoot;
        if (transferInputs.length > 0) {
          const next: { fileName?: string; path: string; previousPath?: string }[] = [];
          let failed = false;
          if (nextWorkspaceDir) {
            try {
              const [{ stageSandboxMedia }, { prepareSandboxWorkspaceForSession }] =
                await Promise.all([
                  import("../auto-reply/reply/stage-sandbox-media.js"),
                  import("../agents/sandbox/context.js"),
                ]);
              using preparedWorkspace = await prepareSandboxWorkspaceForSession({
                config: cfg,
                agentId: target.agentId,
                sessionKey: target.sessionKey,
                workspaceDir: nextWorkspaceDir,
                abortSignal: signal,
              });
              // The continuation keeps the admitted turn's narrower mode; a stored row that
              // widened during the turn must not let staging escape its workspace.
              const continuationMode = params.retainedPermissionMode ?? entry.permissionMode;
              const requireWorkspaceOnly =
                params.operatorAuthority?.participationCeiling !== undefined ||
                (continuationMode !== undefined &&
                  resolveSessionPermissionCoreToolPolicy({ mode: continuationMode }).workspaceOnly);
              const oldWorkspaceRoots = [workspaceDir, fileRoot];
              for (const fact of transferInputs) {
                if (signal?.aborted) {
                  failedNames.push(attachmentDisplayName(fact));
                  failed = true;
                  break;
                }
                try {
                  // A host upload already staged outside any workspace stays readable from
                  // the continuation; keep it instead of reopening an inbound source that
                  // may have expired. Workspace-scoped copies still need restaging.
                  const stagedSource = resolveStagedAttachmentPath(fact.path);
                  if (
                    stagedSource &&
                    !requireWorkspaceOnly &&
                    !oldWorkspaceRoots.some((root) => isPathInside(root, stagedSource)) &&
                    (await isReadableRegularFile(stagedSource))
                  ) {
                    next.push({
                      fileName: fact.fileName,
                      path: stagedSource,
                      previousPath: stagedSource,
                    });
                    continue;
                  }
                  const ctx = {
                    media: [{ ...fact, path: fact.url }],
                    Provider: params.channel,
                    Surface: params.channel,
                    AccountId: params.accountId,
                  };
                  const { staged } = await stageSandboxMedia({
                    ctx,
                    sessionCtx: ctx,
                    cfg,
                    agentId: target.agentId,
                    sessionKey: target.sessionKey,
                    workspaceDir: nextWorkspaceDir,
                    requireWorkspaceOnly,
                    ...(preparedWorkspace ? { preparedWorkspace } : {}),
                    abortSignal: signal,
                    assertCurrent,
                  });
                  const stagedPath = staged.get(0);
                  if (stagedPath) {
                    next.push({
                      fileName: fact.fileName,
                      path: stagedPath,
                      previousPath: fact.path,
                    });
                  } else {
                    failedNames.push(attachmentDisplayName(fact));
                    failed = true;
                  }
                } catch {
                  failedNames.push(attachmentDisplayName(fact));
                  failed = true;
                }
              }
            } catch {
              failedNames.push(...transferInputs.map(attachmentDisplayName));
              failed = true;
            }
          } else {
            failedNames.push(...transferInputs.map(attachmentDisplayName));
            failed = true;
          }
          if (next.length > 0) {
            attachments = next;
          }
          if (failed) {
            log.warn("project move attachment staging failed");
          }
        }
        const attachmentError = failedNames.length > 0 ? attachmentErrorText : undefined;
        return {
          status: "moved" as const,
          projectId: project.id,
          projectName: project.displayName,
          branch: worktree.branch,
          ...(attachments ? { attachments } : {}),
          ...(attachmentError ? { attachmentError, failedAttachments: failedNames } : {}),
          ...(carried
            ? { carried: { commit: carried.commit, unsavedFiles: carried.unsavedFiles } }
            : {}),
        };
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
          details: { projectName },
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
  return moved;
}
