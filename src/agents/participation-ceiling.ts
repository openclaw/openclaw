import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  intersectSessionParticipationSources,
  type SessionParticipationSource,
} from "../config/sessions/session-participation-source.js";
import { intersectExecPolicyCeilings, type ExecPolicyCeiling } from "../infra/exec-policy.js";
import { DEFAULT_PARTICIPATION_TOOLS } from "../shared/participation-tools.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { intersectSessionPermissionModes } from "./session-permission-mode.js";
import { filterToolOperations } from "./tool-operation-policy.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
} from "./tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

export type ParticipationCeiling = {
  readonly kind: "send";
  readonly profileId: string;
  readonly sessionKey: string;
  readonly tools?: readonly string[];
  readonly personalAutomationEdits?: true;
  readonly toolConstraints?: readonly (readonly string[])[];
  readonly permission?: SessionPermissionMode;
  readonly execPolicy?: ExecPolicyCeiling;
  readonly source?: SessionParticipationSource;
};

export type BoundParticipationCeiling = ParticipationCeiling & {
  readonly tools: readonly string[];
  readonly permission: SessionPermissionMode;
  readonly source: NonNullable<ParticipationCeiling["source"]>;
};

export function participationPermission(ceiling: ParticipationCeiling): SessionPermissionMode {
  return ceiling.permission ?? "guarded";
}
export { DEFAULT_PARTICIPATION_TOOLS };

export function resolveParticipationTools(policy?: {
  invitedTools?: readonly string[];
  invitedAlsoAllow?: readonly string[];
}): string[] {
  if (!policy?.invitedTools && !policy?.invitedAlsoAllow?.length) {
    return DEFAULT_PARTICIPATION_TOOLS.slice();
  }
  return [
    ...new Set(
      policy?.invitedTools ?? [...DEFAULT_PARTICIPATION_TOOLS, ...(policy?.invitedAlsoAllow ?? [])],
    ),
  ];
}

export function participationToolConstraints(ceiling: ParticipationCeiling): string[][] {
  const tools = ceiling.tools ?? DEFAULT_PARTICIPATION_TOOLS;
  return [
    ceiling.personalAutomationEdits ? [...tools, AUTOMATIONS_TOOL_NAME] : tools,
    ...(ceiling.toolConstraints ?? []),
  ].map((allow) => allow.slice());
}

export function participationToolPolicy(ceiling: ParticipationCeiling) {
  const constraints = participationToolConstraints(ceiling);
  return {
    allow: attachToolAllowlistIntersection([...constraints[0]!], constraints),
    deny: ["openclaw"],
  };
}

export function filterParticipationTools<T extends { name: string }>(
  tools: T[],
  ceiling: ParticipationCeiling | undefined,
  toolMeta: (tool: T) => { pluginId: string; ownerUnverified?: boolean } | undefined = () =>
    undefined,
): T[] {
  if (!ceiling) {
    return tools;
  }
  return filterToolOperations(tools, participationToolMatcher(tools, ceiling, toolMeta));
}

export function participationToolMatcher<T extends { name: string }>(
  tools: T[],
  ceiling: ParticipationCeiling,
  toolMeta: (tool: T) => { pluginId: string; ownerUnverified?: boolean } | undefined,
) {
  const policy = expandPolicyWithPluginGroups(
    participationToolPolicy(ceiling),
    buildPluginToolGroups({ tools, toolMeta }),
  );
  return createToolPolicyMatcher(policy);
}

export function participationAllowsTool(ceiling: ParticipationCeiling, name: string): boolean {
  return filterParticipationTools([{ name }], ceiling).length === 1;
}

export function intersectParticipationCeilings(
  retained: BoundParticipationCeiling | undefined,
  current: BoundParticipationCeiling | undefined,
): BoundParticipationCeiling | undefined;
export function intersectParticipationCeilings(
  retained: BoundParticipationCeiling,
  current: ParticipationCeiling | undefined,
): BoundParticipationCeiling;
export function intersectParticipationCeilings(
  retained: ParticipationCeiling | undefined,
  current: BoundParticipationCeiling,
): BoundParticipationCeiling;
export function intersectParticipationCeilings(
  retained: ParticipationCeiling | undefined,
  current: ParticipationCeiling | undefined,
): ParticipationCeiling | undefined;
export function intersectParticipationCeilings(
  retained: ParticipationCeiling | undefined,
  current: ParticipationCeiling | undefined,
): ParticipationCeiling | undefined {
  if (!retained || !current) {
    return retained ?? current;
  }
  if (retained.profileId !== current.profileId || retained.sessionKey !== current.sessionKey) {
    throw new Error("Participation continuations must retain one original invitation.");
  }
  const tools = [...(retained.tools ?? DEFAULT_PARTICIPATION_TOOLS)];
  const original = JSON.stringify(tools);
  const toolConstraints = [
    ...new Map(
      [...(retained.toolConstraints ?? []), ...participationToolConstraints(current)]
        .map((allow) => [JSON.stringify(allow), allow] as const)
        .filter(([key]) => key !== original),
    ).values(),
  ];
  return {
    ...retained,
    ...((retained.personalAutomationEdits || current.personalAutomationEdits) && {
      personalAutomationEdits:
        participationAllowsTool(retained, AUTOMATIONS_TOOL_NAME) &&
        participationAllowsTool(current, AUTOMATIONS_TOOL_NAME)
          ? (true as const)
          : undefined,
    }),
    source: intersectSessionParticipationSources(retained.source, current.source),
    permission: intersectSessionPermissionModes(
      participationPermission(retained),
      participationPermission(current),
    ),
    ...((retained.execPolicy || current.execPolicy) && {
      execPolicy: intersectExecPolicyCeilings(retained.execPolicy, current.execPolicy),
    }),
    tools,
    toolConstraints:
      toolConstraints.length > 0 ? toolConstraints.map((allow) => allow.slice()) : undefined,
  };
}

export const PARTICIPATION_RUNTIME_ERROR =
  "Participating inputs require the OpenClaw runtime. Select an OpenClaw model and send again.";

export function assertParticipationRuntime(
  ceiling: ParticipationCeiling | undefined,
  runtime: string,
): void {
  if (ceiling && runtime !== "openclaw") {
    throw new AgentHarnessPreflightError(PARTICIPATION_RUNTIME_ERROR, {
      userMessage: PARTICIPATION_RUNTIME_ERROR,
    });
  }
}

const PARTICIPATION_WORKER_ERROR =
  "Participating inputs require Gateway-local OpenClaw execution. Worker placements cannot enforce their permission ceiling; use a Gateway-local OpenClaw session.";

export function assertParticipationWorkerExecution(
  ceiling: ParticipationCeiling | undefined,
): void {
  if (ceiling) {
    throw new AgentHarnessPreflightError(PARTICIPATION_WORKER_ERROR, {
      userMessage: PARTICIPATION_WORKER_ERROR,
    });
  }
}
