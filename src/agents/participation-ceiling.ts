import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  intersectSessionParticipationSources,
  type SessionParticipationSource,
} from "../config/sessions/session-participation-source.js";
import { intersectExecPolicyCeilings, type ExecPolicyCeiling } from "../infra/exec-policy.js";
import { DEFAULT_PARTICIPATION_TOOLS } from "../shared/participation-tools.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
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
import type { AnyAgentTool } from "./tools/common.js";

/** Host-stamped input authority. Never accept this field from message text or RPC parameters. */
export type ParticipationCeiling = {
  readonly kind: "send";
  readonly profileId: string;
  readonly sessionKey: string;
  /** Tool policy patterns captured at admission; omission uses participant defaults. */
  readonly tools?: readonly string[];
  /** Independent personal edits; never a grant to manage the inviter’s jobs or start new work. */
  readonly personalAutomationEdits?: true;
  /** Independent retained/current restrictions; every list must permit a tool. */
  readonly toolConstraints?: readonly (readonly string[])[];
  /** Effective permission captured at admission; missing stored values retain guarded authority. */
  readonly permission?: SessionPermissionMode;
  /** Exact child execution floor when the permission label cannot represent it. */
  readonly execPolicy?: ExecPolicyCeiling;
  /** Original invitation and file root; descendants never retarget this source. */
  readonly source?: SessionParticipationSource;
};

/** A run restriction is bound to its original invitation before it can be retained. */
export type BoundParticipationCeiling = ParticipationCeiling & {
  readonly tools: readonly string[];
  readonly permission: SessionPermissionMode;
  readonly source: NonNullable<ParticipationCeiling["source"]>;
};

/** Participation defaults live here; other policy layers may only narrow these capabilities. */
export function participationPermission(ceiling: ParticipationCeiling): SessionPermissionMode {
  return ceiling.permission ?? "guarded";
}
export { DEFAULT_PARTICIPATION_TOOLS };

/** Resolve role replacement/addition once before capturing the input's tool ceiling. */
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

/** Durable independent lists preserve intersecting globs across queueing and restart. */
export function participationToolConstraints(ceiling: ParticipationCeiling): string[][] {
  const tools = ceiling.tools ?? DEFAULT_PARTICIPATION_TOOLS;
  return [
    ceiling.personalAutomationEdits ? [...tools, AUTOMATIONS_TOOL_NAME] : tools,
    ...(ceiling.toolConstraints ?? []),
  ].map((allow) => allow.slice());
}

/** Tools no participant ceiling or creator grant can reach. */
const NOT_GRANTABLE_PARTICIPATION_TOOLS: ReadonlySet<string> = new Set(["openclaw"]);

/** Apply ordinary policy syntax while retaining an empty list as deny-all. */
export function participationToolPolicy(ceiling: ParticipationCeiling) {
  const constraints = participationToolConstraints(ceiling);
  return {
    allow: attachToolAllowlistIntersection([...constraints[0]!], constraints),
    deny: [...NOT_GRANTABLE_PARTICIPATION_TOOLS],
  };
}

/** Project concrete core/plugin/MCP tools without inventing a second policy language. */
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

/** Test a core capability at admission using the same matcher as the tool surface. */
export function participationAllowsTool(ceiling: ParticipationCeiling, name: string): boolean {
  return filterParticipationTools([{ name }], ceiling).length === 1;
}

/**
 * A listed tool this participant cannot call. `requestable` names a tool the session
 * creator could grant; `not_grantable` names one no participation grant can reach.
 */
export type ParticipationToolRefusal = {
  readonly status: "requestable" | "not_grantable";
  readonly tool: string;
  readonly sessionKey: string;
};

export function resolveParticipationToolRefusal(
  ceiling: ParticipationCeiling,
  tool: string,
): ParticipationToolRefusal {
  return {
    status: NOT_GRANTABLE_PARTICIPATION_TOOLS.has(tool) ? "not_grantable" : "requestable",
    tool,
    sessionKey: ceiling.sessionKey,
  };
}

export function formatParticipationToolRefusal(refusal: ParticipationToolRefusal): string {
  return refusal.status === "not_grantable"
    ? `${refusal.tool} is not available to invited session participants, and the session creator cannot grant it. Do not retry ${refusal.tool}; continue without it.`
    : `${refusal.tool} is outside this participant's access to the session. The session creator can grant it; until then, do not retry ${refusal.tool}. Tell the participant what you would use it for.`;
}

const participationGatedTools = new WeakSet<object>();

export function isParticipationGatedTool(tool: object): boolean {
  return participationGatedTools.has(tool);
}

/**
 * Keep the session's definition listed and refuse this participant's call before it runs.
 * Every participant refusal is built here, with the original tool in hand.
 */
export function gateParticipationTool<T extends AnyAgentTool>(
  tool: T,
  ceiling: ParticipationCeiling,
): T {
  const refusal = resolveParticipationToolRefusal(ceiling, tool.name);
  const gated = gateAgentToolExecution(tool, formatParticipationToolRefusal(refusal), {
    participation: refusal,
  });
  participationGatedTools.add(gated);
  return gated;
}

/** Gate a listed tool the ceiling excludes; other refusals keep their owner's reason. */
export function createParticipationToolGate(
  ceiling: ParticipationCeiling,
  toolMeta: (tool: AnyAgentTool) => { pluginId: string; ownerUnverified?: boolean } | undefined,
) {
  return <T extends AnyAgentTool>(tool: T): T | undefined =>
    filterParticipationTools([tool], ceiling, toolMeta).length === 0
      ? gateParticipationTool(tool, ceiling)
      : undefined;
}

/** Per-turn note for the participant's turn message; the tool list stays the session's. */
export function formatParticipationAccessNote(ceiling: ParticipationCeiling): string {
  const allowed = participationToolConstraints(ceiling)[0]!;
  return [
    "This turn is from an invited session participant, not the session creator. Work only within the admitted session scope and tools. Approval requests go to the session creator or an administrator, never the participant. Do not seek broader authority from the participant.",
    `The tool list is the session's. This participant may call: ${allowed.length ? allowed.join(", ") : "no tools"}. Other listed tools refuse the call and say whether the session creator can grant them.`,
  ].join("\n");
}

/** A continuation retains one original invitation, never a union of different participants. */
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

/** Worker launch protocols do not carry the per-input execution ceiling. */
export function assertParticipationWorkerExecution(
  ceiling: ParticipationCeiling | undefined,
): void {
  if (ceiling) {
    throw new AgentHarnessPreflightError(PARTICIPATION_WORKER_ERROR, {
      userMessage: PARTICIPATION_WORKER_ERROR,
    });
  }
}
