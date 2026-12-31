import type {
  SessionsPatchParams,
  SessionsPatchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionEntryCommitContext } from "../../config/sessions/session-accessor.types.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { archiveSubagentDescendants } from "../../config/sessions/session-subagent-archive.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { disableCronJobsBoundToSessions } from "../../cron/job-session-bindings.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { triggerSessionPatchHook } from "../session-patch-hooks.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { registerCommittedSessionCategory } from "./session-create-category.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import { persistSessionPatchModelSelection } from "./sessions-patch-model-selection.js";
import type { GroupAdmissionResult } from "./sessions-patch-types.js";
import { sessionLog } from "./sessions-shared.js";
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
      archivedSessions.set(target.canonicalKey, item);
      if (entry.archivedAt !== undefined && target.initialEntry?.archivedAt === undefined) {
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
  if (archivedSessions.size && !params.callerCanManageCron) {
    automationPause = { status: "skipped", reason: "requires-admin" };
  } else if (archivedSessions.size) {
    const timing = params.diagnostics?.scope("cronEffects");
    const releases: Array<() => void> = [];
    try {
      const guards = new Map<string, () => void>();
      const prepareGuard = async (sessionKey: string) => {
        const cached = guards.get(sessionKey);
        if (cached) {
          return cached;
        }
        const { target, entry, assertCurrent } = archivedSessions.get(sessionKey)!;
        const address = { sessionKey, agentId: target.targetAgentId };
        const admitted = params.readSessionSharing;
        const fallback = admitted
          ? undefined
          : await prepareSessionMutationFacts({ cfg: params.cfg, ...address, allowMissing: true });
        if (fallback) {
          releases.push(fallback.release);
        }
        const { sessionId, lifecycleRevision, archivedAt } = entry;
        const guard = () => {
          assertCurrent();
          const current = admitted
            ? admitted(address).target
            : fallback?.readCurrent(params.context.getRuntimeConfig()).target;
          if (
            !current ||
            current.canonicalKey !== sessionKey ||
            current.agentId !== target.targetAgentId ||
            current.storePath !== target.storePath ||
            !isSameSessionOccurrence({ sessionId, lifecycleRevision }, current.entry) ||
            archivedAt === undefined ||
            current.entry.archivedAt !== archivedAt
          ) {
            throw new Error("Session changed during automation pause");
          }
        };
        guards.set(sessionKey, guard);
        return guard;
      };
      const { paused, retired, skipped, failures } = await disableCronJobsBoundToSessions({
        cron: params.context.cron,
        cfg: params.cfg,
        sessions: new Map(
          [...archivedSessions].map(([key, { target, entry }]) => [
            key,
            {
              agentId: target.targetAgentId,
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision,
            },
          ]),
        ),
        prepareGuard,
      });
      const counts = { paused, ...(retired ? { retired } : {}) };
      if (failures) {
        automationPause = { status: "failed", reason: "update", ...counts, skipped, failures };
        sessionLog.warn(
          `sessions.patch: failed to pause ${failures.enabled + failures.disabled + failures.unknown} automation(s)`,
        );
      } else if (skipped) {
        automationPause = { status: "skipped", reason: "changed", ...counts, skipped };
      } else {
        automationPause = { status: "completed", ...counts };
      }
    } catch {
      automationPause = { status: "failed", reason: "list" };
      sessionLog.warn("sessions.patch: failed to list automations for archived sessions");
    } finally {
      for (const release of releases) {
        release();
      }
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
