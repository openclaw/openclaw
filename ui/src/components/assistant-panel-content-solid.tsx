import { createMemo } from "solid-js";
import type { RouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { projectSource } from "../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import {
  buildHomeWorkContext,
  subscribeChatWorkContext,
  type ChatWorkContext,
} from "../pages/chat/chat-work-context.ts";
import type { JSX as SolidJSX } from "../types/solid-elements.d.ts";
import { HomeSession } from "./home-session-solid.tsx";
import "../styles/assistant-panel-content.css";

type Props = {
  active: boolean;
  destination: "home" | "session";
  sessionKey: string;
  agentId: string;
  sessionContext?: ChatWorkContext;
  context?: ApplicationContext;
  pageRouteId: RouteId;
  pageSessionKey: string;
  pageAgentId: string;
};

export const AssistantPanelContent = defineSolidBridge<Props>(
  "openclaw-assistant-panel-content",
  (props): SolidJSX.Element => {
    const projection = createMemo(() =>
      projectSource(
        { context: props.context },
        {
          read: (source) => source,
          subscribe: (source, notify) => {
            const stops = [
              source.context && subscribeChatWorkContext(source.context, notify),
              source.context?.sessions.subscribe(notify),
              source.context?.agents.subscribe(notify),
              source.context?.gateway.subscribe(notify),
            ];
            return () => stops.forEach((stop) => stop?.());
          },
          equality: "revision",
        },
      ),
    );
    const workContext = createMemo(() => {
      const current = projection().read().context;
      return (
        current &&
        buildHomeWorkContext(current, props.pageRouteId, props.pageSessionKey, props.pageAgentId)
      );
    });
    return (
      <>
        {props.active && (
          <HomeSession
            sessionKey={props.sessionKey}
            agentId={props.agentId}
            homeDock={props.destination === "home"}
            workContext={workContext()}
            workContextAttachment={props.sessionContext}
          />
        )}
      </>
    );
  },
  {
    properties: {
      active: { default: false, type: Boolean },
      destination: { default: "home", reflect: true },
      sessionKey: { default: "" },
      agentId: { default: "" },
      sessionContext: { default: undefined, attribute: false },
      context: { default: undefined, attribute: false },
      pageRouteId: { default: "chat" },
      pageSessionKey: { default: "" },
      pageAgentId: { default: "" },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-assistant-panel-content": SolidBridgeElement<Props>;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    type AssistantElementAttributes<Tag extends keyof HTMLElementTagNameMap> = HTMLAttributes<
      HTMLElementTagNameMap[Tag]
    > &
      Properties<HTMLElementTagNameMap[Tag]>;

    interface IntrinsicElements {
      "openclaw-assistant-panel-content": AssistantElementAttributes<"openclaw-assistant-panel-content"> & {
        "prop:sessionContext"?: Props["sessionContext"];
        "prop:context"?: Props["context"];
      };
    }
  }
}
