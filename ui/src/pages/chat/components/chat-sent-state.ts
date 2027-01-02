import { createSignal, onSettled } from "solid-js";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import type { watchSentMessage } from "./chat-sent-state.runtime.tsx";

export function createAttributionState(
  sent: () => unknown,
  message: Parameters<typeof watchSentMessage>[1],
  triggerId: () => string | undefined,
) {
  const gateway = useOptionalApplication()?.gateway;
  const [live, setLive] = createSignal<ReturnType<typeof watchSentMessage>>();
  const [automation, setAutomation] = createSignal<{ id: string; name: string }>();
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
          if (id && gateway) {
            const watcher = runtime.watchCronJobDefinition(
              gateway,
              id,
              ({ job }) =>
                setAutomation(job ? { id: job.id, name: job.displayName ?? job.name } : undefined),
              { reuseForChat: true },
            );
            stop = () => watcher.dispose();
            return;
          }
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
  return {
    live,
    automationName: () => (automation()?.id === triggerId() ? automation()?.name : undefined),
  };
}
