import { createMemo, createSignal, onSettled, Show } from "solid-js";
import {
  bootComposerElement,
  finishBootFrame,
  ROUTE_TRANSCRIPT_DRAWN_EVENT,
} from "../../app/boot-composer.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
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
const HANDOVER_LIMIT_MS = 2000;

function signedIn(snapshot: ApplicationGatewaySnapshot) {
  return (
    snapshot.phase === "connected" &&
    !snapshot.accessLost &&
    !snapshot.lastErrorAuthReason &&
    snapshot.client?.recoveryScopeReady &&
    !snapshot.client.offlineRecoveryRetired &&
    Boolean(snapshot.client.recoveryScope) &&
    snapshot.client.recoveryScope === snapshot.hello?.auth?.recoveryScope
  );
}

export function holdUntilChatDrawn(root: HTMLElement, { router, gateway }: ApplicationContext) {
  const rect = root.getBoundingClientRect();
  const copy = root.cloneNode(true);
  if (!(copy instanceof HTMLElement)) {
    return;
  }
  const originals = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const copies = document.createTreeWalker(copy, NodeFilter.SHOW_ELEMENT);
  const scrolled: Array<[Element, Element]> = [];
  while (true) {
    const original = originals.nextNode();
    const twin = copies.nextNode();
    if (!(original instanceof Element && twin instanceof Element)) {
      break;
    }
    if (original.scrollTop || original.scrollLeft) {
      scrolled.push([original, twin]);
    }
    if (original instanceof HTMLTextAreaElement && twin instanceof HTMLTextAreaElement) {
      twin.removeAttribute("id");
      twin.value = original.value;
    }
  }
  for (const log of copy.getElementsByClassName("chat-thread")) {
    log.removeAttribute("role");
  }
  for (const preview of copy.getElementsByClassName("saved-chat-preview")) {
    preview.removeAttribute("data-saved-chat-preview");
  }
  copy.removeAttribute("data-chat");
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  Object.assign(copy.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    zIndex: "5",
    pointerEvents: "none",
    background: getComputedStyle(document.body).backgroundColor,
  });
  document.body.append(copy);
  for (const [original, twin] of scrolled) {
    twin.scrollTop = original.scrollTop;
    twin.scrollLeft = original.scrollLeft;
  }
  const release = () => {
    stopDrawn();
    stopRoute();
    stopGateway();
    clearTimeout(limit);
    copy.remove();
  };
  const stopDrawn = listen(document, ROUTE_TRANSCRIPT_DRAWN_EVENT, release);
  const destination = router.getState().matches[0]?.data;
  const stopRoute = router.subscribe(({ matches }) => {
    if (matches[0]?.data !== destination) {
      release();
    }
  });
  const { hello } = gateway.snapshot;
  const stopGateway = gateway.subscribe((snapshot) => {
    if (!signedIn(snapshot) || snapshot.hello !== hello) {
      release();
    }
  });
  const limit = setTimeout(release, HANDOVER_LIMIT_MS);
}

export function SavedChatPreview(props: { data: Extract<ChatRouteData, { kind: "preview" }> }) {
  const application = useApplication();
  const gateway = projectGateway(application.gateway);
  const sameAccount = (client: ApplicationGatewaySnapshot["client"]) =>
    props.data.cacheKey.startsWith(
      `${resolveChatSnapshotScopeKey({ settings: application.gateway.connection, client })}\u0000`,
    );
  const retired = createMemo<boolean>((previous) => {
    const { lastErrorAuthReason, client } = gateway.read().snapshot;
    return previous === true || Boolean(lastErrorAuthReason) || !sameAccount(client);
  });
  const [retiredKey, setRetiredKey] = createSignal<string>();
  const transcript = createChatTranscript(() => PREVIEW_PANE_ID);
  let root: HTMLDivElement | undefined;
  let shown: HTMLDivElement | undefined;
  onSettled(() => {
    let savedChatsCleared = false;
    const clear = (cacheKey: string) => {
      savedChatsCleared = true;
      setRetiredKey(cacheKey);
    };
    const stopInvalidation = subscribeSnapshotInvalidation((event) => {
      const { cacheKey } = props.data;
      if (
        event.sessionKey === cacheKey ||
        (!event.sessionKey && (!event.scopePrefix || cacheKey.startsWith(event.scopePrefix)))
      ) {
        if (event.sessionKey) {
          setRetiredKey(cacheKey);
        } else {
          clear(cacheKey);
        }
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
    finishBootFrame("transcript");
    return () => {
      stopInvalidation();
      stopUnqueue?.();
      const kept = !savedChatsCleared && sameAccount(application.gateway.snapshot.client);
      if (composer && !kept) {
        composer.value = "";
        unqueue();
      }
      // SAFETY: Chat and Dashboard matches carry this route's ChatRouteData.
      const next = application.router.getState().matches[0]?.data as ChatRouteData | undefined;
      if (
        kept &&
        signedIn(application.gateway.snapshot) &&
        root &&
        shown?.isConnected &&
        next?.kind === "session" &&
        next.sessionKey === props.data.sessionKey
      ) {
        holdUntilChatDrawn(root, application);
      }
      transcript.dispose();
      resetThreadPresentation(PREVIEW_PANE_ID);
    };
  });
  return (
    <div
      ref={(element) => (root = element)}
      class="lazy-view-state lazy-view-state--loading lazy-view-state--route"
      data-chat=""
    >
      <LoadingSkeleton
        composer
        header={false}
        renderContent={() => (
          <Show
            when={
              !retired() &&
              signedIn(gateway.read().snapshot) &&
              retiredKey() !== props.data.cacheKey
            }
          >
            <div
              ref={(element) => {
                shown = element;
                requestAnimationFrame(() => {
                  if (element.isConnected) {
                    transcript.update();
                  }
                });
              }}
              class="chat saved-chat-preview"
              data-saved-chat-preview=""
            >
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
