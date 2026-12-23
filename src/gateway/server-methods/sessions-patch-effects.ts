import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionEntryCommitContext } from "../../config/sessions/session-accessor.types.js";
import { archiveSubagentDescendants } from "../../config/sessions/session-subagent-archive.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { disableCronJobsBoundToSessions } from "../../cron/job-session-bindings.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { triggerSessionPatchHook } from "../session-patch-hooks.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { registerCommittedSessionCategory } from "./session-create-category.js";
import type { SessionPatchArchivePreparation } from "./sessions-patch-archive.types.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import { persistSessionPatchModelSelection } from "./sessions-patch-model-selection.js";
import type { GroupAdmissionResult } from "./sessions-patch-types.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";

export async function publishSessionPatchEffects(params: {
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  callerScopes: readonly string[];
  callerCanManageCron: boolean;
  requesterProfileId?: string;
  diagnostics?: SessionPatchDiagnostics;
  targets: Array<{
    accessChanged: boolean;
    entry: SessionEntry;
    assertCurrent: () => void;
    target: {
      canonicalKey: string;
      fullPatch: SessionsPatchParams;
      archivePreparation?: SessionPatchArchivePreparation;
      initialEntry?: SessionEntry;
      requestedAgentId?: string;
      targetAgentId: string;
      storePath: string;
      accessProgramChange?: { previous: SessionEntry["cyberAccessProgram"] };
    };
  }>;
}): Promise<boolean> {
  const archivedSessionKeys = new Set<string>();
  for (const { target, entry, accessChanged, assertCurrent } of params.targets) {
    triggerSessionPatchHook({
      cfg: params.cfg,
      sessionEntry: entry,
      sessionKey: target.canonicalKey,
      patch: target.fullPatch,
    });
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
        (entry.$sidebarParentKey && target.fullPatch.archived !== undefined)
          ? { catalogChanged: true }
          : {}),
      },
      {
        accessChanged,
        ...(target.fullPatch.archived === true ? { rowAlreadyPublished: true } : {}),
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
    if (target.fullPatch.archived === true) {
      archivedSessionKeys.add(target.canonicalKey);
      if (target.fullPatch.requireIdle) {
        try {
          await target.archivePreparation?.retireIdleMcp?.(assertCurrent);
        } catch (error) {
          sessionLog.warn(
            `sessions.patch: archived ${target.canonicalKey} but MCP cleanup failed: ${formatErrorMessage(error)}`,
          );
        }
      }
      if (entry.archivedAt !== undefined && target.initialEntry?.archivedAt === undefined) {
        try {
          await archiveSubagentDescendants({
            preserveChild: target.fullPatch.requireIdle
              ? (agentId, agentSessionKey, agentSessionId) =>
                  params.context.terminalSessions?.hasAgentSessionWork({
                    kind: "agent",
                    agentId,
                    agentSessionKey,
                    agentSessionId,
                  }) === true
              : undefined,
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

  if (params.callerCanManageCron && archivedSessionKeys.size > 0) {
    const timing = params.diagnostics?.scope("cronEffects");
    try {
      const disabledBySession = await disableCronJobsBoundToSessions({
        cron: params.context.cron,
        cfg: params.cfg,
        sessionKeys: [...archivedSessionKeys],
      });
      for (const [sessionKey, disabledJobIds] of disabledBySession) {
        if (disabledJobIds.length > 0) {
          sessionLog.info(
            `sessions.patch: disabled cron jobs bound to archived session ${sessionKey}: ${disabledJobIds.join(", ")}`,
          );
        }
      }
    } catch (error) {
      sessionLog.warn(
        `sessions.patch: failed to disable cron jobs for archived sessions: ${formatErrorMessage(error)}`,
      );
    } finally {
      timing?.finish();
    }
  }
  return params.targets.some(
    ({ target, entry }) =>
      target.fullPatch.archived === true &&
      entry.worktree &&
      target.initialEntry?.archivedAt === undefined,
  );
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
