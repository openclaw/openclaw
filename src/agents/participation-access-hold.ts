import { isDeepStrictEqual } from "node:util";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import type { GatedToolResult, HeldAgentToolCall } from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { readPinnedExecTargetArguments } from "./exec-tool-target-pinning.js";
import { requestParticipationToolAccess } from "./participation-access-request.js";
import {
  gateParticipationTool,
  type ParticipationCeiling,
  type ParticipationToolRefusal,
} from "./participation-ceiling.js";
import { markToolExecutionRefused, readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { boundToolOperations, readToolOperationResolver } from "./tool-operation-identity.js";
import { withToolOperationCap } from "./tool-operation-scope.js";
import { textResult } from "./tools/tool-results.js";

const heldParticipationCalls = new WeakMap<object, { source: AnyAgentTool; run: AnyAgentTool }>();

async function refuseUnlessAllowed(
  refusal: ParticipationToolRefusal,
  call: HeldAgentToolCall,
  args: unknown,
): Promise<{ refused: GatedToolResult } | { forSession: boolean }> {
  const outcome = await requestParticipationToolAccess({
    refusal,
    toolCallId: call.toolCallId,
    args,
    signal: call.signal,
  });
  if (!outcome) {
    return { refused: call.refuse() };
  }
  if (outcome.status !== "allowed") {
    return {
      refused: call.refuse(outcome.message, {
        participation: {
          ...refusal,
          access: outcome.status,
          ...(outcome.approvalId ? { approvalId: outcome.approvalId } : {}),
        },
      }),
    };
  }
  call.signal?.throwIfAborted();
  return { forSession: outcome.forSession };
}

async function runHeldParticipationCall(
  held: { source: AnyAgentTool; run: AnyAgentTool },
  refusal: ParticipationToolRefusal,
  call: HeldAgentToolCall,
): Promise<GatedToolResult> {
  const { run } = held;
  const args = run.prepareArguments ? run.prepareArguments(call.params) : call.params;
  const operations = boundToolOperations(held.source);
  const resolveOperation = readToolOperationResolver(held.source);
  const refuseUnadmittedOperation = (input: unknown) => {
    if (
      !operations ||
      !resolveOperation ||
      withToolOperationCap(new Set(operations), () => resolveOperation(input)) !== undefined
    ) {
      return undefined;
    }
    const message = `No permitted ${refusal.tool} operation accepts these fields, so the call did not run. Do not retry ${refusal.tool} with them.`;
    return markToolExecutionRefused(textResult(message, { gated: true }), {
      kind: "gated",
      reason: message,
    });
  };
  const unadmitted = refuseUnadmittedOperation(args);
  if (unadmitted) {
    return unadmitted;
  }
  const answer = await refuseUnlessAllowed(
    refusal,
    call,
    readPinnedExecTargetArguments(held.source)?.(args) ?? args,
  );
  if ("refused" in answer) {
    return answer.refused;
  }
  const preparer = getInternalToolExecutionPreparer(run);
  if (!preparer) {
    return await run.execute(call.toolCallId, args, call.signal, call.onUpdate);
  }
  const prepared = await preparer({
    toolCallId: call.toolCallId,
    args,
    ...(call.signal ? { signal: call.signal } : {}),
    ...(call.onUpdate ? { onUpdate: call.onUpdate } : {}),
  });
  try {
    if (prepared.kind === "immediate") {
      if (prepared.outcome.kind === "error") {
        throw prepared.outcome.error;
      }
      return prepared.outcome.result;
    }
    const adjustment = prepared.hookAdjustment;
    if (
      adjustment
        ? adjustment.output !== undefined && !isDeepStrictEqual(adjustment.output, adjustment.input)
        : !isDeepStrictEqual(prepared.args, args)
    ) {
      const rewritten = refuseUnadmittedOperation(prepared.args);
      if (rewritten) {
        return rewritten;
      }
      if (!answer.forSession) {
        const changed = await refuseUnlessAllowed(refusal, call, prepared.args);
        if ("refused" in changed) {
          return changed.refused;
        }
      }
    }
    return await prepared.execute();
  } finally {
    prepared.dispose();
  }
}

export function holdParticipationTool<T extends AnyAgentTool>(
  tool: T,
  ceiling: ParticipationCeiling,
  admitted: AnyAgentTool,
): T {
  const held = { source: admitted, run: admitted };
  const gated = gateParticipationTool(tool, ceiling, (refusal, call) =>
    runHeldParticipationCall(held, refusal, call),
  );
  const heldRefusal = readToolExecutionRefusal(gated.execute)?.held;
  if (heldRefusal) {
    heldParticipationCalls.set(heldRefusal, held);
  }
  return gated;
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
