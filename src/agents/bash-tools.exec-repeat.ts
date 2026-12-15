import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { internalToolRepeatArguments } from "../../packages/agent-core/src/internal-hooks.js";
import { hasGatewayExecPolicyGate } from "./execution-authority.js";

/** Compare the requested shell operation without changing its display or approval payload. */
export const shellExecRepeatIdentity = (parameters: () => TSchema) => ({
  [internalToolRepeatArguments](args: Record<string, unknown>) {
    if (!isRecord(args)) {
      return args;
    }
    const { title: _title, description, ...operation } = args;
    // Hooks may use either field to rewrite, deny, or require approval for the operation.
    if (
      hasGatewayExecPolicyGate() ||
      !Value.Check(parameters(), args) ||
      (description !== undefined && typeof description !== "string")
    ) {
      return args;
    }
    // Return a projection even without labels: adding or removing an optional label
    // is cosmetic here, but an unlabeled call under an applicable policy is exact.
    return operation;
  },
});
