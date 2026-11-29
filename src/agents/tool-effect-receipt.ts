import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";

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

/** Direct browser actions whose successful results may carry a read receipt. */
export function isBrowserReadReceiptAction(action: unknown): boolean {
  return action === "snapshot" || action === "text";
}

/** Attach the host's read receipt to the exact successful result. */
export function markToolReadCompleted<T extends object>(result: T): T {
  return attachInternalToolResultProvenance(result, READ_COMPLETED_RECEIPT);
}

export function readToolEffectReceipt(value: unknown): ToolEffectReceipt | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const provenance = getInternalToolResultProvenance(value);
  if (provenance === READ_COMPLETED_RECEIPT) {
    return READ_COMPLETED_RECEIPT;
  }
  return provenance === NO_START_RECEIPT || (provenance && executionRefusals.has(provenance))
    ? NO_START_RECEIPT
    : undefined;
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
