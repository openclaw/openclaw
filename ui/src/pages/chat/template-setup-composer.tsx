import { createMemo, lazy, Show, type Element } from "solid-js";
import { hasBootDraft } from "../../app/boot-composer.ts";
import { BootComposer } from "../../components/solid/loading-skeleton.tsx";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import type { ChatProps } from "./chat-view-frame.ts";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";

const SetupCreationComposer = lazy(() => import("../new-session/creation-composer-render.tsx"), {
  export: "CreationComposer",
});

export function TemplateSetupComposer(props: { chat: ChatProps; children: Element }) {
  const application = useOptionalApplication();
  const creations =
    application &&
    projectSource(application.chatSubmissions, {
      read: (owner) => owner,
      subscribe: (owner, notify) => owner.subscribeCreate(notify),
      equality: "revision",
    });
  const composer = createMemo(() =>
    creations?.read().readSessionSetupComposer(props.chat.sessionKey),
  );
  const gateway = application && projectGateway(application.gateway);
  const writing = () =>
    props.chat.ownsRouteComposer?.() &&
    (!props.chat.connected || (gateway && gateway.read().snapshot.selfUser === undefined)) &&
    hasBootDraft();
  return (
    <Show when={composer()} keyed fallback={writing() ? <BootComposer /> : props.children}>
      {(owner) => (
        <Show when={props.chat.ownsComposer !== false}>
          <ChatLazyBoundary>
            <SetupCreationComposer
              composer={owner}
              mobileComposer={props.chat.mobileComposer}
              onOpenImage={(item) => props.chat.onOpenImage?.(item)}
            />
          </ChatLazyBoundary>
        </Show>
      )}
    </Show>
  );
}
