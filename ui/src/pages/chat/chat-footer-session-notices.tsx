import { lazy, Show, useContext } from "solid-js";
import { PanelLoadingSkeleton } from "../../components/solid/panel-loading-skeleton.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import type { GitHubPublicationView } from "../../lib/sessions/github-publication-owner.ts";
import { scopedSessionArtifactKey } from "../../lib/sessions/session-key.ts";
import { ContentPresentation } from "../../lib/solid/presentation.ts";
import type { ChatViewInput } from "./chat-view.tsx";
import { ChatImportBoundary } from "./components/chat-import-boundary.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import type { ChatPullRequestsProps } from "./components/chat-pull-request-shared.tsx";

const ExecApprovalCard = lazy(() => import("../../components/exec-approval-card-solid.tsx"), {
  export: "ExecApprovalCard",
});
const ChatPullRequestsContent = lazy(() => import("./components/chat-pull-requests-content.tsx"), {
  export: "ChatPullRequestsContent",
});
const ChatPublicationConfirmations = lazy(
  () => import("./components/chat-publication-confirmations.tsx"),
  { export: "ChatPublicationConfirmations" },
);
const ChatSessionSuggestions = lazy(
  () => import("./components/chat-session-suggestions.solid.tsx"),
  {
    export: "ChatSessionSuggestions",
  },
);

export function ChatComposerApproval(input: ChatViewInput & { mobile?: boolean }) {
  return (
    <ChatLazyBoundary>
      <ExecApprovalCard
        props={{
          approval: input.props.inlineApproval!,
          sourceSession: input.frame.approvalSourceSession,
          nodeDisplayName: input.props.approvalNodeNames?.get(
            input.props.inlineApproval!.request.nodeId ?? "",
          ),
          pendingCount: input.props.approvalPendingCount,
          onOpenPending: input.props.onOpenPendingApprovals,
          busy: input.props.approvalBusy ?? false,
          connected: input.props.connected,
          canGrant: input.props.approvalCanGrant,
          error: input.props.approvalErrors?.get(input.props.inlineApproval!.id) ?? null,
          variant: "inline",
          presentation: input.mobile ? "mobile" : undefined,
          onDecision: input.props.onApprovalDecision!,
        }}
      />
    </ChatLazyBoundary>
  );
}

export function ChatFooterSessionNotices(
  input: ChatViewInput & {
    approval: boolean;
    rows?: Pick<
      ChatPullRequestsProps,
      "pullRequests" | "branch" | "branchDismissed" | "publication"
    >;
    publications: GitHubPublicationView[];
  },
) {
  const parentPresented = useContext(ContentPresentation);
  const sessionArtifactKey = () =>
    scopedSessionArtifactKey(input.props.sessionKey, input.props.currentAgentId ?? undefined);
  return (
    <>
      <Show when={input.approval}>
        <div class="chat-inline-approval">
          <ChatComposerApproval {...input} />
        </div>
      </Show>
      <Show when={input.rows}>
        {(rows) => (
          <ChatImportBoundary
            identity={[
              sessionArtifactKey(),
              input.props.pullRequestsSessionId,
              input.props.pullRequestsGateway,
            ]}
            connected={() => input.presented && parentPresented()}
            inline
            fallback={() => (
              <div class="chat-prs">
                <PanelLoadingSkeleton variant="file-list" label={t("common.loading")} compact />
              </div>
            )}
          >
            <ChatPullRequestsContent
              {...rows()}
              gateway={input.props.pullRequestsGateway}
              sessionId={input.props.pullRequestsSessionId}
              sessionKey={sessionArtifactKey()}
              presented={input.props.presented ?? true}
              status={input.props.pullRequestsStatus ?? "ready"}
              onDismiss={(pullRequest) => input.props.onDismissPullRequest?.(pullRequest)}
              onDismissBranch={input.props.onDismissPullRequestsBranch}
              onOpenSessionDiff={input.props.onOpenSessionDiff}
            />
          </ChatImportBoundary>
        )}
      </Show>
      <Show when={input.publications.length > 0}>
        <ChatLazyBoundary>
          <ChatPublicationConfirmations
            publications={input.publications}
            presented={input.presented}
          />
        </ChatLazyBoundary>
      </Show>
      <Show when={input.props.sessionSuggestions?.length}>
        <ChatLazyBoundary>
          <ChatSessionSuggestions
            suggestions={input.props.sessionSuggestions ?? []}
            role={input.props.sessionSuggestionRole}
            onClose={input.props.onCloseSessionSuggestion}
            liveResolutions={input.props.sessionSuggestionLiveResolutions}
            messages={input.props.messages}
            busyIds={input.props.sessionSuggestionBusyIds ?? new Set()}
            archived={input.props.sessionSuggestionsArchived === true}
            canResolve={input.props.canResolveSessionSuggestions === true}
            onResolve={input.props.onResolveSessionSuggestion}
          />
        </ChatLazyBoundary>
      </Show>
    </>
  );
}
