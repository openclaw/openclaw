import { lazy } from "solid-js";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";

export const RealtimeTalkConversation = lazy(
  () => retryControlUiImport(() => import("./chat-realtime-controls.tsx")),
  { export: "RealtimeTalkConversation" },
);
