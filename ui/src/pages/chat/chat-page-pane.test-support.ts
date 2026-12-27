import { spread } from "@solidjs/web";
import { onCleanup } from "solid-js";
import { registerChatPane } from "./chat-pane-elements.ts";

export function mockChatPagePane(props: Record<string, unknown>): HTMLElement {
  const host = document.createElement("openclaw-chat-pane");
  onCleanup(registerChatPane(host));
  const bindings = Object.fromEntries(
    Object.keys(props).map((key) => [
      ["class", "inert", "children"].includes(key) ||
      key.startsWith("aria-") ||
      key.startsWith("data-")
        ? key
        : `prop:${key}`,
      { enumerable: true, get: () => props[key] },
    ]),
  );
  spread(host, Object.defineProperties({}, bindings), true);
  return host;
}
