import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

export type ModelOutputDeltaKind = "text_delta" | "thinking_delta" | "toolcall_delta";

export const modelRunOutputObservers = new WeakMap<
  OperationalRunInstanceRef,
  (kind: ModelOutputDeltaKind) => void
>();
