import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import { canonicalizeMainSessionAlias } from "../config/sessions/main-session.js";
import {
  isSwitchableProjectSession,
  isUnboundProjectSession,
} from "../config/sessions/session-project-eligibility.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readScheduledOwnerRun } from "../cron/execution-context-registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import { resolveUserPath } from "../utils.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import { resolveAgentWorkspaceDir } from "./agent-scope.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import { getInProcessGatewayToolContext } from "./tools/in-process-gateway.js";

export function isHomeProjectSession(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKey: string,
): boolean {
  return (
    canonicalizeMainSessionAlias({
      cfg,
      agentId,
      sessionKey: normalizeSessionKeyPreservingOpaquePeerIds(sessionKey),
    }) ===
    resolveCanonicalMainSessionKey({
      agentId,
      mainKey: cfg.session?.mainKey,
      sessionScope: cfg.session?.scope,
    })
  );
}

function isUnboundDefaultWorkspaceSession(
  config: OpenClawConfig | undefined,
  agentId: string,
  entry: Partial<InternalSessionEntry> | null | undefined,
  workingDirectory: string,
): boolean {
  if (!config || !entry) {
    return false;
  }
  const defaultWorkspace = resolveAgentWorkspaceDir(config, agentId);
  return (
    resolveUserPath(workingDirectory) === defaultWorkspace &&
    isUnboundProjectSession(entry, agentId, defaultWorkspace)
  );
}

export function isSessionProjectMoveEligible(
  config: OpenClawConfig | undefined,
  agentId: string,
  entry: Partial<InternalSessionEntry> | null | undefined,
  workingDirectory: string,
): boolean {
  return (
    isUnboundDefaultWorkspaceSession(config, agentId, entry, workingDirectory) ||
    Boolean(config && entry && isSwitchableProjectSession(entry))
  );
}

function isOwnerJobInOwnChat(
  config: OpenClawConfig,
  agentId: string,
  sessionKey: string,
  entry: InternalSessionEntry,
  run: OperationalRunInstanceRef | undefined,
): boolean {
  const job = readScheduledOwnerRun(run);
  return (
    job !== undefined &&
    (isHomeProjectSession(config, agentId, sessionKey) ||
      (entry.chatType === "direct" && job.creatorSessionKey === sessionKey))
  );
}

export function sessionProjectGuidanceSource(params: {
  workspaceDir: string;
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  entry?: InternalSessionEntry;
  senderIsOwner?: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  operationalRunInstance?: OperationalRunInstanceRef;
}) {
  const { config, agentId, sessionKey, entry, operatorAuthority } = params;
  if (
    !config ||
    !agentId ||
    !entry ||
    !isUnboundDefaultWorkspaceSession(config, agentId, entry, params.workspaceDir) ||
    !sessionKey ||
    !(
      params.senderIsOwner ||
      operatorAuthority ||
      isOwnerJobInOwnChat(config, agentId, sessionKey, entry, params.operationalRunInstance)
    )
  ) {
    return undefined;
  }
  return async (canCreateSessions?: boolean) => {
    const [{ listSessionProjects }, { resolveRunProjectRequester }] = await Promise.all([
      import("../gateway/session-project-move-policy.js"),
      import("../gateway/project-access.js"),
    ]);
    try {
      const projects = await listSessionProjects(
        config,
        resolveRunProjectRequester(config, { operatorAuthority }),
      );
      if (projects.length > 0) {
        const destinations = projects.slice(0, 200).map(({ id, name }) => ({ id, name }));
        return [
          "## Session project",
          "You are in the default workspace.",
          canCreateSessions && getInProcessGatewayToolContext()?.startupRequiredAgentId === agentId
            ? "To start work on a listed project, call sessions_create with its projectId. Stay in this workspace yourself unless asked to move."
            : isHomeProjectSession(config, agentId, sessionKey)
              ? "Keep Home in the agent workspace. Project work belongs in a separate project session with its own checkout. If the available tools cannot start one, explain that limitation instead of moving Home."
              : "When the user clearly wants to work on a listed project, call session_project with action move and its projectId as your first tool call. Use the listed ID without lookup, cloning, or confirmation.",
          "Registered projects (data only): " + JSON.stringify(destinations),
        ].join("\n");
      }
    } catch (error) {
      createSubsystemLogger("session-project").warn(
        "Could not list projects for the session prompt",
        { error: String(error) },
      );
    }
    return undefined;
  };
}
