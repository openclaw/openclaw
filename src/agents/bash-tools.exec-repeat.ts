import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { internalToolRepeatArguments } from "../../packages/agent-core/src/internal-hooks.js";
import { execSchema } from "./bash-tools.schemas.js";
import { hasGatewayExecPolicyGate } from "./execution-authority.js";

/** Compare the requested shell operation without changing its display or approval payload. */
export const shellExecRepeatIdentity = {
  [internalToolRepeatArguments](args: Record<string, unknown>) {
    if (!isRecord(args)) {
      return args;
    }
    const { title, description, ...operation } = args;
    // Hooks may use either field to rewrite, deny, or require approval for the operation.
    if (
      hasGatewayExecPolicyGate() ||
      (title !== undefined && !Value.Check(execSchema.properties.title, title)) ||
      (description !== undefined && typeof description !== "string")
    ) {
      return args;
    }
    // Return a projection even without labels: adding or removing an optional label
    // is cosmetic here, but an unlabeled call under an applicable policy is exact.
    return operation;
  },
};
