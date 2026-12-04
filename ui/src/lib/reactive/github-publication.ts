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

/** Present task-owned receipts in the initiating chat without transferring their write targets. */
export function projectGitHubPublicationTasks() {
  const holders = new Map<string, { binding: GitHubPublicationBinding | null }>();
  let bindings: GitHubPublicationBinding[] = [];
  const projection = projectSource<GitHubPublicationBinding[], GitHubPublicationView[]>([], {
    read: (sources) =>
      sources.flatMap((source) => {
        const view = source.view();
        return view?.result || view?.error ? [view] : [];
      }),
    subscribe: (sources, notify) => {
      const releases = sources.map((source) => source.subscribe(notify));
      return () => releases.forEach((release) => release());
    },
    equality: "revision",
  });
  return {
    sync(
      keys: string[],
      synchronize: (key: string, holder: { binding: GitHubPublicationBinding | null }) => void,
    ) {
      // The admitted child roster owns membership; each existing session owner owns its receipt.
      for (const [key, holder] of holders) {
        if (!keys.includes(key)) {
          holder.binding?.detach();
          holders.delete(key);
        }
      }
      for (const key of keys) {
        const holder = holders.get(key) ?? { binding: null };
        holders.set(key, holder);
        synchronize(key, holder);
      }
      const next = keys.flatMap((key) => holders.get(key)?.binding ?? []);
      if (
        next.length !== bindings.length ||
        next.some((binding, index) => binding !== bindings[index])
      ) {
        bindings = next;
        projection.replaceSource(next);
      }
    },
    read: projection.read,
    dispose() {
      for (const holder of holders.values()) {
        holder.binding?.detach();
      }
      holders.clear();
      projection.dispose();
    },
  };
}
