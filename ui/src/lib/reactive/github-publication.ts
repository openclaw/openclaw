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

export type GitHubPublicationTaskView = GitHubPublicationView & { branch?: string };
type PublicationTask = { binding: GitHubPublicationBinding; branch?: string };

export function projectGitHubPublicationTasks() {
  const holders = new Map<string, { binding: GitHubPublicationBinding | null }>();
  let tasks: PublicationTask[] = [];
  const projection = projectSource<PublicationTask[], GitHubPublicationTaskView[]>([], {
    read: (sources) =>
      sources.flatMap(({ binding, branch }) => {
        const view = binding.view();
        // Published tasks need no action here; the chat's pull request list already shows them.
        const unfinished = view?.result ? view.result.status !== "published" : view?.error;
        return view && unfinished ? [{ ...view, branch }] : [];
      }),
    subscribe: (sources, notify) => {
      const releases = sources.map(({ binding }) =>
        binding.subscribe(() => {
          // Published tasks have no row to dismiss, so acknowledge a confirmed one to free its slot.
          const { result } = binding;
          if (result?.status === "published" && result.publisher?.source === "personal") {
            void binding.view()?.onNewAction?.();
          }
          notify();
        }),
      );
      return () => releases.forEach((release) => release());
    },
    equality: "revision",
  });
  return {
    sync(
      rows: { key: string; branch?: string }[],
      synchronize: (key: string, holder: { binding: GitHubPublicationBinding | null }) => void,
    ) {
      for (const [key, holder] of holders) {
        if (!rows.some((row) => row.key === key)) {
          holder.binding?.detach();
          holders.delete(key);
        }
      }
      const next: PublicationTask[] = [];
      for (const { key, branch } of rows) {
        const holder = holders.get(key) ?? { binding: null };
        holders.set(key, holder);
        synchronize(key, holder);
        if (holder.binding) {
          next.push({ binding: holder.binding, branch });
        }
      }
      if (
        next.length !== tasks.length ||
        next.some(
          (task, index) =>
            task.binding !== tasks[index]?.binding || task.branch !== tasks[index]?.branch,
        )
      ) {
        tasks = next;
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
