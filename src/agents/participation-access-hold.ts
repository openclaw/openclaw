import { isDeepStrictEqual } from "node:util";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import type { GatedToolResult, HeldAgentToolCall } from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { requestParticipationToolAccess } from "./participation-access-request.js";
import {
  gateParticipationTool,
  type ParticipationCeiling,
  type ParticipationToolRefusal,
} from "./participation-ceiling.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";

const heldParticipationCalls = new WeakMap<object, { source: AnyAgentTool; run: AnyAgentTool }>();

async function refuseUnlessAllowed(
  refusal: ParticipationToolRefusal,
  call: HeldAgentToolCall,
  args: unknown,
): Promise<GatedToolResult | undefined> {
  const outcome = await requestParticipationToolAccess({
    refusal,
    toolCallId: call.toolCallId,
    args,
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
  return undefined;
}

async function runHeldParticipationCall(
  run: AnyAgentTool,
  refusal: ParticipationToolRefusal,
  call: HeldAgentToolCall,
): Promise<GatedToolResult> {
  const args = run.prepareArguments ? run.prepareArguments(call.params) : call.params;
  const refused = await refuseUnlessAllowed(refusal, call, args);
  if (refused) {
    return refused;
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
    if (!isDeepStrictEqual(prepared.args, args)) {
      const changed = await refuseUnlessAllowed(refusal, call, prepared.args);
      if (changed) {
        return changed;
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
    runHeldParticipationCall(held.run, refusal, call),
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
