import { isDeepStrictEqual } from "node:util";
import {
  attachInternalToolResultProvenance,
  copyInternalToolResultState,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";
import { buildAdjustedParamsKey } from "./agent-tools.before-tool-call.state.js";

/** Host-owned effect provenance for one completed tool lifecycle. */
export type ToolEffectReceipt = Readonly<{
  state: "not_started" | "read_completed" | "failed_no_effect" | "mutation_committed" | "uncertain";
}>;

const NO_START_RECEIPT: ToolEffectReceipt = Object.freeze({ state: "not_started" });
const READ_COMPLETED_RECEIPT: ToolEffectReceipt = Object.freeze({ state: "read_completed" });
type ToolExecutionRefusal = Readonly<{ kind: "gated" | "blocked"; reason: string }>;
const executionRefusals = new WeakMap<object, ToolExecutionRefusal>();

/** Host refusals are not successful tool outputs, even when presented as guidance. */
export function markToolExecutionRefused<T extends object>(
  result: T,
  refusal: ToolExecutionRefusal,
): T {
  const provenance = Object.freeze({ ...refusal });
  executionRefusals.set(provenance, provenance);
  return attachInternalToolResultProvenance(result, provenance);
}

/** Private provenance survives host result transforms, but cannot be forged in tool details. */
export function readToolExecutionRefusal(value: unknown): ToolExecutionRefusal | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const provenance = getInternalToolResultProvenance(value);
  return provenance ? executionRefusals.get(provenance) : undefined;
}

/** Keep effect proof private while the lifecycle copies or projects the result. */
export function markToolExecutionNotStarted<T>(value: T): T {
  if (typeof value === "object" && value !== null && !readToolExecutionRefusal(value)) {
    attachInternalToolResultProvenance(value, NO_START_RECEIPT);
  }
  return value;
}

type ToolReadCall = { runId: string; toolName: string; toolCallId: string; arguments: unknown };
const completedReads = new WeakMap<
  object,
  Omit<ToolReadCall, "runId"> & { callKey: string; settled: boolean }
>();

/** Only the host's operation executor issues this proof. Public result data is never proof. */
export function captureToolReadReceipt(call: ToolReadCall) {
  if (!call.toolCallId || !call.runId.trim()) {
    return undefined;
  }
  let captured: unknown;
  try {
    captured = structuredClone(call.arguments);
  } catch {
    return undefined;
  }
  return <T extends object>(result: T): T => {
    if (getInternalToolResultProvenance(result)) {
      return result;
    }
    const provenance = {};
    // Address the same invocation as the terminal observer's other tool-call facts.
    // Retain its call ID as well: both components of the lifecycle key can contain a colon.
    completedReads.set(provenance, {
      callKey: buildAdjustedParamsKey(call),
      toolName: call.toolName,
      toolCallId: call.toolCallId,
      arguments: captured,
      settled: false,
    });
    return attachInternalToolResultProvenance(
      copyInternalToolResultState(result, { ...result }),
      provenance,
    );
  };
}

/** Returning a nested tool's result does not certify the enclosing callback. */
export function withoutToolReadReceipt<T extends object>(result: T): T {
  const provenance = getInternalToolResultProvenance(result);
  return provenance && completedReads.has(provenance)
    ? attachInternalToolResultProvenance(
        copyInternalToolResultState(result, { ...result }),
        undefined,
      )
    : result;
}

export function readToolEffectReceipt(value: unknown): ToolEffectReceipt | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const provenance = getInternalToolResultProvenance(value);
  return provenance === NO_START_RECEIPT || (provenance && executionRefusals.has(provenance))
    ? NO_START_RECEIPT
    : undefined;
}

/** A result can settle only the successful call for which the host issued it, once. */
export function settleToolEffectReceipt(
  value: unknown,
  call?: ToolReadCall & { successfulRead: boolean },
): ToolEffectReceipt | undefined {
  const provenance =
    typeof value === "object" && value !== null && getInternalToolResultProvenance(value);
  const read = provenance && completedReads.get(provenance);
  if (!read) {
    return readToolEffectReceipt(value);
  }
  if (
    read.settled ||
    !call ||
    read.callKey !== buildAdjustedParamsKey(call) ||
    read.toolCallId !== call.toolCallId ||
    read.toolName !== call.toolName ||
    !isDeepStrictEqual(read.arguments, call.arguments)
  ) {
    return { state: "uncertain" };
  }
  read.settled = true;
  return call.successfulRead ? READ_COMPLETED_RECEIPT : { state: "uncertain" };
}

export function consumeToolExecutionNotStarted(value: unknown): boolean {
  if (
    typeof value !== "object" ||
    value === null ||
    readToolEffectReceipt(value) !== NO_START_RECEIPT
  ) {
    return false;
  }
  attachInternalToolResultProvenance(value, undefined);
  return true;
}

/** The protected operation owns its first possible effect, including reservations. */
export async function withToolEffectBoundary<T>(
  execute: (onEffectsStart: () => void) => Promise<T>,
): Promise<T> {
  let effectsStarted = false;
  const settle = <TValue>(value: TValue): TValue => {
    if (!effectsStarted) {
      return markToolExecutionNotStarted(value);
    }
    // A nested no-start failure cannot erase effects already attempted by this owner.
    consumeToolExecutionNotStarted(value);
    return value;
  };
  try {
    return settle(
      await execute(() => {
        effectsStarted = true;
      }),
    );
  } catch (error) {
    throw settle(error);
  }
}

/** Resolve the strongest effect fact available at the terminal lifecycle owner. */
export function buildToolEffectReceipt(params: {
  executionStarted: boolean;
  mutatingAction: boolean;
  replaySafe: boolean;
  outcome: "success" | "failure";
}): ToolEffectReceipt {
  if (!params.executionStarted) {
    // Hooks and approvals may have run before implementation entry. Only their
    // explicit no-start proof can upgrade this otherwise-uncertain boundary.
    return { state: "uncertain" };
  }
  if (params.replaySafe) {
    return {
      state: params.outcome === "success" ? "read_completed" : "failed_no_effect",
    };
  }
  return {
    state:
      params.mutatingAction && params.outcome === "success" ? "mutation_committed" : "uncertain",
  };
}
