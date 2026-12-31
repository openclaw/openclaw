import { isNodeWorkerComputerInput } from "../plugins/computer-use-validators.generated.js";
import type { NodeWorkerComputerInput } from "./node-computer-schemas.js";

export { NodeWorkerComputerCloseParamsSchema } from "./node-computer-schemas.js";
export type { NodeWorkerComputerInput } from "./node-computer-schemas.js";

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
