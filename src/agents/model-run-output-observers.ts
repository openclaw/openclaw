import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

export type ModelOutputDeltaKind = "text_delta" | "thinking_delta" | "toolcall_delta";

// The Gateway and stream producer already share this exact admitted run, including fallback
// attempts. No observer travels through public agent options, session state, or a plugin harness.
export const modelRunOutputObservers = new WeakMap<
  OperationalRunInstanceRef,
  (kind: ModelOutputDeltaKind) => void
>();
