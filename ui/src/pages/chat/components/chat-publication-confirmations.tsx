import { createMemo, createSignal, For, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionSharingEnglish } from "../../../i18n/locales/en-chat-session-sharing.ts";
import type { GitHubPublicationTaskView } from "../../../lib/reactive/github-publication.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { GitHubPublicationAction, GitHubPublicationDetails } from "./chat-github-publication.tsx";

registerEnglishCatalog(registerChatSessionSharingEnglish);

const COLLAPSED_ROWS = 3;

export function ChatPublicationConfirmations(props: {
  publications: GitHubPublicationTaskView[];
  presented: boolean;
}) {
  const [expanded, setExpanded] = createSignal(false);
  // Confirmations wait on the user, so older failures must not push them behind the expander.
  const ordered = createMemo(() => {
    const waiting = (view: GitHubPublicationTaskView) =>
      view.result?.status === "needs_confirmation";
    return [
      ...props.publications.filter(waiting),
      ...props.publications.filter((view) => !waiting(view)),
    ];
  });
  const rendered = createMemo(() => (expanded() ? ordered() : ordered().slice(0, COLLAPSED_ROWS)));
  return (
    <>
      <For each={rendered()} keyed={(view) => view.result?.requestId ?? view.readiness.retired}>
        {(publication) => (
          <article class="chat-pr" data-publication-task={publication().result?.requestId}>
            <span class="chat-pr__link chat-pr__link--static">
              <span class="chat-pr__icon" aria-hidden="true">
                <Icon name="gitPullRequest" />
              </span>
              <span class="chat-pr__identity">
                <span class="chat-pr__branch">
                  {publication().confirmation?.branch ?? publication().branch}
                </span>
              </span>
            </span>
            <div class="chat-pr__meta">
              <GitHubPublicationAction publication={publication()} presented={props.presented} />
            </div>
            <GitHubPublicationDetails publication={publication()} />
          </article>
        )}
      </For>
      <Show when={ordered().length > COLLAPSED_ROWS}>
        <button
          type="button"
          class="session-suggestions__more"
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded()
            ? t("chat.messages.showLess")
            : t("chat.sessionSuggestions.more", {
                count: String(ordered().length - COLLAPSED_ROWS),
              })}
        </button>
      </Show>
    </>
  );
}
