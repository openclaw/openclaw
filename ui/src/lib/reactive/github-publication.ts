import type { GitHubPublicationView } from "../sessions/github-publication-owner.ts";
import type { GitHubPublicationBinding } from "../sessions/session-capability.ts";
import { projectSource } from "./projection.ts";

/** Observe publication receipts while the pane owns its current presentation binding. */
export function projectGitHubPublication() {
  let binding: GitHubPublicationBinding | null = null;
  const projection = projectSource<
    GitHubPublicationBinding | null,
    GitHubPublicationView | undefined
  >(null, {
    read: (source) => source?.view(),
    subscribe: (source, notify) => source?.subscribe(notify) ?? (() => {}),
    equality: "revision",
  });
  // Binding replacement retires the old subscription without copying domain state.
  return {
    get binding() {
      return binding;
    },
    set binding(next: GitHubPublicationBinding | null) {
      binding = next;
      projection.replaceSource(next);
    },
    read: projection.read,
    dispose: projection.dispose,
  };
}
