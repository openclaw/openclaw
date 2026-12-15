import { createMemo, lazy, Loading, Show } from "solid-js";
import { isCloudWorkerPlacementState } from "../../../../packages/gateway-protocol/src/schema/session-placement-state.ts";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { GuestWelcomeHandle } from "../../app/guest-welcome-handle.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { renderGuestWelcomeStatus } from "./components/chat-guest-welcome.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import { hasCappedChatInput } from "./input-history.ts";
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
  guestWelcome?: GuestWelcomeHandle;
};

export type ChatViewNoticesProps = {
  messages?: readonly unknown[];
  selectedSession?: GatewaySessionRow;
  diskSpace?: SessionPlacementDiskSpace;
  workerRuntimeInstall?: SessionPlacementWorkerRuntimeInstall;
  error?: string | null;
  errorDetail?: unknown;
  recallError?: { retry?: () => void; dismiss: () => void };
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
  const reserve = createMemo(
    () =>
      isCloudWorkerPlacementState(props.selectedSession?.placement?.state) ||
      hasCappedChatInput(props.messages),
  );
  const disk = () => props.diskSpace?.status;
  const low = () => disk() === "warning" || disk() === "critical";
  return (
    <div class={["chat-topbar-notices", { "chat-topbar-notices--reserved": reserve() }]}>
      <Show when={props.recallError}>
        {(notice) => (
          <InlineAlert
            tone="danger"
            action={
              <Show when={notice().retry}>
                <button
                  type="button"
                  class="btn btn--sm"
                  aria-label={t("chat.composer.retryRecall")}
                  onClick={() => notice().retry?.()}
                >
                  {t("common.retry")}
                </button>
              </Show>
            }
            onDismiss={() => notice().dismiss()}
            dismissLabel={t("chat.composer.cancelRecall")}
          >
            {t("chat.composer.recallUnavailable")}
          </InlineAlert>
        )}
      </Show>
      <Show when={props.error || low() || props.workerRuntimeInstall}>
        <ChatLazyBoundary
          renderError={(recover, stale) => (
            <InlineAlert
              tone={props.error || disk() === "critical" ? "danger" : low() ? "warning" : "info"}
              action={
                <button
                  type="button"
                  class="btn btn--sm"
                  aria-label={t(
                    stale ? "chat.composer.reloadNotices" : "chat.composer.retryNotices",
                  )}
                  onClick={recover}
                >
                  {t(stale ? "common.reload" : "common.retry")}
                </button>
              }
              onDismiss={props.error ? props.onDismissError : undefined}
              dismissLabel={t("chat.actions.dismissError")}
            >
              <Show when={props.error}>
                {(message) => <div>{formatUiExternalText(message()).split(/\r?\n/u, 1)[0]}</div>}
              </Show>
              {low() && (
                <div>
                  {t(
                    disk() === "critical"
                      ? "chat.diskSpace.criticalTitle"
                      : "chat.diskSpace.warningTitle",
                  )}
                </div>
              )}
              {props.workerRuntimeInstall && (
                <div>{t("chat.workerRuntimeInstall.installingTitle")}</div>
              )}
            </InlineAlert>
          )}
        >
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
