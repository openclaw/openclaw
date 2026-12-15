import { lazy, Loading, Show } from "solid-js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import type { GuestWelcomeHandle } from "../../app/guest-welcome-handle.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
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
const loadNotices = () => import("./chat-view-notices-content.tsx");
const ChatTopbarNoticesContent = lazy(loadNotices, {
  export: "ChatTopbarNoticesContent",
});
const ChatComposerNoticesContent = lazy(loadNotices, {
  export: "ChatComposerNoticesContent",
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
  onRetryError?: () => void;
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

export function renderChatTopbarNotices(props: ChatViewNoticesProps) {
  const disk = () => props.diskSpace?.status;
  const retry = () =>
    props.onRetryError ? (
      <button
        type="button"
        class="btn btn--sm chat-error__retry"
        aria-label={t("chat.composer.retryRecall")}
        onClick={() => props.onRetryError?.()}
      >
        {t("common.retry")}
      </button>
    ) : undefined;
  return (
    <div class="chat-topbar-notices">
      <Show when={props.error || props.workerRuntimeInstall || (disk() && disk() !== "ok")}>
        <ChatLazyBoundary
          hideError
          errorContent={
            <InlineAlert
              tone={props.error || disk() === "critical" ? "danger" : "warning"}
              action={retry()}
              onDismiss={props.error ? props.onDismissError : undefined}
              dismissLabel={t("chat.actions.dismissError")}
            >
              {props.error
                ? formatUiExternalText(props.error).split(/\r?\n/u, 1)[0]
                : disk() === "critical"
                  ? t("chat.diskSpace.criticalTitle")
                  : disk() === "warning"
                    ? t("chat.diskSpace.warningTitle")
                    : t("chat.workerRuntimeInstall.installingTitle")}
            </InlineAlert>
          }
        >
          <ChatTopbarNoticesContent {...props} errorAction={retry()} />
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
      <Show
        when={
          props.runError ||
          props.providerPolicyNotice ||
          props.workspaceConflict ||
          props.placementStartup
        }
      >
        <ChatLazyBoundary>
          <ChatComposerNoticesContent {...props} />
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
