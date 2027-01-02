import { lazy, Show } from "solid-js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import type { GuestWelcomeHandle } from "../../app/guest-welcome-handle.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import type { ChatRunError } from "../../lib/chat/chat-types.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { renderGuestWelcomeStatus } from "./components/chat-guest-welcome.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import type { ParticipantApprovalNotice } from "./session-approval-projection.ts";
import { isProviderPolicyError, type ProviderPolicyNotice } from "./tool-stream-contract.ts";
import type { WorkspaceResultConflict } from "./workspace-conflict.ts";
import "../../styles/chat/conversation-notices.css";

registerEnglishCatalog(registerChatSessionEnglish);

const loadNotices = () => import("./chat-view-notices-content.tsx");
const ChatTopbarNoticesContent = lazy(loadNotices, {
  export: "ChatTopbarNoticesContent",
});
const ChatConversationNoticesContent = lazy(loadNotices, {
  export: "ChatConversationNoticesContent",
});
const ChatComposerProgressNotices = lazy(loadNotices, {
  export: "ChatComposerProgressNotices",
});

export const ChatUsageLimitDialog = lazy(() => import("./chatgpt-usage-limit.tsx"), {
  export: "ChatGPTUsageLimit",
});
export type ChatPlacementStartupNoticeProps = {
  placementStartup?: ApplicationPlacementStartupStatus | null;
  onRetrySessionPlacementStartup?: () => void;
  onDiscardSessionPlacementStartup?: () => void;
  guestWelcome?: GuestWelcomeHandle;
  onNewSideChat?: () => void;
};

export type ChatRewindNotice =
  | { status: "pending" }
  | { status: "released"; onDismiss: () => void }
  | { status: "kept"; onAddToDraft: () => void; onDismiss: () => void };

export type ChatViewNoticesProps = {
  diskSpace?: SessionPlacementDiskSpace;
  workerRuntimeInstall?: SessionPlacementWorkerRuntimeInstall;
  error?: string | null;
  errorDetail?: unknown;
  rewindNotice?: ChatRewindNotice;
  onDismissError?: () => void;
};

export type ChatComposerNoticesProps = ChatPlacementStartupNoticeProps & {
  connected?: boolean;
  messages: readonly unknown[];
  providerPolicyNotice?: ProviderPolicyNotice | null;
  participantApproval?: ParticipantApprovalNotice | null;
  readProviderReview?: () => ChatProviderReviewOwner | undefined;
  onDismissWorkspaceConflict?: () => void;
  workspaceConflict?: WorkspaceResultConflict | null;
};

export type ChatConversationNoticesContentProps = Partial<ChatComposerNoticesProps> & {
  disabledBanner?: import("./components/chat-composer-types.ts").ChatComposerDisabledBanner;
  runError?: ChatRunError | null;
};

export function chatGptUsageLimitKind(error: ChatRunError | null | undefined) {
  switch (error?.kind) {
    case "chatgpt_business_usage_limit":
      return "business";
    case "chatgpt_consumer_usage_limit":
      return "consumer";
    default:
      return undefined;
  }
}

export function renderChatConversationNotices(
  props: ChatComposerNoticesProps &
    ChatConversationNoticesContentProps & { pendingInputError?: string | null },
) {
  const hasDeferredNotice = () =>
    props.readProviderReview?.() ||
    isProviderPolicyError(props.providerPolicyNotice) ||
    props.workspaceConflict ||
    props.placementStartup?.phase === "failed" ||
    (props.disabledBanner?.kind === "conversation" &&
      props.disabledBanner.presentation !== "hidden");
  return (
    <Show when={props.pendingInputError || hasDeferredNotice()}>
      <div class="chat-conversation-notices">
        <Show when={props.pendingInputError}>
          {(error) => (
            <div class="chat-pending-inputs" role="status">
              {error()}
            </div>
          )}
        </Show>
        <Show when={hasDeferredNotice()}>
          <ChatLazyBoundary>
            <ChatConversationNoticesContent {...props} />
          </ChatLazyBoundary>
        </Show>
      </div>
    </Show>
  );
}

export function renderChatTopbarNotices(props: ChatViewNoticesProps) {
  return (
    <div class="chat-topbar-notices">
      <Show
        when={
          (props.diskSpace && props.diskSpace.status !== "ok") ||
          props.workerRuntimeInstall ||
          props.error ||
          props.rewindNotice
        }
      >
        <ChatLazyBoundary>
          <ChatTopbarNoticesContent {...props} />
        </ChatLazyBoundary>
      </Show>
    </div>
  );
}

export function renderChatComposerNotices(props: ChatComposerNoticesProps) {
  return (
    <>
      <Show
        when={
          (props.providerPolicyNotice && !isProviderPolicyError(props.providerPolicyNotice)) ||
          (props.placementStartup && props.placementStartup.phase !== "failed") ||
          props.participantApproval
        }
      >
        <ChatLazyBoundary>
          <ChatComposerProgressNotices {...props} />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.guestWelcome} keyed>
        {(owner) => renderGuestWelcomeStatus(owner)}
      </Show>
      <Show when={props.onNewSideChat}>
        <div class="session-menu__description" role="note">
          {t("chat.sessionHeader.sideChatBehind")}{" "}
          <button
            type="button"
            class="btn btn--ghost btn--xs"
            onClick={() => props.onNewSideChat?.()}
          >
            {t("chat.sessionHeader.sideChatStartNew")}
          </button>
        </div>
      </Show>
    </>
  );
}
