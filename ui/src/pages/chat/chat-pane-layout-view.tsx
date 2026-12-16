import { Dynamic, type JSX as SolidJSX } from "@solidjs/web";
import { createSignal, lazy, Show } from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ImageLightboxItemView } from "../../components/image-lightbox.tsx";
import type { ImageLightboxItem } from "../../components/image-lightbox.types.ts";
import { SessionBackgroundView } from "../../components/session-background-view.tsx";
import type { PresentationValue } from "../../lib/presentation.ts";
import type { ChatBoardResetConfirmationProps } from "./chat-board-reset-confirmation.tsx";
import "./chat-pane-header-presence.css";
import { usePanePresentation } from "./chat-pane-presentation.ts";
import { SidebarRegionView } from "./chat-pane-sidebar-view.tsx";
import type { SubagentReaderHeader } from "./chat-subagent-reader-header.tsx";
import { renderChatTopbarNotices } from "./chat-view-notices.tsx";
import { ChatView, type ChatProps } from "./chat-view.tsx";
import type { ComposerQuestions } from "./components/chat-composer-questions.ts";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import { PaneHeaderView } from "./components/chat-pane-header.tsx";
import type { ChatPaneHeaderPresentation } from "./components/chat-pane-header.types.ts";
import type { SidebarRegionViewProps } from "./components/chat-sidebar-region-types.ts";
// Keep these styles in cascade order without making the child reader eager.
import "../../styles/session-panel-rail.css";
import "./components/chat-subagents-working.css";
import "./components/chat-subagents-panel-desktop.css";
import "./components/chat-subagents-mobile.css";
import { isSidebarSlotVisible } from "./sidebar-layout.ts";

const ChatBoardResetConfirmation = lazy(() => import("./chat-board-reset-confirmation.tsx"), {
  export: "ChatBoardResetConfirmation",
});

function PaneHeaderContent(props: {
  header: ChatPaneHeaderPresentation;
  notice?: Parameters<typeof renderChatTopbarNotices>[0];
  sessionKey: string;
  agentId: string;
  presentation: PresentationValue;
}) {
  const presented = usePanePresentation(() => props.presentation);
  return (
    <>
      <PaneHeaderView {...props.header} />
      {props.notice ? renderChatTopbarNotices(props.notice) : undefined}
      <openclaw-plugin-contributions
        prop:kind="session-header"
        prop:sessionKey={props.sessionKey}
        prop:agentId={props.agentId}
        prop:presented={presented()}
      />
    </>
  );
}

export type PaneLayoutData = {
  region: SidebarRegionViewProps;
  header: Parameters<typeof PaneHeaderContent>[0] | null;
  subagentHeader:
    | ({ component: typeof SubagentReaderHeader } & Parameters<typeof SubagentReaderHeader>[0])
    | null;
  primary: { chat: ChatProps; application: ApplicationContext };
  background: Parameters<typeof SessionBackgroundView>[0];
  overlays: {
    presentation: PresentationValue;
    image: ImageLightboxItem | null;
    onCloseImage: () => void;
    reset: ChatBoardResetConfirmationProps | null;
  };
};

function PaneContent(props: {
  data: PaneLayoutData;
  sessionChat?: ChatProps;
  questions: ComposerQuestions;
}) {
  const presented = usePanePresentation(() => props.data.overlays.presentation);
  // A restored tool-only layout needs no conversation root until first revealed.
  // Once mounted, keep its composer and transcript DOM through later panel changes.
  const [conversationMounted] = createSignal(
    (previous = false) =>
      previous || (presented() && isSidebarSlotVisible(props.data.region.layout, "conversation")),
  );
  const header = (
    <Show
      when={props.data.subagentHeader}
      fallback={
        <Show when={props.data.header}>{(value) => <PaneHeaderContent {...value()} />}</Show>
      }
    >
      {(value) => <Dynamic {...value()} />}
    </Show>
  );
  const primary = (
    <Show when={conversationMounted()}>
      <div class="chat-pane-primary-column">
        <ChatView
          props={props.data.primary.chat}
          sessionChat={props.sessionChat}
          application={props.data.primary.application}
          questions={props.questions}
        />
      </div>
    </Show>
  );
  const background = (
    <Show when={conversationMounted()}>
      <SessionBackgroundView {...props.data.background} />
    </Show>
  );
  return (
    <>
      <SidebarRegionView
        {...props.data.region}
        header={header}
        primary={primary}
        background={background}
      />
      <Show when={presented()}>
        <ImageLightboxItemView
          item={props.data.overlays.image}
          onClose={() => props.data.overlays.onCloseImage()}
        />
        <Show when={props.data.overlays.reset}>
          {(reset) => (
            <ChatLazyBoundary onClose={() => reset().onResolve(false)}>
              <ChatBoardResetConfirmation {...reset()} />
            </ChatLazyBoundary>
          )}
        </Show>
      </Show>
    </>
  );
}

export function PaneLayout(props: {
  layout: PaneLayoutData | null;
  sessionChat?: ChatProps;
  questions: ComposerQuestions;
}): SolidJSX.Element {
  return (
    <Show
      when={props.layout}
      fallback={<main class="app-shell app-shell--booting" aria-busy="true" />}
    >
      {(layout) => (
        <Show
          when={layout().subagentHeader}
          fallback={
            <PaneContent
              data={layout()}
              sessionChat={props.sessionChat}
              questions={props.questions}
            />
          }
        >
          <section class="chat-subagent-detail">
            <PaneContent
              data={layout()}
              sessionChat={props.sessionChat}
              questions={props.questions}
            />
          </section>
        </Show>
      )}
    </Show>
  );
}
