import type { GitHubPublicationView } from "../sessions/github-publication-owner.ts";
import type { GitHubPublicationBinding } from "../sessions/session-capability.ts";
import { projectSource } from "./projection.ts";

export function projectGitHubPublication() {
  let binding: GitHubPublicationBinding | null = null;
  let worktreeWithoutPr = false;
  const projection = projectSource<
    GitHubPublicationBinding | null,
    GitHubPublicationView | undefined
  >(null, {
    read: (source) => source?.view(worktreeWithoutPr),
    subscribe: (source, notify) => source?.subscribe(notify) ?? (() => {}),
    equality: "revision",
  });
  return {
    get binding() {
      return binding;
    },
    set binding(next: GitHubPublicationBinding | null) {
      binding = next;
      projection.replaceSource(next);
    },
    read(nextWorktreeWithoutPr = false) {
      worktreeWithoutPr = nextWorktreeWithoutPr;
      return projection.read();
    },
    dispose: projection.dispose,
  };
}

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
      for (const [key, holder] of holders) {
        if (!keys.includes(key)) {
          holder.binding?.detach();
          holders.delete(key);
        }
      }
      const next: GitHubPublicationBinding[] = [];
      for (const key of keys) {
        const holder = holders.get(key) ?? { binding: null };
        holders.set(key, holder);
        synchronize(key, holder);
        if (holder.binding) {
          next.push(holder.binding);
        }
      }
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
