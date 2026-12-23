import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { isExecCompletionInputProvenance } from "../sessions/input-provenance.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "./agent-tool-availability.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { formatClientCapabilityRefusal } from "./openclaw-tools.client-caps.js";
import { guardOwnerTool } from "./scheduled-owner-tool-guard.js";
import { boundToolOperations } from "./tool-operation-identity.js";
import { restrictToolOperations } from "./tool-operation-policy.js";
import { CRON_SCOPED_READ_ACTIONS, isAutomationsToolName } from "./tools/automations-tool-name.js";
import { readToolStringParam, type AnyAgentTool } from "./tools/common.js";
import { prepareCronToolArguments } from "./tools/cron-tool-canonicalize.js";

export function isHostSystemTurn(params: {
  trigger?: string;
  inputProvenance?: { kind?: string };
}): boolean {
  return params.trigger === "event" && params.inputProvenance?.kind === "internal_system";
}

export function turnNotices(
  params: { trigger?: string; inputProvenance?: InputProvenance },
  handoff: boolean,
) {
  const hostSystemTurn = isHostSystemTurn(params);
  return {
    hostSystemTurn,
    backgroundWorkNotice:
      handoff || (hostSystemTurn && isExecCompletionInputProvenance(params.inputProvenance)),
  };
}

export function resolveTurnToolSurface(params: {
  turnTools: AnyAgentTool[];
  sessionTools?: AnyAgentTool[];
  outsideTurnReason?: (toolName: string) => string;
  participation?: {
    toolsBeforeParticipation: readonly AnyAgentTool[];
    gate: (tool: AnyAgentTool, admitted: AnyAgentTool) => AnyAgentTool;
  };
  ownerOnlyDenied: ReadonlySet<string>;
  ownerToolCurrentAssertion?: (toolName: string) => (() => void) | undefined;
  hostSystemTurn?: boolean;
  backgroundWorkNotice?: boolean;
}) {
  const allowedActions = [
    ...(params.hostSystemTurn ? CRON_SCOPED_READ_ACTIONS : []),
    ...(params.backgroundWorkNotice ? ["remove"] : []),
  ];
  const turnAuthorizedNames = new Set(
    params.turnTools
      .filter((tool) => !params.ownerOnlyDenied.has(tool.name))
      .map((tool) => tool.name),
  );
  const turnAuthorized = (tool: { name: string }) => turnAuthorizedNames.has(tool.name);
  const turnPolicyTools = new Map(params.turnTools.map((tool) => [tool.name, tool]));
  const participationOnlyDenied = new Map(
    (params.participation?.toolsBeforeParticipation ?? [])
      .filter(
        (tool) =>
          isAgentToolExecutionAvailable(tool) &&
          !params.ownerOnlyDenied.has(tool.name) &&
          !turnPolicyTools.has(tool.name),
      )
      .map((tool) => [tool.name, tool]),
  );
  const offered = params.sessionTools ?? params.turnTools;
  const tools = offered.map((tool) => {
    if (turnAuthorized(tool)) {
      const assertOwnerCurrent = params.ownerToolCurrentAssertion?.(tool.name);
      const turn = turnPolicyTools.get(tool.name)!;
      if (!isAgentToolExecutionAvailable(tool)) {
        return tool;
      }
      if (!isAgentToolExecutionAvailable(turn)) {
        return turn;
      }
      const admitted = admitToolOperations(tool, turn);
      if (!admitted) {
        return gateAgentToolExecution(
          tool,
          `${tool.name} has no permitted operation in this turn.`,
        );
      }
      return assertOwnerCurrent ? guardOwnerTool(admitted, assertOwnerCurrent) : admitted;
    }
    const ownerOnly = params.ownerOnlyDenied.has(tool.name);
    const turnTool = turnPolicyTools.get(tool.name);
    const scopedActions =
      ownerOnly &&
      allowedActions.length > 0 &&
      turnTool !== undefined &&
      isAutomationsToolName(tool.name) &&
      (!turnTool.prepareArguments || turnTool.prepareArguments === prepareCronToolArguments) &&
      !turnTool.prepareBeforeToolCallParams &&
      !turnTool.finalizeBeforeToolCallParams;
    const missingClientCaps =
      turnTool && !isAgentToolExecutionAvailable(turnTool)
        ? turnTool.requiredClientCaps
        : undefined;
    const beforeParticipation = participationOnlyDenied.get(tool.name);
    const heldExecutor = beforeParticipation && admitToolOperations(tool, beforeParticipation);
    const gated =
      (heldExecutor && params.participation?.gate(tool, heldExecutor)) ||
      gateAgentToolExecution(
        tool,
        !turnTool
          ? (params.outsideTurnReason?.(tool.name) ??
              `${tool.name} is not available during a child-completion turn because it is outside the authority carried from its requester. Do not retry ${tool.name}.`)
          : missingClientCaps?.length
            ? formatClientCapabilityRefusal(tool.name, missingClientCaps)
            : scopedActions
              ? `On this turn, ${tool.name} allows only: ${allowedActions.join(", ")}. ${operatorRefusalText("owner-only", `run other ${tool.name} actions`)} Do not retry them.`
              : `${operatorRefusalText("owner-only", `run ${tool.name}`)} ${
                  tool.requiredClientCaps?.length
                    ? `The Gateway owner can request it again from the open Control UI with ${tool.requiredClientCaps.join(", ")}.`
                    : `Do not retry ${tool.name}.`
                }`,
      );
    const target =
      scopedActions && turnTool
        ? markAgentToolExecutionUnavailable({
            ...gated,
            execute: splitScopedActionExecutor(turnTool, gated, allowedActions),
          })
        : gated;
    const runPolicy =
      !turnTool && (params.outsideTurnReason !== undefined || params.participation !== undefined);
    return markAgentToolExecutionUnavailable(copyAgentToolMetadata(tool, target), runPolicy);
  });
  const callableTools = tools.filter(
    (tool) => turnAuthorized(tool) && isAgentToolExecutionAvailable(tool),
  );
  return {
    tools,
    turnAuthorized,
    exportedTools: callableTools,
    callableTools,
  };
}

function admitToolOperations(tool: AnyAgentTool, admitted: AnyAgentTool): AnyAgentTool | undefined {
  const ids = boundToolOperations(admitted);
  if (tool === admitted || (!ids && !boundToolOperations(tool))) {
    return tool;
  }
  return ids && boundToolOperations(tool)
    ? restrictToolOperations(tool, (id) => ids.includes(id))
    : undefined;
}

function splitScopedActionExecutor(
  tool: AnyAgentTool,
  gated: AnyAgentTool,
  allowedActions: readonly string[],
): AnyAgentTool["execute"] {
  return async (toolCallId, args, ...rest) => {
    const params = isRecord(args) ? args : {};
    const action = readToolStringParam(params, "action");
    if (!action || !allowedActions.includes(action)) {
      return await gated.execute(toolCallId, args, ...rest);
    }
    const scopedArgs = action === "remove" ? { ...params, agentCreatedOnly: true } : args;
    return await tool.execute(toolCallId, scopedArgs, ...rest);
  };
}
