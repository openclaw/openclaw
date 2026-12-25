import { lazy } from "solid-js";

export const ChatComposerContextPanel = lazy(() => import("./chat-composer-context-panel.tsx"), {
  export: "ChatComposerContextPanel",
});
