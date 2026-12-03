import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseScreenSnapshotResult } from "./computer-use-contract.js";
import type {
  ComputerActParams,
  ComputerActResult,
  ScreenSnapshotResult,
} from "./computer-use-contract.js";

export type ComputerDesktopSnapshot = ScreenSnapshotResult & {
  /** Requested capture scale; it can exceed the delivered bitmap's width. */
  referenceWidth: number;
};

export function parseComputerDesktopSnapshot(value: unknown): ComputerDesktopSnapshot {
  if (
    !isRecord(value) ||
    typeof value.referenceWidth !== "number" ||
    !Number.isSafeInteger(value.referenceWidth) ||
    value.referenceWidth < 1
  ) {
    throw new Error("invalid desktop capture reference width");
  }
  return { ...parseScreenSnapshotResult(value), referenceWidth: value.referenceWidth };
}

/** A viewer borrows the computer provider's existing capture and input owner. */
export type ComputerDesktopSession = {
  snapshot(signal: AbortSignal): Promise<ComputerDesktopSnapshot>;
  act(params: ComputerActParams, signal: AbortSignal): Promise<ComputerActResult>;
  close(reason: string): Promise<void>;
};
