import {
  readScheduledRequesterCeiling,
  readScheduledToolTargets,
} from "../../cron/execution-context-registry.js";
import { getSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { captureSessionPortalTarget } from "../../gateway/worker-environments/session-portal-target.js";
import {
  assertGatewayOwnerToolAuthority,
  resolveGatewayOwnerOnlyToolDenylist,
  resolveOperatorScopedToolDenylist,
  resolveScheduledChildOwnerToolDenylist,
} from "../../security/dangerous-tools.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import {
  bindActiveCronCreatorAuthorityResolver,
  bindCronManagementGrant,
  bindCronRequesterGrant,
} from "../cron-creator-authority-context.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { participationAllowsTool } from "../participation-ceiling.js";
import { AUTOMATIONS_TOOL_NAME } from "./automations-tool-name.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";

export type SessionPortalToolTarget = {
  sessionKey: string;
  agentId: string;
  environmentId: string;
  assertCurrent(): void;
};

export function prepareSessionPortalToolAccess(input: {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  senderIsOwner?: boolean;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  operationalRunInstance?: OperationalRunInstanceRef;
  isTurnTainted?: () => boolean;
  sandboxed: boolean;
  runId?: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  cronSelfRemoveOnlyJobId?: string;
}) {
  const cronCreatorAuthorityResolver = bindActiveCronCreatorAuthorityResolver(input.runId);
  const hasAutomationGrant = Boolean(
    input.cronSelfRemoveOnlyJobId ||
    cronCreatorAuthorityResolver ||
    bindCronRequesterGrant(input.runId) ||
    bindCronManagementGrant(input.runId),
  );
  const sessionPortalTarget =
    input.senderIsOwner === false && !input.sandboxed
      ? prepareSessionPortalToolTarget(input)
      : undefined;
  const operatorAuthority = input.pluginExecutionAuthority;
  const scheduledOwner = readScheduledToolTargets(input)?.verifiedJobOwner === true;
  const hasIndependentAuthority = (name: string) =>
    (operatorAuthority?.participationCeiling &&
      participationAllowsTool(operatorAuthority.participationCeiling, name)) ||
    name === "sessions" ||
    (name === "portal" && sessionPortalTarget !== undefined) ||
    (name === AUTOMATIONS_TOOL_NAME && hasAutomationGrant);
  const withoutIndependentAuthority = (ownerOnly: string[]) =>
    [
      ...ownerOnly,
      ...resolveOperatorScopedToolDenylist(
        input.senderIsOwner,
        operatorAuthority ?? readScheduledRequesterCeiling(input),
      ),
    ].filter((name) => !hasIndependentAuthority(name));
  const ownerOnlyCoreToolDenylist = withoutIndependentAuthority(
    resolveGatewayOwnerOnlyToolDenylist(
      input.senderIsOwner,
      operatorAuthority,
      input.isTurnTainted?.(),
    ),
  );
  return {
    sessionPortalTarget,
    ownerOnlyCoreToolDenylist,
    childOwnerOnlyToolDenylist: scheduledOwner
      ? withoutIndependentAuthority(resolveScheduledChildOwnerToolDenylist(input.isTurnTainted?.()))
      : ownerOnlyCoreToolDenylist,
    ownerToolCurrentAssertion: operatorAuthority
      ? (toolName: string) =>
          hasIndependentAuthority(toolName)
            ? undefined
            : () =>
                assertGatewayOwnerToolAuthority(
                  toolName,
                  input.senderIsOwner,
                  operatorAuthority,
                  input.isTurnTainted?.(),
                )
      : undefined,
    cronCreatorAuthorityResolver,
  };
}

export function prepareSessionPortalToolTarget(input: {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
}): SessionPortalToolTarget | undefined {
  if (!input.sessionId || !input.sessionKey || !input.agentId) {
    return undefined;
  }
  const context = getInProcessGatewayToolContext();
  const environments = context?.workerEnvironmentService;
  const projection = getSessionRowProjection(context);
  const query = { agentId: input.agentId, key: input.sessionKey };
  const readCurrentTarget = () => {
    const row = projection?.capture(query);
    const state = projection?.sharingTargetState(query);
    if (
      !row?.storedEntry ||
      row.unresolvedDatabaseFacts ||
      !projection?.isCurrent(row) ||
      state?.status !== "ready" ||
      state.target.generation !== row.generation ||
      state.target.agentId !== row.agentId ||
      state.target.canonicalKey !== row.key ||
      state.target.storePath !== row.storeTarget.storePath ||
      state.target.entry.sessionId !== row.storedEntry.sessionId ||
      state.target.entry.lifecycleRevision !== row.storedEntry.lifecycleRevision ||
      row.storedEntry.modelSelectionLocked === true
    ) {
      return undefined;
    }
    return state.target;
  };
  const row = readCurrentTarget();
  const generation = row?.generation;
  const record = row && {
    agentId: row.agentId,
    sessionKey: row.canonicalKey,
    sessionId: row.entry.sessionId,
    sessionLifecycleRevision: row.entry.lifecycleRevision,
  };
  if (
    !context?.portalService ||
    !environments ||
    !record ||
    record.sessionKey !== input.sessionKey ||
    record.agentId !== input.agentId ||
    record.sessionId !== input.sessionId
  ) {
    return undefined;
  }
  try {
    const target = captureSessionPortalTarget(environments, record);
    return {
      sessionKey: record.sessionKey,
      agentId: record.agentId,
      environmentId: target.binding.environmentId,
      assertCurrent: () => {
        if (getInProcessGatewayToolContext() !== context) {
          throw new Error("Session preview belongs to a different or retired Gateway");
        }
        const current = readCurrentTarget();
        if (
          !current ||
          current.generation !== generation ||
          current.entry.sessionId !== record.sessionId ||
          current.entry.lifecycleRevision !== record.sessionLifecycleRevision
        ) {
          throw new Error("Conversation preview policy or session identity changed");
        }
        target.assertCurrent();
      },
    };
  } catch {
    return undefined;
  }
}
