import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import { finishBootFrame } from "../../app/boot-composer.ts";
import { LoadingSkeleton } from "../../components/solid/loading-skeleton.tsx";
import { resetChatThreadState } from "./chat-thread.ts";
import { ChatThread } from "./components/chat-thread-view.tsx";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import type { ChatRouteData } from "./route-loader.ts";
import { projectChatAvatarSources } from "./session-message-cache.ts";
import { subscribeSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";

const PREVIEW_PANE_ID = "saved-chat-preview";

export function SavedChatPreview(props: { data: Extract<ChatRouteData, { kind: "preview" }> }) {
  const { cacheKey, sessionKey, snapshot } = props.data;
  const [retired, setRetired] = createSignal(false);
  const transcript = createChatTranscript(() => PREVIEW_PANE_ID);
  onCleanup(
    subscribeSnapshotInvalidation((event) => {
      if (
        event.sessionKey === cacheKey ||
        (!event.sessionKey && (!event.scopePrefix || cacheKey.startsWith(event.scopePrefix)))
      ) {
        setRetired(true);
      }
    }),
  );
  onSettled(() => {
    transcript.start();
    transcript.update();
    finishBootFrame("transcript");
    return () => {
      transcript.dispose();
      resetChatThreadState(PREVIEW_PANE_ID);
    };
  });
  return (
    <div class="lazy-view-state lazy-view-state--loading lazy-view-state--route" data-chat="">
      <LoadingSkeleton
        composer
        header={false}
        renderContent={() => (
          <Show when={!retired()}>
            <div class="chat saved-chat-preview" data-saved-chat-preview="">
              <ChatThread
                transcript={transcript}
                props={{
                  paneId: PREVIEW_PANE_ID,
                  sessionKey,
                  selectedSession: undefined,
                  sessions: null,
                  loading: false,
                  restoring: true,
                  messages: snapshot.messages,
                  toolMessages: [],
                  streamSegments: [],
                  stream: null,
                  streamStartedAt: null,
                  queue: [],
                  showThinking: false,
                  showToolCalls: true,
                  announceTranscript: false,
                  transcriptMetadata: snapshot.transcriptMetadata,
                  senderAgentAvatars: projectChatAvatarSources(snapshot.avatarSources),
                  messageReactions: snapshot.messageReactions
                    ? new Map(Object.entries(snapshot.messageReactions))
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
