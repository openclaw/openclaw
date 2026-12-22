import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { GitCommandOptions } from "../../infra/git-exec.js";
import type { WorktreeSourceProfile } from "./checkout-profiles.js";
import type { WorktreeFilesystemOptions } from "./filesystem-backend.types.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "./git.js";
import type { WorktreeWaitBudget } from "./types.js";
export type CheckoutOptions = WorktreeFilesystemOptions & {
  waitBudget?: WorktreeWaitBudget;
  env: NodeJS.ProcessEnv;
  now: () => number;
  enabled: boolean;
  /** Pool builders must not consume another ready slot or schedule themselves. */
  useWarmPool?: boolean;
  repoRoot: string;
  commonDir: string;
  worktreeRoot: string;
  destination: string;
  base: string;
  branch?: string | { mode: "existing"; name: string };
  sourceProfile?: WorktreeSourceProfile;
  /** Hydrate the registered commit and return its estimated checkout bytes. */
  prepareCommit?: (commit: string) => Promise<number>;
  onPromptReady?: (commit: string) => Promise<void>;
  rollbackGuard?: () => void;
  /** Restore reuses a warm template, or materializes its snapshot after registration. */
  deferGitCheckout?: boolean;
  /** This source is consumed by a sandboxed session, never host filter programs. */
  sourceOnly?: boolean;
  checkoutBudget?: Pick<GitCommandOptions, "timeoutMs" | "killGraceMs">;
  requireSpace: (cloneBytes?: number) => Promise<void>;
};

export function assertOwned(options: WorktreeFilesystemOptions) {
  options.signal?.throwIfAborted();
  options.commitGuard();
}

export function gitOptions(options: WorktreeFilesystemOptions) {
  return {
    signal: options.signal,
    beforeRun: composeSessionSourceAssertion([options.commitGuard], (assertSource) => {
      options.signal?.throwIfAborted();
      assertSource();
    }),
    stateOwnerPath: options.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  };
}

export function checkoutGitOptions(
  options: CheckoutOptions,
  cloneBytes?: number,
): GitCommandOptions {
  return {
    ...gitOptions(options),
    env: { GIT_NO_LAZY_FETCH: "1" },
    refMutationDirectory: options.commonDir,
    startRun: async <T>(run: () => T): Promise<Awaited<T>> => {
      assertOwned(options);
      await options.requireSpace(cloneBytes);
      assertOwned(options);
      return await run();
    },
    timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
    ...options.checkoutBudget,
  };
}
