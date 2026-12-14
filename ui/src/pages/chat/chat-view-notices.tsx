import { createMemo, lazy, Loading, Show } from "solid-js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import type { GuestWelcomeHandle } from "../../app/guest-welcome-handle.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import { formatWebUiIconErrorText } from "../../components/error-presentation.ts";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { formatUiErrorDetails, formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createToastDismissHandlers } from "../../lib/toast-dismiss-handlers.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { renderGuestWelcomeStatus } from "./components/chat-guest-welcome.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import type { ChatRunError } from "./run-lifecycle.ts";
import type { ParticipantApprovalNotice } from "./session-approval-projection.ts";
import type { ProviderPolicyNotice } from "./tool-stream-contract.ts";
import type { WorkspaceResultConflict } from "./workspace-conflict.ts";
import "../../styles/chat/conversation-notices.css";

const SessionApprovalNotice = lazy(() => import("./session-approval-notice.tsx"), {
  export: "SessionApprovalNotice",
});
const ChatProviderReviewNotice = lazy(() => import("./chat-provider-review-controller.tsx"), {
  export: "ChatProviderReviewNotice",
});
const loadChatNotices = () => import("./chat-view-notices-content.tsx");
const ChatTopbarNoticesContent = lazy(loadChatNotices, {
  export: "ChatTopbarNoticesContent",
});
const ChatComposerNoticesContent = lazy(loadChatNotices, {
  export: "ChatComposerNoticesContent",
});
const ChatPlacementStartupNotice = lazy(loadChatNotices, {
  export: "ChatPlacementStartupNotice",
});

export type ChatPlacementStartupNoticeProps = {
  placementStartup?: ApplicationPlacementStartupStatus | null;
  onRetrySessionPlacementStartup?: () => void;
  onDiscardSessionPlacementStartup?: () => void;
  guestWelcome?: GuestWelcomeHandle;
};

export type ChatViewNoticesProps = {
  diskSpace?: SessionPlacementDiskSpace;
  workerRuntimeInstall?: SessionPlacementWorkerRuntimeInstall;
  error?: string | null;
  errorDetail?: unknown;
  onDismissError?: () => void;
};

export type ChatComposerNoticesProps = ChatPlacementStartupNoticeProps & {
  sessionKey?: string;
  presented?: boolean;
  connected?: boolean;
  messages: readonly unknown[];
  providerPolicyNotice?: ProviderPolicyNotice | null;
  participantApproval?: ParticipantApprovalNotice | null;
  readProviderReview?: () => ChatProviderReviewOwner | undefined;
  runError?: ChatRunError | null;
  onRefresh?: () => void;
  onDismissWorkspaceConflict?: () => void;
  onDismissRunError?: () => void;
  workspaceConflict?: WorkspaceResultConflict | null;
};

function ChatRequestError(props: { error: string; detail?: unknown; onDismiss?: () => void }) {
  const message = createMemo(() => formatWebUiIconErrorText(props.error));
  const summary = createMemo(() => formatUiExternalText(message()).split(/\r?\n/u, 1)[0]);
  const detail = createMemo(() => {
    const value = props.detail ?? message();
    return formatUiErrorDetails(value).trim() === summary() ? undefined : value;
  });
  return (
    <InlineAlert
      class="chat-error"
      tone="danger"
      title={summary()}
      onDismiss={props.onDismiss}
      dismissLabel={t("chat.actions.dismissError")}
      tabindex={props.onDismiss ? -1 : undefined}
      {...createToastDismissHandlers(props)}
    >
      <ErrorDetails
        error={detail()}
        label={t("chat.errorDetails")}
        action={
          <CopyButton
            text={formatUiErrorDetails(props.detail ?? props.error)}
            idleLabel={t("chat.copyError")}
            bare
            iconFeedback
          />
        }
      />
    </InlineAlert>
  );
}

export function renderChatTopbarNotices(
  props: ChatViewNoticesProps & {
    detailsEnabled?: boolean;
    onGutterWheel?: (event: WheelEvent) => void;
  },
) {
  return (
    <div
      class={props.detailsEnabled ? "chat-topbar-notices chat-gutter-stack" : "chat-topbar-notices"}
      onWheel={(event) => props.onGutterWheel?.(event)}
    >
      <Show
        when={(props.diskSpace && props.diskSpace.status !== "ok") || props.workerRuntimeInstall}
      >
        <ChatLazyBoundary>
          <ChatTopbarNoticesContent {...props} />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.error}>
        {(error) => (
          <ChatRequestError
            error={error()}
            detail={props.errorDetail}
            onDismiss={props.onDismissError}
          />
        )}
      </Show>
    </div>
  );
}

export function renderChatComposerNotices(props: ChatComposerNoticesProps) {
  return (
    <>
      <Show when={props.readProviderReview?.()}>
        {(owner) => (
          <Loading>
            <ChatProviderReviewNotice owner={owner()} />
          </Loading>
        )}
      </Show>
      <Show when={props.runError || props.providerPolicyNotice || props.workspaceConflict}>
        <ChatLazyBoundary>
          <ChatComposerNoticesContent {...props} />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.placementStartup}>
        <ChatLazyBoundary>
          <ChatPlacementStartupNotice
            status={props.placementStartup}
            messages={props.messages}
            connected={props.connected}
            onRetry={props.onRetrySessionPlacementStartup}
            onDiscard={props.onDiscardSessionPlacementStartup}
          />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.guestWelcome} keyed>
        {(owner) => renderGuestWelcomeStatus(owner)}
      </Show>
      <Show when={props.participantApproval}>
        {(approval) => (
          <ChatLazyBoundary>
            <SessionApprovalNotice approval={approval()} />
          </ChatLazyBoundary>
        )}
      </Show>
    </>
  );
}
