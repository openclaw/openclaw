import { isDeepStrictEqual } from "node:util";
import {
  attachInternalToolResultProvenance,
  copyInternalToolResultState,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";
import type { AgentToolResult } from "../../packages/agent-core/src/types.js";

export type ToolEffectReceipt = Readonly<{
  state: "not_started" | "read_completed" | "failed_no_effect" | "mutation_committed" | "uncertain";
}>;

const NO_START_RECEIPT: ToolEffectReceipt = Object.freeze({ state: "not_started" });
const NO_EFFECT_RECEIPT: ToolEffectReceipt = Object.freeze({ state: "read_completed" });
const MISSING_CATALOG_TARGET = Object.freeze({});

export function markMissingCatalogTarget<T extends Error>(error: T): T {
  return attachInternalToolResultProvenance(error, MISSING_CATALOG_TARGET);
}

export function isMissingCatalogTarget(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    getInternalToolResultProvenance(result) === MISSING_CATALOG_TARGET
  );
}

type ToolExecutionRefusal = Readonly<{
  kind: "gated" | "blocked";
  reason: string;
  pureGate?: true;
  cause?: "participation";
  held?: () => AgentToolResult<unknown>;
}>;
const executionRefusals = new WeakMap<object, ToolExecutionRefusal>();

export function markToolExecutionRefused<T extends object>(
  result: T,
  refusal: ToolExecutionRefusal,
): T {
  const provenance = Object.freeze({ ...refusal });
  executionRefusals.set(provenance, provenance);
  return attachInternalToolResultProvenance(result, provenance);
}

export function readToolExecutionRefusal(value: unknown): ToolExecutionRefusal | undefined {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return undefined;
  }
  const provenance = getInternalToolResultProvenance(value);
  return provenance ? executionRefusals.get(provenance) : undefined;
}

export function markToolExecutionNotStarted<T>(value: T): T {
  if (typeof value === "object" && value !== null && !readToolExecutionRefusal(value)) {
    attachInternalToolResultProvenance(value, NO_START_RECEIPT);
  }
  return value;
}

type ToolReadCall = { runId: string; toolName: string; toolCallId: string; arguments: unknown };
const issuedReads = new WeakMap<object, ToolReadCall>();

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

export function withoutToolReadReceipt<T extends object>(result: T): T {
  const receipt = getInternalToolResultProvenance(result);
  return receipt && issuedReads.has(receipt)
    ? attachInternalToolResultProvenance(
        copyInternalToolResultState(result, { ...result }),
        undefined,
      )
    : result;
}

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

export function markToolCompletedWithoutEffect<T extends object>(result: T): T {
  return attachInternalToolResultProvenance(result, NO_EFFECT_RECEIPT);
}

export function readToolEffectReceipt(value: unknown): ToolEffectReceipt | undefined {
  const provenance =
    typeof value === "object" && value !== null
      ? getInternalToolResultProvenance(value)
      : undefined;
  if (provenance === NO_EFFECT_RECEIPT) {
    return NO_EFFECT_RECEIPT;
  }
  return provenance === NO_START_RECEIPT || readToolExecutionRefusal(value)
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

export async function withToolEffectBoundary<T>(
  execute: (onEffectsStart: () => void) => Promise<T>,
): Promise<T> {
  let effectsStarted = false;
  const settle = <TValue>(value: TValue): TValue => {
    if (!effectsStarted) {
      return markToolExecutionNotStarted(value);
    }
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

export function buildToolEffectReceipt(params: {
  executionStarted: boolean;
  mutatingAction: boolean;
  replaySafe: boolean;
  outcome: "success" | "failure";
}): ToolEffectReceipt {
  if (!params.executionStarted) {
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
