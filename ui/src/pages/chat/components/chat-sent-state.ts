import { createSignal, onSettled } from "solid-js";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import type { AttributionState } from "./chat-sent-state.runtime.tsx";

export function createAttributionState(
  sent: () => unknown,
  message: () => unknown,
  triggerId: () => string | undefined,
) {
  const gateway = useOptionalApplication()?.gateway;
  const [state, publish] = createSignal<AttributionState>();
  onSettled(() => {
    const id = triggerId();
    if (!sent() && !(id && gateway)) {
      return undefined;
    }
    let disposed = false;
    let stop: (() => void) | undefined;
    void retryControlUiImport(() => import("./chat-sent-state.runtime.tsx")).then(
      (runtime) => {
        if (!disposed) {
          stop = runtime.watchAttribution(gateway, message, id, publish);
        }
      },
      () => undefined,
    );
    return () => {
      disposed = true;
      stop?.();
    };
  });
  return {
    live: () => state()?.live,
    automationName: () => (state()?.jobId === triggerId() ? state()?.name : undefined),
  };
}
