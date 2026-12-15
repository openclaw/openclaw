import { createMemo, lazy, Loading, Show } from "solid-js";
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
  const reserve = createMemo(() => hasCappedChatInput(props.messages));
  const disk = () => props.diskSpace?.status;
  const placement = () => props.selectedSession?.placement?.state;
  const low = () => disk() === "warning" || disk() === "critical";
  const error = () => (props.onRetryError ? undefined : props.error);
  return (
    <div
      class={[
        "chat-topbar-notices",
        {
          "chat-topbar-notices--recall": reserve(),
          "chat-topbar-notices--worker":
            placement() === "active" || placement() === "provisioning",
        },
      ]}
    >
      <Show when={error() || low() || props.workerRuntimeInstall}>
        <ChatLazyBoundary
          renderError={(recover, stale) => (
            <InlineAlert
              tone={error() || disk() === "critical" ? "danger" : low() ? "warning" : "info"}
              action={
                <button type="button" class="btn btn--sm" onClick={recover}>
                  {t(stale ? "common.reload" : "common.retry")}
                </button>
              }
              onDismiss={error() ? props.onDismissError : undefined}
              dismissLabel={t("chat.actions.dismissError")}
            >
              <Show when={error()}>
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
          <ChatTopbarNoticesContent {...props} error={error()} />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.onRetryError && props.error}>
        <InlineAlert
          tone="danger"
          class="chat-request-error"
          action={
            <button
              type="button"
              class="btn btn--sm chat-error__retry"
              aria-label={t("chat.composer.retryRecall")}
              onClick={() => props.onRetryError?.()}
            >
              {t("common.retry")}
            </button>
          }
          onDismiss={props.onDismissError}
          dismissLabel={t("chat.actions.dismissError")}
        >
          {props.error}
        </InlineAlert>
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
