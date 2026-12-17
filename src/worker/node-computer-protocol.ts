import { COMPUTER_EXECUTION_ID_PATTERN } from "../plugins/computer-use-schemas.js";
import {
  validateComputerActParams,
  validateScreenSnapshotParams,
} from "../plugins/computer-use-validators.generated.js";
import type { NodeWorkerComputerInput } from "./node-computer-schemas.js";

export { NodeWorkerComputerCloseParamsSchema } from "./node-computer-schemas.js";
export type { NodeWorkerComputerInput } from "./node-computer-schemas.js";

const EXECUTION_ID_RE = new RegExp(COMPUTER_EXECUTION_ID_PATTERN, "u");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactOwnKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const ownKeys = Object.keys(record);
  if (ownKeys.length !== keys.length) {
    return false;
  }
  return keys.every((key) => Object.hasOwn(record, key));
}

function isBoundedCodePointString(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const length = [...value].length;
  return length >= min && length <= max;
}

function isNodeWorkerComputerInput(value: unknown): value is NodeWorkerComputerInput {
  if (!isPlainRecord(value)) {
    return false;
  }
  switch (value.operation) {
    case "capabilities":
      return hasExactOwnKeys(value, ["operation"]);
    case "snapshot":
      return (
        hasExactOwnKeys(value, ["operation", "providerGeneration", "params"]) &&
        isBoundedCodePointString(value.providerGeneration, 1, 256) &&
        validateScreenSnapshotParams(value.params) &&
        typeof value.params.executionId === "string"
      );
    case "act":
      return (
        hasExactOwnKeys(value, ["operation", "providerGeneration", "params"]) &&
        isBoundedCodePointString(value.providerGeneration, 1, 256) &&
        validateComputerActParams(value.params) &&
        typeof value.params.executionId === "string"
      );
    case "close":
      return (
        hasExactOwnKeys(value, ["operation", "executionId", "reason"]) &&
        typeof value.executionId === "string" &&
        EXECUTION_ID_RE.test(value.executionId) &&
        isBoundedCodePointString(value.reason, 1, 64)
      );
    default:
      return false;
  }
}

/** Private carrier for the existing registered Computer Use provider, never arbitrary node commands. */
export function parseNodeWorkerComputerInput(raw?: string | null): NodeWorkerComputerInput {
  if (!raw || Buffer.byteLength(raw, "utf8") > 128 * 1024) {
    throw new Error("INVALID_REQUEST: invalid worker computer request size");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("INVALID_REQUEST: malformed worker computer request");
  }
  if (!isNodeWorkerComputerInput(value)) {
    throw new Error("INVALID_REQUEST: invalid worker computer request");
  }
  return value;
}
