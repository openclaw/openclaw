import { Show } from "solid-js";
import type {
  ControlUiSessionBranch,
  ControlUiSessionPullRequestSnapshot,
} from "../../../../../src/gateway/control-ui-contract.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import type { GitHubPublicationView } from "../../../lib/sessions/session-github-publication.ts";
import { GitHubPublication } from "./chat-github-publication.tsx";
import { StatusWarning } from "./chat-pull-request-shared.tsx";
import "./chat-pull-request-presenters.css";

export function ChatBranchActions(props: {
  branch?: ControlUiSessionBranch;
  branchName: string;
  status: ControlUiSessionPullRequestSnapshot["status"];
  publication?: GitHubPublicationView;
  presented: boolean;
  onDismiss?: (branch: ControlUiSessionBranch) => void;
}) {
  const canHide = () => Boolean(props.branch && props.onDismiss && props.presented);
  const hide = () => {
    if (props.branch) {
      props.onDismiss?.(props.branch);
    }
  };
  return (
    <>
      <StatusWarning status={props.status} />
      <Show
        when={props.publication}
        fallback={
          <div class="chat-pr__publication-actions">
            <Show when={props.branch?.createUrl}>
              {(url) => (
                <a class="chat-pr__create" href={url()} target="_blank" rel="noopener noreferrer">
                  {t("chat.pullRequests.createPr")}
                </a>
              )}
            </Show>
            <Show when={canHide()}>
              <button
                class="chat-pr__actions-trigger"
                type="button"
                aria-label={t("chat.pullRequests.dismissBranch", { branch: props.branchName })}
                onClick={hide}
              >
                <Icon name="eyeOff" />
              </button>
            </Show>
          </div>
        }
      >
        {(publication) => (
          <GitHubPublication
            publication={publication()}
            publishLabel={t("chat.pullRequests.createPr")}
            hideLabel={t("chat.pullRequests.dismissBranch", { branch: props.branchName })}
            onHide={canHide() ? hide : undefined}
          />
        )}
      </Show>
    </>
  );
}
