import { Show } from "solid-js";
import type { MenuControls } from "../../../components/solid/menu.tsx";
import type { chatPaneLayoutModel } from "./chat-header-layout-model.ts";
import { ChatPanelHeaderActions } from "./chat-header-panel-actions.tsx";

export function ChatPaneLayoutHeaderActions(props: {
  model: ReturnType<typeof chatPaneLayoutModel>;
  controls?: MenuControls;
  omitMain?: boolean;
  omitSide?: boolean;
}) {
  return (
    <>
      <Show when={!props.omitMain}>
        <ChatPanelHeaderActions controls={props.controls} headerLink={props.model.mainHeaderLink} />
      </Show>
      <Show when={!props.omitSide}>
        <ChatPanelHeaderActions controls={props.controls} headerLink={props.model.sideHeaderLink} />
      </Show>
    </>
  );
}
