import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  withIndependentPostgresRead,
  withPostgresStartup,
} from "../../infra/database-engine/writer-operation.js";
import type { GatewayMethodOperation } from "./descriptor.js";

export function runGatewayMethodOperation<T>(
  operation: GatewayMethodOperation | undefined,
  params: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const intent =
    typeof operation === "function" ? operation(isRecord(params) ? params : undefined) : operation;
  if (intent === "write") {
    return withPostgresStartup(run);
  }
  return intent === "read" ? withIndependentPostgresRead(run) : run();
}
