import type { WorkerInferenceTerminalOutcome } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";

type InferenceError = Extract<WorkerInferenceTerminalOutcome, { type: "error" }>;

const ERROR_MESSAGES = {
  "model-not-approved": "Model is not approved for this agent.",
  "invalid-context": "Inference context is invalid.",
  "epoch-mismatch": "Worker run epoch does not match.",
  "session-not-attached": "Worker session is not attached.",
  "provider-error": "Model provider request failed.",
  cancelled: "Inference request was cancelled.",
} as const satisfies Record<InferenceError["reason"], string>;

export function inferenceError(
  reason: InferenceError["reason"],
  usage?: InferenceError["usage"],
  message: string = ERROR_MESSAGES[reason],
  retryAfterMs?: number | null,
): WorkerInferenceTerminalOutcome {
  return {
    type: "error",
    reason,
    message,
    ...(usage ? { usage: structuredClone(usage) } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
