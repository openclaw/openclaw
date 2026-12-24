import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../../packages/agent-core/src/internal-hooks.js";

export type DeferredShellOutcome =
  | { kind: "not-dispatched" }
  | { kind: "exited"; exitCode: number };
export type RecordDeferredShellOutcome = (
  outcome: DeferredShellOutcome,
  options?: { requireAdmittingWriter: true; noticeStored?: boolean },
) => Promise<void>;
export type ShellCallReceipt = {
  runId: string;
  callId: string;
  key: string;
  onPoll?: (toolCallId: string) => void;
  recordDeferredOutcome?: RecordDeferredShellOutcome;
  recordBackgroundOutcome?: RecordDeferredShellOutcome;
};
type ShellResultObservation = Pick<ShellCallReceipt, "runId" | "callId" | "key"> & {
  resultKey?: string;
};
const receipts = new WeakMap<object, ShellResultObservation>();

export function bindShellResultObservation<T extends object>(
  result: T,
  receipt: ShellCallReceipt,
  status: "pending" | "settled" = "settled",
): T {
  const observation = {
    runId: receipt.runId,
    callId: receipt.callId,
    key: receipt.key,
    resultKey: status === "settled" ? `${receipt.key}/${randomUUID()}` : undefined,
  };
  const token = {};
  receipts.set(token, observation);
  return attachInternalToolResultProvenance(result, token);
}

export function shellCallReceipt(runId: string, callId: string): ShellCallReceipt {
  return {
    runId,
    callId,
    key: `shell-result:${randomUUID()}`,
  };
}

export function readShellResultObservation(result: unknown, runId: string | undefined) {
  const provenance = isRecord(result) ? getInternalToolResultProvenance(result) : undefined;
  const receipt = provenance && receipts.get(provenance);
  return receipt?.runId === runId ? receipt : undefined;
}

export function shellCallResultKey(
  result: unknown,
  runId: string | undefined,
  callId: string | undefined,
): string | undefined {
  const receipt = readShellResultObservation(result, runId);
  return receipt && receipt.callId === callId ? receipt.resultKey : undefined;
}
