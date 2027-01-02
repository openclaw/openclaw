import type {
  SessionsPatchParams,
  SessionsPatchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionEntryCommitContext } from "../../config/sessions/session-accessor.types.js";
import { archiveSubagentDescendants } from "../../config/sessions/session-subagent-archive.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  reorderSessionControllerInputs,
  resumeSessionControllerMailboxes,
} from "../../sessions/session-controller.mailbox.js";
import { triggerSessionPatchHook } from "../session-patch-hooks.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { registerCommittedSessionCategory } from "./session-create-category.js";
import { reconcileSessionAutomations } from "./sessions-automation-lifecycle.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import { persistSessionPatchModelSelection } from "./sessions-patch-model-selection.js";
import type { GroupAdmissionResult } from "./sessions-patch-types.js";
import { sessionLog } from "./sessions-shared.js";
import { archiveSideChats, restoreSideChats } from "./sessions-side-chats.js";
import type { GatewayRequestContext, SessionMutationAuthorization } from "./types.js";

export async function publishSessionPatchEffects(params: {
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  callerScopes: readonly string[];
  callerCanManageCron: boolean;
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  requesterProfileId?: string;
  diagnostics?: SessionPatchDiagnostics;
  targets: Array<{
    accessChanged: boolean;
    entry: SessionEntry;
    assertCurrent: () => void;
    target: {
      canonicalKey: string;
      rowAlreadyPublished?: true;
      fullPatch: SessionsPatchParams;
      initialEntry?: SessionEntry;
      requestedAgentId?: string;
      targetAgentId: string;
      storePath: string;
      accessProgramChange?: { previous: SessionEntry["cyberAccessProgram"] };
    };
  }>;
}) {
  const archivedSessions = new Map<string, (typeof params.targets)[number]>();
  for (const item of params.targets) {
    const { target, entry, accessChanged, assertCurrent } = item;
    triggerSessionPatchHook({
      cfg: params.cfg,
      sessionEntry: entry,
      sessionKey: target.canonicalKey,
      patch: target.fullPatch,
    });
    const controllerTarget = captureSessionTarget({
      storeScope: target.storePath,
      sessionKey: target.canonicalKey,
      agentId: target.targetAgentId,
    });
    if (target.fullPatch.queueOrder) {
      reorderSessionControllerInputs(controllerTarget, target.fullPatch.queueOrder);
    }
    if (target.fullPatch.queuePausedAt === null) {
      resumeSessionControllerMailboxes(controllerTarget);
    }
    persistSessionPatchModelSelection({
      cfg: params.cfg,
      callerScopes: params.callerScopes,
      entry,
      patch: target.fullPatch,
      sessionKey: target.canonicalKey,
      targetAgentId: target.targetAgentId,
    });
    emitSessionsChanged(
      params.context,
      {
        sessionKey: target.canonicalKey,
        ...(target.requestedAgentId ? { agentId: target.requestedAgentId } : {}),
        reason: "patch",
        ...(target.fullPatch.model !== undefined ||
        target.fullPatch.agentRuntime !== undefined ||
        target.fullPatch.sidebarParentKey !== undefined ||
        target.fullPatch.sidebarRoot !== undefined ||
        target.fullPatch.archived === false ||
        (entry.$sidebarParentKey && target.fullPatch.archived !== undefined)
          ? { catalogChanged: true }
          : {}),
      },
      {
        accessChanged,
        ...(target.fullPatch.archived === true || (target.rowAlreadyPublished && !accessChanged)
          ? { rowAlreadyPublished: true }
          : {}),
      },
    );
    if (target.accessProgramChange) {
      const { publishSessionPatchAccessProgramNotice } =
        await import("./sessions-access-program-notice.js");
      await publishSessionPatchAccessProgramNotice({
        config: params.cfg,
        context: params.context,
        agentId: target.targetAgentId,
        sessionKey: target.canonicalKey,
        storePath: target.storePath,
        entry,
        previous: target.accessProgramChange.previous,
        requesterProfileId: params.requesterProfileId,
        assertCurrent,
      });
    }
    if (typeof target.fullPatch.archived === "boolean") {
      params.context.sessionActivitySummaries?.handleLifecycle({
        sessionKey: target.canonicalKey,
        agentId: target.targetAgentId,
        reason: target.fullPatch.archived ? "archive" : "unarchive",
      });
    }
    const mainChat = {
      agentId: target.targetAgentId,
      sessionKey: target.canonicalKey,
      storePath: target.storePath,
    };
    const previouslyArchivedAt = target.initialEntry?.archivedAt;
    if (target.fullPatch.archived === false && previouslyArchivedAt !== undefined) {
      void restoreSideChats(params.context, mainChat);
    }
    if (target.fullPatch.archived === true) {
      archivedSessions.set(target.canonicalKey, item);
      if (entry.archivedAt !== undefined && previouslyArchivedAt === undefined) {
        void archiveSideChats(params.context, mainChat, params.callerCanManageCron);
        try {
          await archiveSubagentDescendants({
            cfg: params.cfg,
            root: {
              agentId: target.targetAgentId,
              sessionKey: target.canonicalKey,
            },
          });
        } catch (error) {
          sessionLog.warn(
            "sessions.patch: subagent archive failed for " +
              target.canonicalKey +
              ": " +
              formatErrorMessage(error),
          );
        }
      }
    }
  }

  let automationPause: SessionsPatchResult["automationPause"];
  if (archivedSessions.size) {
    const timing = params.diagnostics?.scope("cronEffects");
    try {
      automationPause = await reconcileSessionAutomations({
        action: "archive",
        cfg: params.cfg,
        context: params.context,
        callerCanManageCron: params.callerCanManageCron,
        readSessionSharing: params.readSessionSharing,
        sessions: new Map(
          [...archivedSessions].map(([key, { target, entry, assertCurrent }]) => [
            key,
            {
              agentId: target.targetAgentId,
              storePath: target.storePath,
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision,
              archivedAt: entry.archivedAt,
              assertCurrent,
            },
          ]),
        ),
      });
    } finally {
      timing?.finish();
    }
  }
  const archivedSessionsCommitted = params.targets.some(
    ({ target, entry }) =>
      target.fullPatch.archived === true &&
      entry.worktree &&
      target.initialEntry?.archivedAt === undefined,
  );
  return { archivedSessionsCommitted, automationPause };
}

export function createSessionPatchCategoryRegistration(params: {
  patch: { category?: SessionsPatchParams["category"] };
  context: GatewayRequestContext;
}) {
  const category = params.patch.category;
  return async (result: GroupAdmissionResult, source: SessionEntryCommitContext): Promise<void> => {
    if (
      typeof category === "string" &&
      result.kind === "complete" &&
      result.outcomes.some(
        (outcome) => outcome.ok && outcome.applied && outcome.entry.category === category.trim(),
      )
    ) {
      await registerCommittedSessionCategory(category, params.context, source);
    }
  };
}
