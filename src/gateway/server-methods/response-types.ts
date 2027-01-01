import type { ErrorShape } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { GatewayFrameWriteObserver } from "../server/connection-transport.js";

export type RespondFn = (
  ok: boolean,
  payload?: unknown,
  error?: ErrorShape,
  meta?: Record<string, unknown>,
  observeWrite?: GatewayFrameWriteObserver,
) => void;
