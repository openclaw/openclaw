import { createMemo, lazy, Loading, onSettled, Show } from "solid-js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import type { GuestWelcomeHandle } from "../../app/guest-welcome-handle.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { cancelStaleChunkRecovery } from "../../app/stale-chunk-reload.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import { formatUiErrorDetails, formatUiExternalText } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createToastDismissHandlers } from "../../lib/toast-dismiss-handlers.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { renderGuestWelcomeStatus } from "./components/chat-guest-welcome.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import type { ChatRunError } from "./run-lifecycle.ts";
import type { ParticipantApprovalNotice } from "./session-approval-projection.ts";
import type { ProviderPolicyNotice } from "./tool-stream-contract.ts";
import type { WorkspaceResultConflict } from "./workspace-conflict.ts";
import "../../styles/chat/conversation-notices.css";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

const SessionApprovalNotice = lazy(() => import("./session-approval-notice.tsx"), {
  export: "SessionApprovalNotice",
});
const ChatProviderReviewNotice = lazy(() => import("./chat-provider-review-controller.tsx"), {
  export: "ChatProviderReviewNotice",
});
const ChatTopbarNoticesContent = lazy(() => import("./chat-view-notices-content.tsx"), {
  export: "ChatTopbarNoticesContent",
});
const ChatComposerNoticesContent = lazy(() => import("./chat-view-notices-content.tsx"), {
  export: "ChatComposerNoticesContent",
});
const ChatPlacementStartupNotice = lazy(() => import("./chat-view-notices-content.tsx"), {
  export: "ChatPlacementStartupNotice",
});

export type ChatPlacementStartupNoticeProps = {
  placementStartup?: ApplicationPlacementStartupStatus | null;
  onRetrySessionPlacementStartup?: () => void;
  onDiscardSessionPlacementStartup?: () => void;
  /** App-wide guest welcome setup, shown beside the composer of the route's chat. */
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
  // Resolve after the first pane frame prepares the Solid owner's permission facts.
  readProviderReview?: () => ChatProviderReviewOwner | undefined;
  runError?: ChatRunError | null;
  onRefresh?: () => void;
  onDismissWorkspaceConflict?: () => void;
  onDismissRunError?: () => void;
  workspaceConflict?: WorkspaceResultConflict | null;
};

export function renderChatTopbarNotices(props: ChatViewNoticesProps) {
  function renderNoticeLoadError(error: () => unknown, stale: () => boolean, retry: () => void) {
    onSettled(() => () => {
      if (stale()) {
        cancelStaleChunkRecovery();
      }
    });
    const summary = createMemo(() => formatUiExternalText(props.error).split(/\r?\n/u, 1)[0]);
    const dismissal = {
      get onDismiss() {
        return summary() ? props.onDismissError : undefined;
      },
    };
    return (
      <InlineAlert
        tone={stale() ? "warning" : "danger"}
        role="alert"
        title={summary() || (stale() ? t("chat.recovery.noticeLoadFailed") : undefined)}
        onDismiss={dismissal.onDismiss}
        dismissLabel={t("chat.actions.dismissError")}
        tabindex={dismissal.onDismiss ? -1 : undefined}
        {...createToastDismissHandlers(dismissal)}
        action={
          <button
            class="btn btn--sm"
            type="button"
            aria-label={stale() ? undefined : t("chat.recovery.noticeRetry")}
            onClick={retry}
          >
            {stale() ? t("common.reload") : t("common.retry")}
          </button>
        }
      >
        <span>
          {stale() ? t("chat.recovery.noticeReload") : t("chat.recovery.noticeLoadFailed")}
        </span>
        <ErrorDetails
          error={error()}
          label={t("chat.errorDetails")}
          action={
            <CopyButton
              text={formatUiErrorDetails(error())}
              idleLabel={t("chat.copyError")}
              bare
              iconFeedback
            />
          }
        />
      </InlineAlert>
    );
  }

  return (
    <div class="chat-topbar-notices">
      <Show
        when={
          (props.diskSpace && props.diskSpace.status !== "ok") ||
          props.workerRuntimeInstall ||
          props.error
        }
      >
        <ChatLazyBoundary renderError={renderNoticeLoadError}>
          <ChatTopbarNoticesContent {...props} />
        </ChatLazyBoundary>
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
