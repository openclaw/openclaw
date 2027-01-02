import { createMemo, lazy, Show, untrack } from "solid-js";
import { focusComposerInput } from "../../../lib/composer-input.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ChatQueue = lazy(() => import("./chat-composer-queue.tsx"), {
  export: "renderChatQueueSolid",
});
const ComposerProgressCard = lazy(() => import("./chat-composer-progress-card.tsx"), {
  export: "ComposerProgressCard",
});

export function ComposerQueue(view: { composer: ChatComposerProps }) {
  const canAct = () =>
    view.composer.connected && view.composer.canSend && !view.composer.submitDisabledReason;
  const recovering = () =>
    view.composer.connected &&
    view.composer.queue.length > 0 &&
    view.composer.gatewayClient?.recoveryScopeReady === false;
  return (
    <fieldset class="chat-queue-live" aria-live="polite" disabled={recovering()}>
      <Show
        when={
          view.composer.queue.length ||
          view.composer.displayQueue?.length ||
          view.composer.queuedEdit?.source
        }
      >
        <ChatLazyBoundary>
          <ChatQueue
            queue={view.composer.queue}
            displayQueue={view.composer.displayQueue}
            connected={view.composer.connected}
            offline={view.composer.offline}
            canRemoveServerQueued={canAct()}
            onQueueRetry={canAct() ? view.composer.onQueueRetry : undefined}
            onQueueSteer={view.composer.onQueueSteer}
            onSteerNow={view.composer.onSteerNow}
            availability={view.composer}
            onQueueMove={view.composer.onQueueMove}
            pausedQueueIds={view.composer.pausedQueueIds}
            onQueueResume={view.composer.onQueueResume}
            onQueueClear={view.composer.onQueueClear}
            queuedEdit={view.composer.queuedEdit}
            sendShortcut={view.composer.sendShortcut}
            onQueueRemove={view.composer.onQueueRemove}
            onQueueCopy={view.composer.onQueueCopy}
          />
        </ChatLazyBoundary>
      </Show>
    </fieldset>
  );
}

export function ComposerInputScope(props: { children: import("@solidjs/web").JSX.Element }) {
  const initialChildren = untrack(() => props.children);
  return initialChildren;
}

export function ComposerProgress(view: { composer: ChatComposerProps; shown: boolean }) {
  const visibility = createMemo(() =>
    projectPresentation(view.composer.progressCardVisibility ?? true),
  );
  const presented = () => visibility().read();
  return (
    <Show
      when={presented() && Boolean(view.composer.progressCard)}
      fallback={
        presented() && view.composer.progressCardInitialLoading ? (
          <div
            class="agent-chat__progress-float agent-chat__progress-float--loading"
            hidden={!view.shown}
            aria-hidden="true"
          />
        ) : undefined
      }
    >
      <div class="agent-chat__progress-float" hidden={!view.shown}>
        <ChatLazyBoundary>
          <ComposerProgressCard composer={view.composer} shown={view.shown} />
        </ChatLazyBoundary>
      </div>
    </Show>
  );
}

const InviteAccess = lazy(() => import("./chat-invite-access.tsx"), { export: "ChatInviteAccess" });
export function ComposerInviteAccess(view: {
  composer: ChatComposerProps;
  context: ReturnType<typeof createChatComposerContext>;
}) {
  return (
    <Show
      when={
        view.composer.mentionDirectory?.inviteAccessAvailable &&
        view.composer.mentions?.some((mention) => mention.access !== undefined)
      }
    >
      <ChatLazyBoundary>
        <InviteAccess
          text={view.context.visibleDraft}
          mentions={view.composer.mentions ?? []}
          options={view.context.state.mentionMenu.selectedInviteOptions}
          onChange={(mentions) => {
            view.context.mentionMenuHost.commitDraft(view.context.visibleDraft, mentions);
            focusComposerInput(view.context.mentionMenuHost.getTextarea(), { preventScroll: true });
          }}
        />
      </ChatLazyBoundary>
    </Show>
  );
}
