import { createSignal, lazy } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";

const [readFailedReply, setFailedReply] =
  createSignal<typeof import("./components/chat-failed-reply.tsx")>();

export { readFailedReply };

export const ChatFailedReply = lazy(
  () =>
    retryControlUiImport(() => import("./components/chat-failed-reply.tsx")).then((module) => {
      setFailedReply(module);
      return module;
    }),
  { export: "ChatFailedReply" },
);
