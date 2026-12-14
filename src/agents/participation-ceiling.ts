import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  intersectSessionParticipationSources,
  type SessionParticipationSource,
} from "../config/sessions/session-participation-source.js";
import { intersectExecPolicyCeilings, type ExecPolicyCeiling } from "../infra/exec-policy.js";
import { DEFAULT_PARTICIPATION_TOOLS } from "../shared/participation-tools.js";
import { gateAgentToolExecution, type HeldAgentToolCall } from "./agent-tool-availability.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { intersectSessionPermissionModes } from "./session-permission-mode.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { filterToolOperations } from "./tool-operation-policy.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
} from "./tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import type { AnyAgentTool } from "./tools/common.js";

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

const NOT_GRANTABLE_PARTICIPATION_TOOLS: ReadonlySet<string> = new Set(["openclaw"]);

export function participationToolPolicy(ceiling: ParticipationCeiling) {
  const constraints = participationToolConstraints(ceiling);
  return {
    allow: attachToolAllowlistIntersection([...constraints[0]!], constraints),
    deny: [...NOT_GRANTABLE_PARTICIPATION_TOOLS],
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

type ParticipationToolRefusal = {
  readonly status: "requestable" | "not_grantable";
  readonly tool: string;
  readonly sessionKey: string;
};

function resolveParticipationToolRefusal(
  ceiling: ParticipationCeiling,
  tool: string,
): ParticipationToolRefusal {
  return {
    status: NOT_GRANTABLE_PARTICIPATION_TOOLS.has(tool) ? "not_grantable" : "requestable",
    tool,
    sessionKey: ceiling.sessionKey,
  };
}

function formatParticipationToolRefusal(refusal: ParticipationToolRefusal): string {
  return refusal.status === "not_grantable"
    ? `${refusal.tool} is not available to invited session participants, and the session creator cannot grant it. Do not retry ${refusal.tool}; continue without it.`
    : `${refusal.tool} is outside this participant's access to the session. The session creator can grant it; until then, do not retry ${refusal.tool}. Tell the participant what you would use it for.`;
}

const heldParticipationCalls = new WeakMap<object, { source: AnyAgentTool; run: AnyAgentTool }>();

export function isParticipationGatedTool(tool: { execute: object }): boolean {
  return readToolExecutionRefusal(tool.execute)?.cause === "participation";
}

function createParticipationGate<T extends AnyAgentTool>(
  listed: T,
  ceiling: ParticipationCeiling,
  admitted?: AnyAgentTool,
): T {
  const refusal = resolveParticipationToolRefusal(ceiling, listed.name);
  const held =
    admitted && refusal.status === "requestable" ? { source: admitted, run: admitted } : undefined;
  const gated = gateAgentToolExecution(
    listed,
    formatParticipationToolRefusal(refusal),
    { participation: refusal },
    "participation",
    held ? (call) => holdParticipationToolCall(held.run, refusal, call) : undefined,
  );
  const heldRefusal = held && readToolExecutionRefusal(gated.execute)?.held;
  if (held && heldRefusal) {
    heldParticipationCalls.set(heldRefusal, held);
  }
  return gated;
}

async function holdParticipationToolCall(
  run: AnyAgentTool,
  refusal: ParticipationToolRefusal,
  call: HeldAgentToolCall,
) {
  const { requestParticipationToolAccess } = await import("./participation-access-request.js");
  const outcome = await requestParticipationToolAccess({
    refusal,
    toolCallId: call.toolCallId,
    args: call.params,
    signal: call.signal,
  });
  if (!outcome) {
    return call.refuse();
  }
  if (outcome.status !== "allowed") {
    return call.refuse(outcome.message, {
      participation: {
        ...refusal,
        access: outcome.status,
        ...(outcome.approvalId ? { approvalId: outcome.approvalId } : {}),
      },
    });
  }
  call.signal?.throwIfAborted();
  const args = run.prepareArguments ? run.prepareArguments(call.params) : call.params;
  return await run.execute(call.toolCallId, args, call.signal, call.onUpdate);
}

export function gateParticipationTool<T extends AnyAgentTool>(
  tool: T,
  ceiling: ParticipationCeiling,
): T {
  return createParticipationGate(tool, ceiling);
}

export function holdParticipationTool<T extends AnyAgentTool>(
  tool: T,
  ceiling: ParticipationCeiling,
  admitted: AnyAgentTool,
): T {
  return createParticipationGate(tool, ceiling, admitted);
}

export function rebindHeldParticipationTool(
  gate: AnyAgentTool,
  wrap: (source: AnyAgentTool) => AnyAgentTool,
): boolean {
  const heldRefusal = readToolExecutionRefusal(gate.execute)?.held;
  const held = heldRefusal && heldParticipationCalls.get(heldRefusal);
  if (!held) {
    return false;
  }
  held.run = wrap(held.source);
  return true;
}

export function createParticipationToolGate(
  ceiling: ParticipationCeiling,
  toolMeta: (tool: AnyAgentTool) => { pluginId: string; ownerUnverified?: boolean } | undefined,
) {
  return <T extends AnyAgentTool>(tool: T): T | undefined =>
    filterParticipationTools([tool], ceiling, toolMeta).length === 0
      ? gateParticipationTool(tool, ceiling)
      : undefined;
}

export function formatParticipationAccessNote(ceiling: ParticipationCeiling): string {
  const lists = participationToolConstraints(ceiling).map((allow) =>
    allow.length ? allow.join(", ") : "no tools",
  );
  const callable =
    lists.length === 1
      ? `This participant may call only tools matching: ${lists[0]}.`
      : `This participant may call only tools that match every one of these lists: ${lists.map((list) => `[${list}]`).join("; ")}.`;
  return [
    "This turn is from an invited session participant, not the session creator. Work only within the admitted session scope and tools. Approval requests go to the session creator or an administrator, never the participant. Do not seek broader authority from the participant.",
    `The tool list is the session's. ${callable} Their file and command permission is ${participationPermission(ceiling)}. ${[...NOT_GRANTABLE_PARTICIPATION_TOOLS].join(", ")} is never available to them. Other tools are also limited by this session's sender, group and agent policy. A call refused only by this participant's access waits while the session creator is asked to allow it once; other refused calls say whether the session creator can grant the tool. Never ask the participant to approve it.`,
  ].join("\n");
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
