import { Loading, Show, lazy } from "solid-js";
import type { SideChatSwitcher as SideChatSwitcherModel } from "../side-chats.ts";

const Switcher = lazy(() => import("./side-chat-switcher.tsx"), { export: "SideChatSwitcher" });

export function SideChatSwitcher(props: {
  model?: SideChatSwitcherModel | null;
  mobile?: boolean;
}) {
  return (
    <Show when={props.model}>
      <Loading fallback={null}>
        <Switcher model={props.model} mobile={props.mobile} />
      </Loading>
    </Show>
  );
}
