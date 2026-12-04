import { isDeepStrictEqual } from "node:util";
import {
  attachInternalToolResultProvenance,
  copyInternalToolResultState,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";

/** Host-owned effect provenance for one completed tool lifecycle. */
export type ToolEffectReceipt = Readonly<{
  state: "not_started" | "read_completed" | "failed_no_effect" | "mutation_committed" | "uncertain";
}>;

const NO_START_RECEIPT: ToolEffectReceipt = Object.freeze({ state: "not_started" });
const effectReceipts = new WeakMap<object, ToolEffectReceipt>();
type ToolExecutionRefusal = Readonly<{ kind: "gated" | "blocked"; reason: string }>;
const executionRefusals = new WeakMap<object, ToolExecutionRefusal>();

/** Record an execution owner's settled effect without exposing forgeable result fields. */
export function markToolEffectReceipt<T extends object>(
  result: T,
  state: Exclude<ToolEffectReceipt["state"], "not_started">,
): T {
  const receipt: ToolEffectReceipt = Object.freeze({ state });
  effectReceipts.set(receipt, receipt);
  return attachInternalToolResultProvenance(result, receipt);
}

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
const issuedReads = new WeakMap<object, ToolReadCall>();

/** Only the host's operation executor issues this proof. Public result data is never proof. */
export function captureToolReadReceipt(call: ToolReadCall) {
  if (!call.toolCallId || !call.runId.trim()) {
    return undefined;
  }
  let captured: ToolReadCall;
  try {
    captured = structuredClone(call);
  } catch {
    return undefined;
  }
  return <T extends object>(result: T): T => {
    if (getInternalToolResultProvenance(result)) {
      return result;
    }
    const receipt = {};
    issuedReads.set(receipt, captured);
    return attachInternalToolResultProvenance(
      copyInternalToolResultState(result, { ...result }),
      receipt,
    );
  };
}

/** Returning a nested tool's result does not certify the enclosing callback. */
export function withoutToolReadReceipt<T extends object>(result: T): T {
  const receipt = getInternalToolResultProvenance(result);
  return receipt && issuedReads.has(receipt)
    ? attachInternalToolResultProvenance(
        copyInternalToolResultState(result, { ...result }),
        undefined,
      )
    : result;
}

/** Spend the read receipt issued for exactly this call; it proves nothing for any other call. */
export function consumeToolReadReceipt(value: unknown, call: ToolReadCall): boolean {
  const receipt =
    typeof value === "object" && value !== null
      ? getInternalToolResultProvenance(value)
      : undefined;
  return (
    receipt !== undefined &&
    isDeepStrictEqual(issuedReads.get(receipt), call) &&
    issuedReads.delete(receipt)
  );
}

export function readToolEffectReceipt(value: unknown): ToolEffectReceipt | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const provenance = getInternalToolResultProvenance(value);
  if (provenance === NO_START_RECEIPT || readToolExecutionRefusal(value)) {
    return NO_START_RECEIPT;
  }
  return provenance ? effectReceipts.get(provenance) : undefined;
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
