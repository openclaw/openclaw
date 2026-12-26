import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { bootComposerElement, finishBootFrame } from "../../app/boot-composer.ts";
import { LoadingSkeleton } from "../../components/solid/loading-skeleton.tsx";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { peekPrewarmedChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { resetThreadPresentation } from "./components/chat-thread-interactions.ts";
import { ChatThread } from "./components/chat-thread-view.tsx";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import type { ChatRouteData } from "./route-loader.ts";
import { projectChatAvatarSources } from "./session-message-cache.ts";
import { subscribeSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";
import { resolveChatSnapshotScopeKey } from "./session-snapshot-key.ts";

const PREVIEW_PANE_ID = "saved-chat-preview";

export function SavedChatPreview(props: { data: Extract<ChatRouteData, { kind: "preview" }> }) {
  const application = useApplication();
  const gateway = projectGateway(application.gateway);
  const retired = createMemo<boolean>((previous) => {
    const { lastErrorAuthReason, client } = gateway.read().snapshot;
    const { cacheKey } = props.data;
    return (
      previous === true ||
      Boolean(lastErrorAuthReason) ||
      !cacheKey.startsWith(
        `${resolveChatSnapshotScopeKey({ settings: application.gateway.connection, client })}\u0000`,
      )
    );
  });
  const [retiredKey, setRetiredKey] = createSignal<string>();
  const transcript = createChatTranscript(() => PREVIEW_PANE_ID);
  onSettled(() => {
    const stopInvalidation = subscribeSnapshotInvalidation((event) => {
      const { cacheKey } = props.data;
      if (
        event.sessionKey === cacheKey ||
        (!event.sessionKey && (!event.scopePrefix || cacheKey.startsWith(event.scopePrefix)))
      ) {
        setRetiredKey(cacheKey);
      }
    });
    if (peekPrewarmedChatSnapshot()?.cacheKey !== props.data.cacheKey) {
      setRetiredKey(props.data.cacheKey);
    }
    const composer = bootComposerElement();
    const unqueue = () => composer?.removeAttribute("data-submit-queued");
    unqueue();
    const stopUnqueue = composer && listen(composer, "keydown", unqueue);
    transcript.start();
    transcript.update();
    finishBootFrame("transcript");
    return () => {
      stopInvalidation();
      stopUnqueue?.();
      transcript.dispose();
      resetThreadPresentation(PREVIEW_PANE_ID);
    };
  });
  return (
    <div class="lazy-view-state lazy-view-state--loading lazy-view-state--route" data-chat="">
      <LoadingSkeleton
        composer
        header={false}
        renderContent={() => (
          <Show when={!retired() && retiredKey() !== props.data.cacheKey}>
            <div class="chat saved-chat-preview" data-saved-chat-preview="">
              <ChatThread
                transcript={transcript}
                props={{
                  paneId: PREVIEW_PANE_ID,
                  sessionKey: props.data.sessionKey,
                  selectedSession: undefined,
                  sessions: null,
                  assistantName: "",
                  assistantAvatar: null,
                  loading: false,
                  restoring: true,
                  messages: props.data.snapshot.messages,
                  toolMessages: [],
                  streamSegments: [],
                  stream: null,
                  streamStartedAt: null,
                  queue: [],
                  showThinking: false,
                  showToolCalls: true,
                  announceTranscript: false,
                  transcriptMetadata: props.data.snapshot.transcriptMetadata,
                  senderAgentAvatars: projectChatAvatarSources(props.data.snapshot.avatarSources),
                  messageReactions: props.data.snapshot.messageReactions
                    ? new Map(Object.entries(props.data.snapshot.messageReactions))
                    : undefined,
                }}
              />
            </div>
          </Show>
        )}
      />
    </div>
  );
}
