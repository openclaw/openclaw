import { createSignal, onSettled } from "solid-js";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import type { readSentTo } from "../../../lib/chat/sent-session-messages.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import type { watchSentMessage } from "./chat-sent-state.runtime.ts";

export function createSentState(sent: () => ReturnType<typeof readSentTo>) {
  const gateway = useOptionalApplication()?.gateway;
  const [live, setLive] = createSignal<ReturnType<typeof watchSentMessage>>();
  onSettled(() => {
    if (!sent()) {
      return undefined;
    }
    let disposed = false;
    let stop: (() => void) | undefined;
    void retryControlUiImport(() => import("./chat-sent-state.runtime.ts")).then(
      (runtime) => {
        if (!disposed) {
          const watched = runtime.watchSentMessage(gateway, sent);
          stop = watched.stop;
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
    state: () => live()?.state() ?? sent()?.state,
    canResend: () => live()?.canResend() ?? false,
    resend: () => live()?.resend(),
  };
}
