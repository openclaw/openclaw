import type { ErrorShape } from "../../../packages/gateway-protocol/src/schema/frames.js";

export type RespondFn = (
  ok: boolean,
  payload?: unknown,
  error?: ErrorShape,
  meta?: Record<string, unknown>,
) => void;
