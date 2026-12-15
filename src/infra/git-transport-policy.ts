import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { appendGitConfig } from "./git-maintenance-env.js";
import { gitCommandName } from "./git-network-retry.js";

const localOnly = resolveGlobalSingleton(
  Symbol.for("openclaw.gitTransport.localOnly"),
  () => new AsyncLocalStorage<true>(),
);

export class LocalOnlyGitTransportError extends Error {
  readonly code = "ERR_WORKTREE_GIT_TRANSPORT_REQUIRED";

  constructor() {
    super(
      "This source-only worktree needs repository objects that are not available locally. Fetch or repair the clone through an authorized Git action, then retry.",
    );
    this.name = "LocalOnlyGitTransportError";
  }
}

export function isLocalOnlyGit(): boolean {
  return localOnly.getStore() === true;
}

export function withLocalOnlyGit<T>(run: () => T): T {
  return localOnly.run(true, run);
}

export function localOnlyGitEnvironment(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (["fetch", "pull", "push", "clone", "ls-remote"].includes(gitCommandName(args) ?? "")) {
    throw new LocalOnlyGitTransportError();
  }
  return appendGitConfig({ ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, [
    ["fetch.bundleURI", ""],
  ]);
}
