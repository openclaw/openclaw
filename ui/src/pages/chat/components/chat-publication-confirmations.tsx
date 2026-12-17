import { For } from "solid-js";
import type { GitHubPublicationView } from "../../../lib/sessions/github-publication-owner.ts";
import { GitHubPublicationAction, GitHubPublicationDetails } from "./chat-github-publication.tsx";

export function ChatPublicationConfirmations(props: {
  publications: GitHubPublicationView[];
  presented: boolean;
}) {
  return (
    <For
      each={props.publications}
      keyed={(view) => view.result?.requestId ?? view.readiness.retired}
    >
      {(publication) => (
        <article class="chat-pr" data-publication-task={publication().result?.requestId}>
          <div class="chat-pr__identity">
            <strong>{publication().confirmation?.branch}</strong>
          </div>
          <div class="chat-pr__meta">
            <GitHubPublicationAction publication={publication()} presented={props.presented} />
          </div>
          <GitHubPublicationDetails publication={publication()} />
        </article>
      )}
    </For>
  );
}
