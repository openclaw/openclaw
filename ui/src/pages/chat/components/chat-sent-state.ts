import { createSignal, onSettled } from "solid-js";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import type { watchSentMessage } from "./chat-sent-state.runtime.tsx";

export function createSentState(
  sent: () => unknown,
  message: Parameters<typeof watchSentMessage>[1],
) {
  const gateway = useOptionalApplication()?.gateway;
  const [live, setLive] = createSignal<ReturnType<typeof watchSentMessage>>();
  onSettled(() => {
    if (!sent()) {
      return undefined;
    }
    let disposed = false;
    let stop: (() => void) | undefined;
    void retryControlUiImport(() => import("./chat-sent-state.runtime.tsx")).then(
      (runtime) => {
        if (!disposed) {
          const watched = runtime.watchSentMessage(gateway, message);
          stop = gateway?.subscribeEvents(watched.onEvent);
          void watched.read();
          setLive(watched);
        }
      },
      () => undefined,
    );
    return () => {
      disposed = true;
      stop?.();
    };
  });
  return live;
}
