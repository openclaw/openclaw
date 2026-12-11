import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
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

/**
 * A host system turn: a session event the Gateway started (a scheduler notice or repair,
 * a completion, a resume). The session-event executor derives the `event` trigger;
 * clients cannot set it. Scheduled runs (`cron` trigger) are excluded: hook-mapped jobs
 * carry external content. Without owner authority such a turn still reads the
 * automations its caller scope can see.
 */
export function isHostSystemTurn(params: {
  trigger?: string;
  inputProvenance?: { kind?: string };
}): boolean {
  return params.trigger === "event" && params.inputProvenance?.kind === "internal_system";
}

/**
 * Offers the session's tool surface on every turn, so the provider prompt prefix
 * stays cacheable, and gates the calls this turn's authority does not cover.
 * Owner-only tools and a completion handoff's replayed requester policy are
 * per-turn authority; they never hide a tool definition.
 */
export function resolveTurnToolSurface(params: {
  /** Tools the full per-turn policy admits. */
  turnTools: AnyAgentTool[];
  /** The session surface, when per-turn policy narrows it; defaults to `turnTools`. */
  sessionTools?: AnyAgentTool[];
  /** Refusal for a listed tool the turn's policy omits; defaults to the completion-handoff text. */
  outsideTurnReason?: (toolName: string) => string;
  participation?: {
    toolsBeforeParticipation: readonly AnyAgentTool[];
    gate: (tool: AnyAgentTool, admitted: AnyAgentTool) => AnyAgentTool;
  };
  ownerOnlyDenied: ReadonlySet<string>;
  ownerToolCurrentAssertion?: (toolName: string) => (() => void) | undefined;
  /**
   * The Gateway started this turn (see `isHostSystemTurn`), not a sender.
   * Its owner-only gate still serves the caller-scoped automation reads the
   * scheduler authorizes without an owner grant.
   */
  hostSystemTurn?: boolean;
}) {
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
      // A listing or a pin cannot replace either executor's refusal, nor give
      // an unfiltered session handle the full scope of its presentation name.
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
    // A completion handoff's requester policy may omit the tool; that denial wins.
    const turnTool = turnPolicyTools.get(tool.name);
    const scopedReads =
      ownerOnly &&
      params.hostSystemTurn === true &&
      turnTool !== undefined &&
      isAutomationsToolName(tool.name) &&
      // Cron's native preparer only repairs arguments; other preparers may perform work.
      (!turnTool.prepareArguments || turnTool.prepareArguments === prepareCronToolArguments) &&
      !turnTool.prepareBeforeToolCallParams &&
      !turnTool.finalizeBeforeToolCallParams;
    // A client-capability tool on a turn with no capable client names that cause first:
    // the open Control UI is the next step for any sender, the owner included.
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
            : scopedReads
              ? `On this system-started turn, ${tool.name} runs only the ${CRON_SCOPED_READ_ACTIONS.join(", ")} actions. ${operatorRefusalText("owner-only", `run other ${tool.name} actions`)} Do not retry them.`
              : `${operatorRefusalText("owner-only", `run ${tool.name}`)} ${
                  tool.requiredClientCaps?.length
                    ? `The Gateway owner can request it again from the open Control UI with ${tool.requiredClientCaps.join(", ")}.`
                    : `Do not retry ${tool.name}.`
                }`,
      );
    // Copying hook metadata also copies the availability binding; re-mark the denial
    // so dependent affordances (for example collector spawns) never treat it as callable.
    // A split executor stays marked: only this turn's own reads pass, never descendants.
    // The split target is marked before the copy, so it never inherits the source's preparer.
    const target =
      scopedReads && turnTool
        ? markAgentToolExecutionUnavailable({
            ...gated,
            execute: splitScopedReadExecutor(turnTool, gated),
          })
        : gated;
    // A run allowlist or sender/group policy refusal: main removed these from the list.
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
    /** Policy-approved tools for descendant snapshots. */
    exportedTools: callableTools,
    /** Tools this turn may call. */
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

/**
 * Without an owner grant the scheduler serves only caller-visible records;
 * management and every write keep their owner gate.
 */
function splitScopedReadExecutor(tool: AnyAgentTool, gated: AnyAgentTool): AnyAgentTool["execute"] {
  return async (toolCallId, args, ...rest) => {
    // Read the action exactly as the automations executor does.
    const action = isRecord(args) ? readToolStringParam(args, "action") : undefined;
    return action !== undefined && CRON_SCOPED_READ_ACTIONS.includes(action)
      ? await tool.execute(toolCallId, args, ...rest)
      : await gated.execute(toolCallId, args, ...rest);
  };
}
