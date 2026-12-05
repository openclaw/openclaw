/** Git in the host-selected directory, bound to one checkout effect and its cancellation. */
export type RepositorySourceGitRunner = (
  args: readonly string[],
  options: { errorMessage: string; input?: string },
) => Promise<string>;

/** Remote facts and transport; OpenClaw owns checkout storage and worktree preparation. */
export type RepositorySourceV1 = {
  /** Local contribution ID declared by this plugin's manifest. */
  id: string;
  resolve: (url: string) =>
    | {
        url: string;
        name: string;
        /** Presentation only; never grants repository access. */
        display?: Readonly<{ identity: string; host?: string }>;
      }
    | undefined;
  clone: (input: { url: string; target: string }, git: RepositorySourceGitRunner) => Promise<void>;
  /** Without a ref, resolve and hydrate the current remote default. */
  resolveBase: (
    input: { url: string; ref?: string },
    git: RepositorySourceGitRunner,
  ) => Promise<{ commit: string; ref: string }>;
};
